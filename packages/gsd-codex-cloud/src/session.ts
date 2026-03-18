import { AuthStorage } from "@gsd/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildRuntimeAuthData,
  mergePersistentAuthData,
  type AuthRecord,
  type OAuthCredential,
} from "./auth-runtime.js";
import { readCloudPoolConfig, type CloudPoolConfig } from "./pool-config.js";
import { parseAuthInvalidSignal, parseUsageLimitSignal } from "./provider-signals.js";
import { getRecoveryTracePath, writeRuntimeState } from "./runtime-contract.js";

export type CloudPoolCompleteOutcome =
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "usage_limited"
  | "auth_invalid";

export interface CloudPoolAcquireResponse {
  leaseId: string;
  accountId: string | null;
  sessionId: string | null;
}

export interface PreparedCloudPoolSession {
  authStorage: AuthStorage;
  poolActive: boolean;
  preferredProvider: string | null;
  runtimeAuthPath: string;
  runtimeDir: string;
  rotateOnUsageLimit: (message: string) => Promise<boolean>;
  rotateOnAuthInvalid: (message: string) => Promise<boolean>;
  cleanup: () => Promise<void>;
  finish: (outcome?: CloudPoolCompleteOutcome | null) => Promise<void>;
}

type JsonRecord = Record<string, unknown>;

const pooledProviderId = "openai-codex";
const maxLeaseAcquireAttempts = 6;
const leaseAcquireBaseDelayMs = 250;
const leaseAcquireMaxDelayMs = 1_000;
const minAccessTokenLifetimeMs = 5 * 60_000;
const defaultLeaseValidationBaseUrl = "https://chatgpt.com/backend-api";
const codexLeaseValidationTimeoutMs = 8_000;

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeUrlBase(value: string): string {
  return value.replace(/\/+$/, "");
}

