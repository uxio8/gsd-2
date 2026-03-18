import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ResolveUpstreamBinOptions {
  env?: NodeJS.ProcessEnv;
  which?: (command: string) => Promise<string>;
}

async function resolveFromPath(command: string): Promise<string> {
  const whichCommand = process.platform === "win32" ? "where" : "which";
  const { stdout } = await execFileAsync(whichCommand, [command], { encoding: "utf8" });
  const resolved = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!resolved) {
    throw new Error(`Unable to resolve '${command}' from PATH`);
  }
  return resolved;
}

export async function resolveUpstreamBin(options: ResolveUpstreamBinOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const explicit = env.GSD_CLOUD_UPSTREAM_BIN?.trim();
  if (explicit) return explicit;

  const which = options.which ?? resolveFromPath;
  return which("gsd");
}
