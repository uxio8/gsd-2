import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess } from "node:child_process";
import type { RotationRequest, RotationResponse } from "./runtime-contract.js";
import {
  getRecoveryTracePath,
  listRotationRequests,
  removeRotationRequest,
  removeRotationResponse,
  writeRotationResponse,
} from "./runtime-contract.js";
import { resolveUpstreamBin } from "./upstream-bin.js";
import { prepareCloudPoolSession, type CloudPoolCompleteOutcome, type PreparedCloudPoolSession } from "./session.js";

export interface BuildLauncherEnvInput {
  baseEnv: NodeJS.ProcessEnv;
  authPath: string;
  runtimeDir: string;
  gsdCloudBinPath: string;
  poolActive: boolean;
  baseAuthPath?: string;
  autoContinue?: boolean;
}

export interface RunGsdCloudOptions {
  argv?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  gsdCloudBinPath?: string;
}

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function resolveBaseAuthPath(env: NodeJS.ProcessEnv): string {
  const explicit = trimString(env.GSD_CLOUD_BASE_AUTH_PATH);
  if (explicit) return resolve(explicit);
  return join(homedir(), ".gsd", "agent", "auth.json");
}

function resolveRuntimeDir(env: NodeJS.ProcessEnv): string {
  const explicit = trimString(env.GSD_CLOUD_POOL_STATE_DIR);
  if (explicit) return resolve(explicit);
  return mkdtempSync(join(tmpdir(), "gsd-cloud-runtime-"));
}

function shouldAutoContinue(argv: string[]): boolean {
  const command = argv.find((arg) => !arg.startsWith("-"));
  return command === "headless" || command === "rpc";
}

function isReentrantPoolChild(env: NodeJS.ProcessEnv): boolean {
  return trimString(env.GSD_CLOUD_POOL_ACTIVE) === "1"
    && trimString(env.GSD_CLOUD_POOL_STATE_DIR) !== ""
    && trimString(env.GSD_AUTH_FILE_PATH) !== "";
}

export function getBundledExtensionPath(): string {
  return fileURLToPath(new URL("./extension/index.js", import.meta.url));
}

export function resolveCurrentBinPath(explicitPath?: string): string {
  if (explicitPath) return resolve(explicitPath);
  if (process.argv[1]) return resolve(process.argv[1]);
  return fileURLToPath(new URL("./bin/gsd-cloud.js", import.meta.url));
}

export function buildUpstreamArgs(args: string[], extensionPath: string): string[] {
  return ["--extension", extensionPath, ...args];
}

export function buildLauncherEnv(input: BuildLauncherEnvInput): NodeJS.ProcessEnv {
  return {
    ...input.baseEnv,
    GSD_AUTH_FILE_PATH: input.authPath,
    GSD_CLOUD_POOL_STATE_DIR: input.runtimeDir,
    GSD_CLOUD_POOL_ACTIVE: input.poolActive ? "1" : "0",
    GSD_BIN_PATH: input.gsdCloudBinPath,
    ...(input.baseAuthPath ? { GSD_CLOUD_BASE_AUTH_PATH: input.baseAuthPath } : {}),
    ...(input.autoContinue ? { GSD_CLOUD_AUTO_CONTINUE: "1" } : {}),
  };
}

async function processRotationRequest(
  request: RotationRequest,
  session: PreparedCloudPoolSession,
  cwd: string,
): Promise<RotationResponse> {
  if (request.type === "usage_limited") {
    const rotated = await session.rotateOnUsageLimit(request.message);
    return {
      id: request.id,
      rotated,
      outcome: request.type,
      ...(rotated ? {} : { tracePath: getRecoveryTracePath(cwd) }),
    };
  }

  const rotated = await session.rotateOnAuthInvalid(request.message);
  return {
    id: request.id,
    rotated,
    outcome: request.type,
    ...(rotated ? {} : { tracePath: getRecoveryTracePath(cwd) }),
  };
}

export function startRotationRequestProcessor(
  runtimeDir: string,
  session: PreparedCloudPoolSession,
  cwd: string,
): { stop: () => void } {
  let stopped = false;
  let draining = false;

  const tick = async () => {
    if (stopped || draining) return;
    draining = true;
    try {
      for (const request of listRotationRequests(runtimeDir)) {
        try {
          const response = await processRotationRequest(request, session, cwd);
          writeRotationResponse(runtimeDir, response);
        } catch (error) {
          writeRotationResponse(runtimeDir, {
            id: request.id,
            rotated: false,
            outcome: request.type,
            tracePath: getRecoveryTracePath(cwd),
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          removeRotationRequest(runtimeDir, request.id);
        }
      }
    } finally {
      draining = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, 150);

  void tick();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function waitForChildExit(child: ChildProcess): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve({ code: code ?? 1, signal });
    });
  });
}

function mapExitToOutcome(code: number, signal: NodeJS.Signals | null): CloudPoolCompleteOutcome | null {
  if (signal) return "cancelled";
  if (code === 0) return "succeeded";
  return "failed";
}

export async function runGsdCloud(options: RunGsdCloudOptions = {}): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const upstreamBin = await resolveUpstreamBin({ env });
  const extensionPath = getBundledExtensionPath();
  const gsdCloudBinPath = resolveCurrentBinPath(options.gsdCloudBinPath);

  if (isReentrantPoolChild(env)) {
    const child = spawn(upstreamBin, buildUpstreamArgs(argv, extensionPath), {
      cwd,
      env: buildLauncherEnv({
        baseEnv: env,
        authPath: env.GSD_AUTH_FILE_PATH!,
        runtimeDir: env.GSD_CLOUD_POOL_STATE_DIR!,
        gsdCloudBinPath,
        poolActive: true,
        baseAuthPath: env.GSD_CLOUD_BASE_AUTH_PATH,
        autoContinue: trimString(env.GSD_CLOUD_AUTO_CONTINUE) === "1",
      }),
      stdio: "inherit",
    });

    const result = await waitForChildExit(child);
    return result.code;
  }

  const baseAuthPath = resolveBaseAuthPath(env);
  const runtimeDir = resolveRuntimeDir(env);
  const session = await prepareCloudPoolSession(cwd, baseAuthPath, runtimeDir);
  const childEnv = buildLauncherEnv({
    baseEnv: env,
    authPath: session.runtimeAuthPath,
    runtimeDir,
    gsdCloudBinPath,
    poolActive: session.poolActive,
    baseAuthPath,
    autoContinue: shouldAutoContinue(argv),
  });

  const child = spawn(upstreamBin, buildUpstreamArgs(argv, extensionPath), {
    cwd,
    env: childEnv,
    stdio: "inherit",
  });

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (child.exitCode == null && child.signalCode == null) child.kill(signal);
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  const processor = session.poolActive
    ? startRotationRequestProcessor(runtimeDir, session, cwd)
    : { stop: () => {} };

  try {
    const result = await waitForChildExit(child);
    const outcome = mapExitToOutcome(result.code, result.signal);
    await session.finish(outcome);
    return result.code;
  } finally {
    processor.stop();
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
    for (const request of listRotationRequests(runtimeDir)) {
      removeRotationRequest(runtimeDir, request.id);
      removeRotationResponse(runtimeDir, request.id);
    }
  }
}
