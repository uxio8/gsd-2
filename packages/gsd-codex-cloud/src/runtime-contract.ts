import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export type RotationOutcome = "usage_limited" | "auth_invalid";

export interface RotationRequest {
  id: string;
  type: RotationOutcome;
  message: string;
  createdAt: string;
}

export interface RotationResponse {
  id: string;
  rotated: boolean;
  outcome: RotationOutcome;
  tracePath?: string;
  error?: string;
  completedAt?: string;
}

export interface CloudPoolRuntimeState {
  poolActive: boolean;
  authPath: string;
  leaseId: string | null;
  sessionId: string | null;
  accountId: string | null;
  preferredProvider: string | null;
  tracePath: string | null;
  lastError: string | null;
  updatedAt: string;
}

const recoveryTraceFile = "cloud-pool-recovery.json";

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function writeJsonFile(path: string, data: unknown): void {
  ensureDir(dirname(path));
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function ensureRuntimeContractDirs(runtimeDir: string): void {
  ensureDir(runtimeDir);
  ensureDir(join(runtimeDir, "requests"));
  ensureDir(join(runtimeDir, "responses"));
}

export function getRuntimeStatePath(runtimeDir: string): string {
  return join(runtimeDir, "state.json");
}

export function writeRuntimeState(runtimeDir: string, state: CloudPoolRuntimeState): void {
  ensureRuntimeContractDirs(runtimeDir);
  writeJsonFile(getRuntimeStatePath(runtimeDir), state);
}

export function readRuntimeState(runtimeDir: string): CloudPoolRuntimeState | null {
  const path = getRuntimeStatePath(runtimeDir);
  if (!existsSync(path)) return null;
  return readJsonFile<CloudPoolRuntimeState>(path);
}

export function createRotationRequest(runtimeDir: string, type: RotationOutcome, message: string): RotationRequest {
  ensureRuntimeContractDirs(runtimeDir);
  const request: RotationRequest = {
    id: `rotation-${Date.now()}-${randomUUID()}`,
    type,
    message,
    createdAt: new Date().toISOString(),
  };
  writeJsonFile(join(runtimeDir, "requests", `${request.id}.json`), request);
  return request;
}

export function listRotationRequests(runtimeDir: string): RotationRequest[] {
  ensureRuntimeContractDirs(runtimeDir);
  const requestsDir = join(runtimeDir, "requests");
  return readdirSync(requestsDir)
    .filter((entry) => entry.endsWith(".json"))
    .sort()
    .map((entry) => readJsonFile<RotationRequest>(join(requestsDir, entry)));
}

export function removeRotationRequest(runtimeDir: string, id: string): void {
  rmSync(join(runtimeDir, "requests", `${id}.json`), { force: true });
}

export function writeRotationResponse(runtimeDir: string, response: RotationResponse): void {
  ensureRuntimeContractDirs(runtimeDir);
  writeJsonFile(join(runtimeDir, "responses", `${response.id}.json`), response);
}

export async function readRotationResponse(
  runtimeDir: string,
  id: string,
  options?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<RotationResponse> {
  ensureRuntimeContractDirs(runtimeDir);
  const responsePath = join(runtimeDir, "responses", `${id}.json`);
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 100;
  const startedAt = Date.now();

  while (!existsSync(responsePath)) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`GSD cloud pool: timed out waiting for rotation response ${id}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  return readJsonFile<RotationResponse>(responsePath);
}

export function removeRotationResponse(runtimeDir: string, id: string): void {
  rmSync(join(runtimeDir, "responses", `${id}.json`), { force: true });
}

export function getRecoveryTracePath(cwd: string): string {
  return join(cwd, ".gsd", recoveryTraceFile);
}