function cloudPoolError(message: string): Error {
  return new Error(`GSD cloud pool: ${message}`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readAuthRecord(authPath: string): AuthRecord {
  if (!existsSync(authPath)) return {};
  const raw = readFileSync(authPath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw cloudPoolError(`auth file is not a JSON object: ${authPath}`);
  }
  return parsed as AuthRecord;
}

function writeAuthRecord(authPath: string, data: AuthRecord): void {
  mkdirSync(dirname(authPath), { recursive: true });
  writeFileSync(authPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function clearRecoveryTrace(cwd: string): void {
  rmSync(getRecoveryTracePath(cwd), { force: true });
}

function writeRecoveryTrace(
  cwd: string,
  input: {
    outcome: "usage_limited" | "auth_invalid";
    message: string;
    previousLease: CloudPoolAcquireResponse | null;
    note: string;
    attempts: number;
    errors: string[];
    poolId: string;
  },
): string {
  const tracePath = getRecoveryTracePath(cwd);
  mkdirSync(dirname(tracePath), { recursive: true });
  writeFileSync(
    tracePath,
    `${JSON.stringify({
      detectedAt: new Date().toISOString(),
      status: "failed",
      reason: input.outcome,
      message: input.message,
      poolId: input.poolId,
      previousLeaseId: input.previousLease?.leaseId ?? null,
      previousSessionId: input.previousLease?.sessionId ?? null,
      attempts: input.attempts,
      note: input.note,
      errors: input.errors,
    }, null, 2)}\n`,
    "utf8",
  );
  return tracePath;
}

function updateRuntimeAuth(runtimeAuthPath: string, baseAuthPath: string, leasedCredential: OAuthCredential): AuthRecord {
  const nextRuntimeAuth = buildRuntimeAuthData(readAuthRecord(baseAuthPath), leasedCredential);
  writeAuthRecord(runtimeAuthPath, nextRuntimeAuth);
  return nextRuntimeAuth;
}

function syncPersistentAuth(baseAuthPath: string, runtimeAuthPath: string): void {
  const baseAuth = readAuthRecord(baseAuthPath);
  const runtimeAuth = readAuthRecord(runtimeAuthPath);
  const merged = mergePersistentAuthData(baseAuth, runtimeAuth);
  const current = JSON.stringify(baseAuth);
  const next = JSON.stringify(merged);
  if (current !== next) {
    writeAuthRecord(baseAuthPath, merged);
  }
}

async function poolRequest(
  config: CloudPoolConfig,
  input: {
    path: string;
    method?: "GET" | "POST";
    body?: unknown;
    parseAs?: "json" | "text";
    timeoutMs?: number;
  },
): Promise<{ body: unknown; headers: Headers }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(2_000, input.timeoutMs ?? 10_000));

  try {
    const response = await fetch(new URL(input.path.replace(/^\//, ""), `${config.apiUrl}/`), {
      method: input.method ?? (input.body == null ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        ...(input.body == null ? {} : { "content-type": "application/json" }),
      },
      body: input.body == null ? null : JSON.stringify(input.body),
      signal: controller.signal,
    });

    const parseAsText = input.parseAs === "text"
      || !(response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
    const body = parseAsText ? await response.text() : await response.json().catch(() => null);

    if (!response.ok) {
      const message = typeof body === "string"
        ? body.trim()
        : trimString((body as JsonRecord | null)?.error)
          || trimString((body as JsonRecord | null)?.message)
          || `request failed with status ${response.status}`;
      throw cloudPoolError(message);
    }

    return { body, headers: response.headers };
  } finally {
    clearTimeout(timer);
  }
}

function decodeJwtPayload(token: string): JsonRecord {
  const parts = token.split(".");
  if (parts.length < 2) throw cloudPoolError("invalid OpenAI Codex access token in leased auth snapshot");

  try {
    const payload = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(payload);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("payload is not an object");
    }
    return parsed as JsonRecord;
  } catch (error) {
    throw cloudPoolError(
      `failed to decode OpenAI Codex access token payload: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function extractExpiryMs(accessToken: string): number {
  const payload = decodeJwtPayload(accessToken);
  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw cloudPoolError("leased OpenAI Codex access token is missing exp");
  }
  return exp * 1_000;
}

function extractAccountId(accessToken: string): string {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload["https://api.openai.com/auth"];
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    const accountId = trimString((auth as JsonRecord).chatgpt_account_id);
    if (accountId) return accountId;
  }
  return "";
}

function buildLeasedCredential(raw: unknown): OAuthCredential {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw cloudPoolError("leased auth snapshot is not a JSON object");
  }

  const record = raw as JsonRecord;
  const tokens = record.tokens && typeof record.tokens === "object" && !Array.isArray(record.tokens)
    ? record.tokens as JsonRecord
    : null;

  const access = trimString(tokens?.access_token);
  const refresh = trimString(tokens?.refresh_token);
  const accountId = trimString(tokens?.account_id) || extractAccountId(access);
  const expires = access ? extractExpiryMs(access) : 0;

  if (!access || !refresh || !accountId || !expires) {
    throw cloudPoolError(
      "leased auth snapshot is missing tokens.access_token, tokens.refresh_token, tokens.account_id, or a valid token expiry",
    );
  }

  return {
    type: "oauth",
    access,
    refresh,
    expires,
    accountId,
  };
}

function isUsableCredential(credential: OAuthCredential, now = Date.now()): boolean {
  return credential.expires - now > minAccessTokenLifetimeMs;
}

function formatCredentialFreshnessMessage(credential: OAuthCredential, now = Date.now()): string {
  const minutes = Math.round((credential.expires - now) / 60_000);
  return `leased access token expired or near expiry (${minutes} min remaining)`;
}

function shouldValidateLeases(): boolean {
  const configured = trimString(process.env.GSD_CLOUD_POOL_VALIDATE_LEASES);
  if (!configured) return true;
  return !/^(0|false|no)$/i.test(configured);
}

function resolveLeaseValidationUrl(): string {
  const configured = trimString(process.env.GSD_CLOUD_POOL_CODEX_BASE_URL) || defaultLeaseValidationBaseUrl;
  const normalized = normalizeUrlBase(configured);
  if (normalized.endsWith("/codex/responses")) return normalized;
  if (normalized.endsWith("/codex")) return `${normalized}/responses`;
  return `${normalized}/codex/responses`;
}

function formatLeaseValidationError(raw: string, status: number, statusText: string, now = Date.now()): string {
  const trimmed = trimString(raw);
  if (parseAuthInvalidSignal(trimmed)) return trimmed;

  let message = trimmed || statusText || `request failed with status ${status}`;
  try {
    const parsed = JSON.parse(raw) as JsonRecord;
    const error = parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? parsed.error as JsonRecord
      : null;
    const detail = parsed.detail;

    const errorCode = trimString(error?.code || error?.type);
    if (/usage_limit_reached|usage_not_included|rate_limit_exceeded/i.test(errorCode) || status === 429) {
      const plan = trimString(error?.plan_type);
      const resetAtRaw = error?.resets_at;
      const resetAt = typeof resetAtRaw === "number" && Number.isFinite(resetAtRaw) ? resetAtRaw * 1_000 : null;
      const mins = resetAt != null ? Math.max(0, Math.round((resetAt - now) / 60_000)) : undefined;
      const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
      return `You have hit your ChatGPT usage limit${plan ? ` (${plan.toLowerCase()} plan)` : ""}.${when}`.trim();
    }

    if (typeof error?.message === "string" && error.message.trim()) {
      message = error.message.trim();
    } else if (typeof detail === "string" && detail.trim()) {
      message = detail.trim();
    } else if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      message = JSON.stringify({ detail });
    }
  } catch {
    // Keep raw body as-is when the backend response is not JSON.
  }

  return message;
}

async function validateOpenAICodexLease(
  credential: OAuthCredential,
): Promise<
  | { outcome: "healthy" }
  | { outcome: "auth_invalid"; message: string }
  | { outcome: "usage_limited"; message: string; retryAt: Date | null }
  | { outcome: "indeterminate"; message: string }
> {
  if (!shouldValidateLeases()) return { outcome: "healthy" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), codexLeaseValidationTimeoutMs);

  try {
    const response = await fetch(resolveLeaseValidationUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.access}`,
        "chatgpt-account-id": credential.accountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "pi",
        "User-Agent": `gsd-cloud/${process.env.GSD_VERSION || "0.0.0"} lease-validator`,
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-5.4",
        store: false,
        stream: true,
        instructions: "Reply with OK.",
        input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }],
        text: { verbosity: "low" },
        tool_choice: "auto",
        parallel_tool_calls: true,
      }),
      signal: controller.signal,
    });

    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return { outcome: "healthy" };
    }

    const raw = await response.text().catch(() => "");
    const message = formatLeaseValidationError(raw, response.status, response.statusText);
    const authSignal = parseAuthInvalidSignal(message);
    if (authSignal) return { outcome: "auth_invalid", message: authSignal.message };

    const usageSignal = parseUsageLimitSignal(message);
    if (usageSignal) {
      return { outcome: "usage_limited", message: usageSignal.message, retryAt: usageSignal.retryAt };
    }

    return { outcome: "indeterminate", message };
  } catch (error) {
    return { outcome: "indeterminate", message: describeError(error) };
  } finally {
    clearTimeout(timer);
  }
}

