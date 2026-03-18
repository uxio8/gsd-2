import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostname } from "node:os";

export interface CloudPoolConfig {
  apiUrl: string;
  apiKey: string;
  poolId: string;
  leaseTtlSec: number;
  consumerId: string;
  clientInstanceId: string;
  consumerType: "remote_runner" | "paperclip_client";
  pinnedSessionId?: string;
  excludedSessionIds: string[];
}

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeUrlBase(value: string): string {
  return value.replace(/\/+$/, "");
}

function readPositiveInt(value: string, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseListEnv(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/[,\n]/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
}

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseEnvFile(filePath: string): Record<string, string> {
  const values: Record<string, string> = {};
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = normalized.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = normalized.slice(0, eqIndex).trim();
    const value = unquoteEnvValue(normalized.slice(eqIndex + 1));
    if (key) values[key] = value;
  }
  return values;
}

function findDefaultPoolEnvFile(cwd: string): string | null {
  const explicit = trimString(process.env.GSD_CLOUD_POOL_ENV_FILE || process.env.POOL_ENV_FILE);
  if (explicit) {
    const resolvedExplicit = resolve(explicit);
    if (existsSync(resolvedExplicit)) return resolvedExplicit;
  }

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const candidates = [
    resolve(cwd, "..", "codex-pool-cloud", ".secrets", "friend_pool_use.env"),
    resolve(packageRoot, "..", "..", "codex-pool-cloud", ".secrets", "friend_pool_use.env"),
    join(process.env.HOME ?? "", ".gsd", "cloud-pool.env"),
  ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }

  return null;
}

export function readCloudPoolConfig(cwd: string): CloudPoolConfig | null {
  const envFilePath = findDefaultPoolEnvFile(cwd);
  const fileVars = envFilePath ? parseEnvFile(envFilePath) : {};

  const apiUrl = trimString(process.env.GSD_CLOUD_POOL_URL || process.env.POOL_URL || fileVars.POOL_URL);
  const apiKey = trimString(process.env.GSD_CLOUD_POOL_TOKEN || process.env.POOL_TOKEN || fileVars.POOL_TOKEN);
  const poolId = trimString(process.env.GSD_CLOUD_POOL_SLUG || process.env.POOL_SLUG || fileVars.POOL_SLUG);

  if (!apiUrl && !apiKey && !poolId) return null;
  if (!apiUrl || !apiKey || !poolId) {
    throw new Error(
      "GSD cloud pool: incomplete configuration. Set GSD_CLOUD_POOL_URL, GSD_CLOUD_POOL_TOKEN, and GSD_CLOUD_POOL_SLUG.",
    );
  }

  const consumerTypeRaw = trimString(process.env.GSD_CLOUD_POOL_CONSUMER_TYPE || process.env.POOL_CONSUMER_TYPE);
  const consumerType = consumerTypeRaw === "paperclip_client" ? "paperclip_client" : "remote_runner";

  return {
    apiUrl: normalizeUrlBase(apiUrl),
    apiKey,
    poolId,
    leaseTtlSec: readPositiveInt(
      trimString(process.env.GSD_CLOUD_POOL_LEASE_TTL_SEC || process.env.POOL_LEASE_TTL_SEC),
      300,
    ),
    consumerType,
    consumerId: trimString(
      process.env.GSD_CLOUD_POOL_CONSUMER_ID || process.env.POOL_CONSUMER_ID || fileVars.POOL_CONSUMER_ID,
    )
      || `gsd-cloud:${basename(cwd)}:${process.pid}`,
    clientInstanceId: trimString(
      process.env.GSD_CLOUD_POOL_CLIENT_INSTANCE_ID || process.env.POOL_CLIENT_INSTANCE_ID || fileVars.POOL_CLIENT_INSTANCE_ID,
    )
      || `gsd-cloud-${hostname()}-${process.pid}`,
    pinnedSessionId: trimString(
      process.env.GSD_CLOUD_POOL_PINNED_SESSION_ID || process.env.POOL_PINNED_SESSION_ID || fileVars.POOL_PINNED_SESSION_ID,
    ) || undefined,
    excludedSessionIds: parseListEnv(
      trimString(
        process.env.GSD_CLOUD_POOL_EXCLUDED_SESSION_IDS || process.env.POOL_EXCLUDED_SESSION_IDS || fileVars.POOL_EXCLUDED_SESSION_IDS,
      ),
    ),
  };
}