function parseAcquireResponse(raw: unknown): CloudPoolAcquireResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw cloudPoolError("invalid acquire response from pool");
  }

  const record = raw as JsonRecord;
  const leaseId = trimString(record.leaseId);
  if (!leaseId) throw cloudPoolError("pool acquire response is missing leaseId");

  return {
    leaseId,
    accountId: trimString(record.accountId) || null,
    sessionId: trimString(record.sessionId) || null,
  };
}

async function acquireCloudPoolLease(config: CloudPoolConfig): Promise<CloudPoolAcquireResponse> {
  const body: JsonRecord = {
    clientInstanceId: config.clientInstanceId,
    consumerType: config.consumerType,
    consumerId: config.consumerId,
    leaseTtlSec: config.leaseTtlSec,
  };
  if (config.pinnedSessionId) body.pinnedSessionId = config.pinnedSessionId;
  if (config.excludedSessionIds.length > 0) body.excludedSessionIds = config.excludedSessionIds;

  const response = await poolRequest(config, {
    path: `/v1/pools/${encodeURIComponent(config.poolId)}/leases/acquire`,
    method: "POST",
    body,
  });
  return parseAcquireResponse(response.body);
}

async function fetchCloudPoolAuthSnapshot(config: CloudPoolConfig, leaseId: string): Promise<OAuthCredential> {
  const response = await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/auth-snapshot`,
    parseAs: "json",
  });
  return buildLeasedCredential(response.body);
}

async function renewCloudPoolLease(config: CloudPoolConfig, leaseId: string): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
    method: "POST",
  });
}

async function releaseCloudPoolLease(config: CloudPoolConfig, leaseId: string, reason: string): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/release`,
    method: "POST",
    body: { reason },
  });
}

async function completeCloudPoolLease(
  config: CloudPoolConfig,
  leaseId: string,
  input: {
    outcome: CloudPoolCompleteOutcome;
    message?: string;
    usageLimitRetryAt?: Date | null;
  },
): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/complete`,
    method: "POST",
    body: {
      outcome: input.outcome,
      ...(input.message ? { message: input.message } : {}),
      ...(input.usageLimitRetryAt ? { usageLimitRetryAt: input.usageLimitRetryAt } : {}),
    },
  });
}

function excludeLeaseSession(config: CloudPoolConfig, sessionId: string | null): void {
  if (!sessionId) return;
  config.excludedSessionIds = Array.from(new Set([...config.excludedSessionIds, sessionId]));
}

async function invalidateLease(
  config: CloudPoolConfig,
  lease: CloudPoolAcquireResponse,
  input: {
    outcome: "auth_invalid" | "usage_limited";
    message: string;
    usageLimitRetryAt?: Date | null;
  },
): Promise<void> {
  await completeCloudPoolLease(config, lease.leaseId, {
    outcome: input.outcome,
    message: input.message,
    ...(input.outcome === "usage_limited" ? { usageLimitRetryAt: input.usageLimitRetryAt ?? null } : {}),
  }).catch(async () => {
    await releaseCloudPoolLease(
      config,
      lease.leaseId,
      input.outcome === "usage_limited" ? "gsd_usage_limited" : "gsd_auth_invalid",
    ).catch(() => {});
  });
  excludeLeaseSession(config, lease.sessionId);
}

function updateState(
  runtimeDir: string,
  input: {
    poolActive: boolean;
    authPath: string;
    lease: CloudPoolAcquireResponse | null;
    accountId: string | null;
    tracePath?: string | null;
    lastError?: string | null;
    preferredProvider?: string | null;
  },
): void {
  writeRuntimeState(runtimeDir, {
    poolActive: input.poolActive,
    authPath: input.authPath,
    leaseId: input.lease?.leaseId ?? null,
    sessionId: input.lease?.sessionId ?? null,
    accountId: input.accountId ?? null,
    preferredProvider: input.preferredProvider ?? null,
    tracePath: input.tracePath ?? null,
    lastError: input.lastError ?? null,
    updatedAt: new Date().toISOString(),
  });
}

export async function prepareCloudPoolSession(
  cwd: string,
  baseAuthPath: string,
  runtimeDir: string,
): Promise<PreparedCloudPoolSession> {
  const runtimeAuthPath = join(runtimeDir, "auth.json");
  const config = readCloudPoolConfig(cwd);

  if (!config) {
    const authStorage = AuthStorage.create(baseAuthPath);
    updateState(runtimeDir, {
      poolActive: false,
      authPath: baseAuthPath,
      lease: null,
      accountId: null,
      preferredProvider: null,
    });
    return {
      authStorage,
      poolActive: false,
      preferredProvider: null,
      runtimeAuthPath: baseAuthPath,
      runtimeDir,
      rotateOnUsageLimit: async () => false,
      rotateOnAuthInvalid: async () => false,
      cleanup: async () => {},
      finish: async () => {},
    };
  }

  mkdirSync(runtimeDir, { recursive: true });

  const acquireUsableLease = async (): Promise<{ lease: CloudPoolAcquireResponse; credential: OAuthCredential }> => {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxLeaseAcquireAttempts; attempt += 1) {
      if (attempt > 1) {
        await sleep(Math.min(leaseAcquireMaxDelayMs, (attempt - 1) * leaseAcquireBaseDelayMs));
      }

      let lease: CloudPoolAcquireResponse | null = null;
      try {
        lease = await acquireCloudPoolLease(config);
        const credential = await fetchCloudPoolAuthSnapshot(config, lease.leaseId);
        if (!isUsableCredential(credential)) {
          await invalidateLease(config, lease, {
            outcome: "auth_invalid",
            message: formatCredentialFreshnessMessage(credential),
          });
          lastError = cloudPoolError(
            `discarded pooled lease ${lease.leaseId} because ${formatCredentialFreshnessMessage(credential)}`,
          );
          continue;
        }

        const validation = await validateOpenAICodexLease(credential);
        if (validation.outcome === "healthy" || validation.outcome === "indeterminate") {
          if (validation.outcome === "indeterminate") {
            process.stderr.write(
              `[gsd-cloud] Lease ${lease.leaseId} health check was inconclusive: ${validation.message}. Continuing.\n`,
            );
          }
          return { lease, credential };
        }

        await invalidateLease(config, lease, {
          outcome: validation.outcome,
          message: validation.message,
          ...(validation.outcome === "usage_limited" ? { usageLimitRetryAt: validation.retryAt } : {}),
        });
        lastError = cloudPoolError(`discarded pooled lease ${lease.leaseId} because ${validation.message}`);
      } catch (error) {
        if (lease) {
          excludeLeaseSession(config, lease.sessionId);
          await releaseCloudPoolLease(config, lease.leaseId, "gsd_auth_snapshot_failed").catch(() => {});
        }
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }

    throw lastError ?? cloudPoolError("failed to acquire a usable pooled credential");
  };

  const initialLease = await acquireUsableLease();
  let currentLease: CloudPoolAcquireResponse | null = initialLease.lease;
  let cleanedUp = false;
  let rotationPromise: Promise<boolean> | null = null;
  let renewTimer: NodeJS.Timeout | null = null;
  let syncTimer: NodeJS.Timeout | null = null;

  updateRuntimeAuth(runtimeAuthPath, baseAuthPath, initialLease.credential);
  const authStorage = AuthStorage.create(runtimeAuthPath);
  clearRecoveryTrace(cwd);
  updateState(runtimeDir, {
    poolActive: true,
    authPath: runtimeAuthPath,
    lease: currentLease,
    accountId: initialLease.credential.accountId,
    preferredProvider: pooledProviderId,
  });

  const stopRenewTimer = () => {
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };

  const stopSyncTimer = () => {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  };

  const flushPersistentAuth = () => {
    if (existsSync(runtimeAuthPath)) {
      syncPersistentAuth(baseAuthPath, runtimeAuthPath);
    }
  };

  const startSyncTimer = () => {
    stopSyncTimer();
    syncTimer = setInterval(() => {
      try {
        flushPersistentAuth();
      } catch (error) {
        process.stderr.write(`[gsd-cloud] Failed to sync auth state: ${describeError(error)}\n`);
      }
    }, 1_000);
  };

  const startRenewTimer = () => {
    stopRenewTimer();
    renewTimer = setInterval(() => {
      const leaseId = currentLease?.leaseId;
      if (!leaseId) return;
      void renewCloudPoolLease(config, leaseId)
        .then(async () => {
          try {
            const refreshedCredential = await fetchCloudPoolAuthSnapshot(config, leaseId);
            if (isUsableCredential(refreshedCredential)) {
              updateRuntimeAuth(runtimeAuthPath, baseAuthPath, refreshedCredential);
              authStorage.reload();
              updateState(runtimeDir, {
                poolActive: true,
                authPath: runtimeAuthPath,
                lease: currentLease,
                accountId: refreshedCredential.accountId,
                preferredProvider: pooledProviderId,
              });
            } else {
              process.stderr.write(
                `[gsd-cloud] Lease ${leaseId} returned ${formatCredentialFreshnessMessage(refreshedCredential)} during renew sync\n`,
              );
            }
          } catch (error) {
            process.stderr.write(`[gsd-cloud] Credential sync failed: ${describeError(error)}\n`);
          }
        })
        .catch((error) => {
          process.stderr.write(`[gsd-cloud] Lease renew failed: ${describeError(error)}\n`);
        });
    }, Math.max(1_000, Math.floor((config.leaseTtlSec * 1_000) / 3)));
  };

  const recoverLeaseAfterRotationFailure = async (input: {
    outcome: "usage_limited" | "auth_invalid";
    message: string;
    previousLease: CloudPoolAcquireResponse | null;
    note: string;
  }): Promise<boolean> => {
    try {
      const nextLease = await acquireUsableLease();
      currentLease = nextLease.lease;
      updateRuntimeAuth(runtimeAuthPath, baseAuthPath, nextLease.credential);
      authStorage.reload();
      clearRecoveryTrace(cwd);
      updateState(runtimeDir, {
        poolActive: true,
        authPath: runtimeAuthPath,
        lease: currentLease,
        accountId: nextLease.credential.accountId,
        preferredProvider: pooledProviderId,
      });
      startRenewTimer();
      return true;
    } catch (error) {
      const failureMessage = describeError(error);
      const tracePath = writeRecoveryTrace(cwd, {
        outcome: input.outcome,
        message: input.message,
        previousLease: input.previousLease,
        note: input.note,
        attempts: maxLeaseAcquireAttempts,
        errors: [failureMessage],
        poolId: config.poolId,
      });
      updateState(runtimeDir, {
        poolActive: true,
        authPath: runtimeAuthPath,
        lease: null,
        accountId: null,
        preferredProvider: pooledProviderId,
        tracePath,
        lastError: failureMessage,
      });
      process.stderr.write(
        `[gsd-cloud] Cloud pool ${input.outcome} recovery failed after ${maxLeaseAcquireAttempts} acquire attempts. See ${tracePath}\n`,
      );
      return false;
    }
  };

  const rotateLease = async (input: {
    outcome: "usage_limited" | "auth_invalid";
    message: string;
    usageLimitRetryAt?: Date | null;
  }): Promise<boolean> => {
    if (cleanedUp) return false;
    if (rotationPromise) return rotationPromise;

    rotationPromise = (async () => {
      const exhaustedLease = currentLease;
      stopRenewTimer();
      if (!exhaustedLease) {
        return await recoverLeaseAfterRotationFailure({
          outcome: input.outcome,
          message: input.message,
          previousLease: null,
          note: "rotation_requested_without_active_lease",
        });
      }

      try {
        await completeCloudPoolLease(config, exhaustedLease.leaseId, {
          outcome: input.outcome,
          message: input.message,
          ...(input.outcome === "usage_limited" ? { usageLimitRetryAt: input.usageLimitRetryAt ?? null } : {}),
        });
      } catch (error) {
        const currentCredential = authStorage.get(pooledProviderId);
        currentLease = exhaustedLease;
        startRenewTimer();
        const failureMessage = describeError(error);
        const tracePath = writeRecoveryTrace(cwd, {
          outcome: input.outcome,
          message: input.message,
          previousLease: exhaustedLease,
          note: `lease_completion_failed: ${failureMessage}`,
          attempts: 0,
          errors: [failureMessage],
          poolId: config.poolId,
        });
        updateState(runtimeDir, {
          poolActive: true,
          authPath: runtimeAuthPath,
          lease: exhaustedLease,
          accountId: currentCredential?.type === "oauth"
            ? trimString(currentCredential.accountId)
            : null,
          preferredProvider: pooledProviderId,
          tracePath,
          lastError: failureMessage,
        });
        process.stderr.write(
          `[gsd-cloud] Cloud pool ${input.outcome} recovery could not complete the exhausted lease. See ${tracePath}\n`,
        );
        return false;
      }

      currentLease = null;
      excludeLeaseSession(config, exhaustedLease.sessionId);
      return await recoverLeaseAfterRotationFailure({
        outcome: input.outcome,
        message: input.message,
        previousLease: exhaustedLease,
        note: "replacement_lease_required",
      });
    })().finally(() => {
      rotationPromise = null;
    });

    return await rotationPromise;
  };

  const rotateOnUsageLimit = async (message: string): Promise<boolean> => {
    const signal = parseUsageLimitSignal(message);
    if (!signal) return false;
    return await rotateLease({
      outcome: "usage_limited",
      message: signal.message,
      usageLimitRetryAt: signal.retryAt,
    });
  };

  const rotateOnAuthInvalid = async (message: string): Promise<boolean> => {
    const signal = parseAuthInvalidSignal(message);
    if (!signal) return false;
    return await rotateLease({
      outcome: "auth_invalid",
      message: signal.message,
    });
  };

  const finish = async (outcome?: CloudPoolCompleteOutcome | null) => {
    if (cleanedUp) return;
    cleanedUp = true;
    await rotationPromise?.catch(() => {});
    stopRenewTimer();
    stopSyncTimer();
    flushPersistentAuth();

    const leaseId = currentLease?.leaseId;
    currentLease = null;
    if (leaseId) {
      if (outcome) {
        await completeCloudPoolLease(config, leaseId, { outcome }).catch(() => {});
      } else {
        await releaseCloudPoolLease(config, leaseId, "gsd_exit").catch(() => {});
      }
    }

    flushPersistentAuth();
    rmSync(runtimeAuthPath, { force: true });
    updateState(runtimeDir, {
      poolActive: false,
      authPath: runtimeAuthPath,
      lease: null,
      accountId: null,
      preferredProvider: pooledProviderId,
    });
  };

  startRenewTimer();
  startSyncTimer();

  return {
    authStorage,
    poolActive: true,
    preferredProvider: pooledProviderId,
    runtimeAuthPath,
    runtimeDir,
    rotateOnUsageLimit,
    rotateOnAuthInvalid,
    cleanup: async () => await finish(null),
    finish,
  };
}

export { getRecoveryTracePath };
