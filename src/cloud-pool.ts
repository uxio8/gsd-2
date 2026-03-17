import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { hostname } from 'node:os'
import { fileURLToPath } from 'node:url'
import { AuthStorage, FileAuthStorageBackend } from '@mariozechner/pi-coding-agent'
import { appRoot } from './app-paths.js'

type LockResult<T> = {
  result: T
  next?: string
}

type JsonRecord = Record<string, unknown>

type OpenAICodexCredential = {
  type: 'oauth'
  access: string
  refresh: string
  expires: number
  accountId: string
}

export interface CloudPoolConfig {
  apiUrl: string
  apiKey: string
  poolId: string
  leaseTtlSec: number
  consumerId: string
  clientInstanceId: string
  consumerType: 'remote_runner' | 'paperclip_client'
  pinnedSessionId?: string
  excludedSessionIds: string[]
}

export interface CloudPoolAcquireResponse {
  leaseId: string
  accountId: string | null
  sessionId: string | null
}

export type CloudPoolCompleteOutcome =
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'usage_limited'
  | 'auth_invalid'

type UsageLimitSignal = {
  message: string
  retryAt: Date | null
}

type AuthInvalidSignal = {
  message: string
}

export interface PreparedCloudPoolSession {
  authStorage: AuthStorage
  poolActive: boolean
  preferredProvider: string | null
  rotateOnUsageLimit: (message: string) => Promise<boolean>
  rotateOnAuthInvalid: (message: string) => Promise<boolean>
  cleanup: () => Promise<void>
}

type CloudPoolGlobal = typeof globalThis & {
  __GSD_ACTIVE_CLOUD_POOL_SESSION?: PreparedCloudPoolSession
}

let activeCloudPoolSession: PreparedCloudPoolSession | null = null
const minCloudPoolAccessTokenLifetimeMs = 5 * 60_000
const maxCloudPoolLeaseAcquireAttempts = 6
const cloudPoolLeaseAcquireBaseDelayMs = 250
const cloudPoolLeaseAcquireMaxDelayMs = 1_000
const cloudPoolRecoveryTraceFile = 'cloud-pool-recovery.json'
const defaultCodexLeaseValidationBaseUrl = 'https://chatgpt.com/backend-api'
const codexLeaseValidationTimeoutMs = 8_000

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeUrlBase(value: string): string {
  return value.replace(/\/+$/, '')
}

function readPositiveInt(value: string, fallback: number): number {
  if (!value) return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function parseListEnv(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(/[,\n]/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  )
}

function cloudPoolError(message: string): Error {
  return new Error(`GSD cloud pool: ${message}`)
}

export function getCloudPoolRecoveryTracePath(cwd: string): string {
  return join(cwd, '.gsd', cloudPoolRecoveryTraceFile)
}

function clearCloudPoolRecoveryTrace(cwd: string): void {
  const tracePath = getCloudPoolRecoveryTracePath(cwd)
  if (existsSync(tracePath)) {
    rmSync(tracePath, { force: true })
  }
}

function writeCloudPoolRecoveryTrace(
  cwd: string,
  input: {
    outcome: 'usage_limited' | 'auth_invalid'
    message: string
    previousLease: CloudPoolAcquireResponse | null
    note: string
    attempts: number
    errors: string[]
    poolId: string
  },
): string {
  const tracePath = getCloudPoolRecoveryTracePath(cwd)
  mkdirSync(dirname(tracePath), { recursive: true })
  writeFileSync(
    tracePath,
    JSON.stringify({
      detectedAt: new Date().toISOString(),
      status: 'failed',
      reason: input.outcome,
      message: input.message,
      poolId: input.poolId,
      previousLeaseId: input.previousLease?.leaseId ?? null,
      previousSessionId: input.previousLease?.sessionId ?? null,
      attempts: input.attempts,
      note: input.note,
      errors: input.errors,
    }, null, 2),
    'utf8',
  )
  return tracePath
}

function describeCloudPoolError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function parseRetryDelay(message: string, unit: 'second' | 'minute' | 'hour' | 'day'): number | null {
  const aliases: Record<typeof unit, string> = {
    second: 'seconds?|secs?|s',
    minute: 'minutes?|mins?|m',
    hour: 'hours?|hrs?|h',
    day: 'days?|d',
  }
  const match = message.match(new RegExp(`try again in\\s*~?(\\d+)\\s*(?:${aliases[unit]})\\b`, 'i'))
  if (!match) return null
  const amount = Number(match[1])
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

function parseRetryClock(message: string, now: Date): Date | null {
  const match = message.match(/try again at\s+(\d{1,2}):(\d{2})(?:\s*([ap]m))?/i)
  if (!match) return null

  let hour = Number(match[1])
  const minute = Number(match[2])
  const suffix = match[3]?.toLowerCase()
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null

  if (suffix === 'pm' && hour < 12) hour += 12
  if (suffix === 'am' && hour === 12) hour = 0
  if (!suffix && hour > 23) return null

  const retryAt = new Date(now)
  retryAt.setSeconds(0, 0)
  retryAt.setHours(hour, minute, 0, 0)
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1)
  }
  return retryAt
}

export function parseUsageLimitSignal(message: string, now = new Date()): UsageLimitSignal | null {
  const trimmed = trimString(message)
  if (!trimmed) return null

  const normalized = trimmed.toLowerCase()
  const looksLikeUsageLimit =
    normalized.includes('chatgpt usage limit') ||
    normalized.includes('hit your usage limit') ||
    normalized.includes("you've hit your usage limit")

  if (!looksLikeUsageLimit) return null

  const minutes = parseRetryDelay(trimmed, 'minute')
  const hours = minutes == null ? parseRetryDelay(trimmed, 'hour') : null
  const days = minutes == null && hours == null ? parseRetryDelay(trimmed, 'day') : null
  const seconds =
    minutes == null && hours == null && days == null ? parseRetryDelay(trimmed, 'second') : null

  let retryAt: Date | null = null
  if (minutes != null) retryAt = new Date(now.getTime() + minutes * 60_000)
  else if (hours != null) retryAt = new Date(now.getTime() + hours * 60 * 60_000)
  else if (days != null) retryAt = new Date(now.getTime() + days * 24 * 60 * 60_000)
  else if (seconds != null) retryAt = new Date(now.getTime() + seconds * 1_000)
  else retryAt = parseRetryClock(trimmed, now)

  return {
    message: trimmed,
    retryAt,
  }
}

export function parseAuthInvalidSignal(message: string): AuthInvalidSignal | null {
  const trimmed = trimString(message)
  if (!trimmed) return null

  const normalized = trimmed.toLowerCase()
  const looksLikeAuthInvalid =
    normalized.includes('deactivated_workspace') ||
    normalized.includes('refresh_token_reused') ||
    normalized.includes('invalid_grant') ||
    normalized.includes('invalid refresh token')

  if (!looksLikeAuthInvalid) return null

  return {
    message: trimmed,
  }
}

export function getActiveCloudPoolSession(): PreparedCloudPoolSession | null {
  return activeCloudPoolSession ?? (globalThis as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION ?? null
}

function isUsableCloudPoolCredential(
  credential: OpenAICodexCredential,
  now = Date.now(),
): boolean {
  return credential.expires - now > minCloudPoolAccessTokenLifetimeMs
}

function formatCredentialFreshnessMessage(credential: OpenAICodexCredential, now = Date.now()): string {
  const minutes = Math.round((credential.expires - now) / 60_000)
  return `leased access token expired or near expiry (${minutes} min remaining)`
}

function excludeLeaseSession(config: CloudPoolConfig, sessionId: string | null): void {
  if (!sessionId) return
  config.excludedSessionIds = Array.from(new Set([...config.excludedSessionIds, sessionId]))
}

async function invalidateLease(
  config: CloudPoolConfig,
  lease: CloudPoolAcquireResponse,
  input: {
    outcome: 'auth_invalid' | 'usage_limited'
    message: string
    usageLimitRetryAt?: Date | null
  },
): Promise<void> {
  await completeCloudPoolLease(config, lease.leaseId, {
    outcome: input.outcome,
    message: input.message,
    ...(input.outcome === 'usage_limited'
      ? { usageLimitRetryAt: input.usageLimitRetryAt ?? null }
      : {}),
  }).catch(async () => {
    await releaseCloudPoolLease(
      config,
      lease.leaseId,
      input.outcome === 'usage_limited' ? 'gsd_usage_limited' : 'gsd_auth_invalid',
    ).catch(() => {})
  })
  excludeLeaseSession(config, lease.sessionId)
}

type CodexLeaseValidationResult =
  | { outcome: 'healthy' }
  | { outcome: 'auth_invalid'; message: string }
  | { outcome: 'usage_limited'; message: string; retryAt: Date | null }
  | { outcome: 'indeterminate'; message: string }

function getCodexLeaseValidationBaseUrl(): string {
  return normalizeUrlBase(
    trimString(process.env.GSD_CLOUD_POOL_CODEX_BASE_URL) || defaultCodexLeaseValidationBaseUrl,
  )
}

function shouldValidateOpenAICodexLease(): boolean {
  const configured = trimString(process.env.GSD_CLOUD_POOL_VALIDATE_LEASES)
  if (!configured) return true
  return !/^(0|false|no)$/i.test(configured)
}

function resolveCodexLeaseValidationUrl(baseUrl: string): string {
  const normalized = normalizeUrlBase(baseUrl)
  if (normalized.endsWith('/codex/responses')) return normalized
  if (normalized.endsWith('/codex')) return `${normalized}/responses`
  return `${normalized}/codex/responses`
}

function formatCodexValidationError(
  raw: string,
  status: number,
  statusText: string,
  now = Date.now(),
): string {
  const trimmed = trimString(raw)
  if (parseAuthInvalidSignal(trimmed)) return trimmed

  let message = trimmed || statusText || `request failed with status ${status}`
  try {
    const parsed = JSON.parse(raw) as JsonRecord
    const error =
      parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as JsonRecord)
        : null
    const detail = parsed.detail

    const errorCode = trimString(error?.code || error?.type)
    if (/usage_limit_reached|usage_not_included|rate_limit_exceeded/i.test(errorCode) || status === 429) {
      const plan = trimString(error?.plan_type)
      const resetAtRaw = error?.resets_at
      const resetAt = typeof resetAtRaw === 'number' && Number.isFinite(resetAtRaw) ? resetAtRaw * 1_000 : null
      const mins = resetAt != null ? Math.max(0, Math.round((resetAt - now) / 60_000)) : undefined
      const when = mins !== undefined ? ` Try again in ~${mins} min.` : ''
      return `You have hit your ChatGPT usage limit${plan ? ` (${plan.toLowerCase()} plan)` : ''}.${when}`.trim()
    }

    if (typeof error?.message === 'string' && error.message.trim()) {
      message = error.message.trim()
    } else if (typeof detail === 'string' && detail.trim()) {
      message = detail.trim()
    } else if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
      message = JSON.stringify({ detail })
    }
  } catch {
    // Keep the raw body as-is when the backend response is not JSON.
  }

  return message
}

async function validateOpenAICodexLease(
  credential: OpenAICodexCredential,
): Promise<CodexLeaseValidationResult> {
  if (!shouldValidateOpenAICodexLease()) {
    return { outcome: 'healthy' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), codexLeaseValidationTimeoutMs)

  try {
    const response = await fetch(resolveCodexLeaseValidationUrl(getCodexLeaseValidationBaseUrl()), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential.access}`,
        'chatgpt-account-id': credential.accountId,
        'OpenAI-Beta': 'responses=experimental',
        originator: 'pi',
        'User-Agent': `gsd/${process.env.GSD_VERSION || '0.0.0'} lease-validator`,
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        store: false,
        stream: true,
        instructions: 'Reply with OK.',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }],
        text: { verbosity: 'low' },
        tool_choice: 'auto',
        parallel_tool_calls: true,
      }),
      signal: controller.signal,
    })

    if (response.ok) {
      await response.body?.cancel().catch(() => {})
      return { outcome: 'healthy' }
    }

    const raw = await response.text().catch(() => '')
    const message = formatCodexValidationError(raw, response.status, response.statusText)
    const authSignal = parseAuthInvalidSignal(message)
    if (authSignal) {
      return {
        outcome: 'auth_invalid',
        message: authSignal.message,
      }
    }

    const usageSignal = parseUsageLimitSignal(message)
    if (usageSignal) {
      return {
        outcome: 'usage_limited',
        message: usageSignal.message,
        retryAt: usageSignal.retryAt,
      }
    }

    return {
      outcome: 'indeterminate',
      message,
    }
  } catch (error) {
    return {
      outcome: 'indeterminate',
      message: describeCloudPoolError(error),
    }
  } finally {
    clearTimeout(timer)
  }
}

function unquoteEnvValue(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseEnvFile(filePath: string): Record<string, string> {
  const values: Record<string, string> = {}
  const content = readFileSync(filePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const eqIndex = normalized.indexOf('=')
    if (eqIndex <= 0) continue
    const key = normalized.slice(0, eqIndex).trim()
    const value = unquoteEnvValue(normalized.slice(eqIndex + 1))
    if (key) values[key] = value
  }
  return values
}

function findDefaultPoolEnvFile(cwd: string): string | null {
  const explicit = trimString(process.env.GSD_CLOUD_POOL_ENV_FILE || process.env.POOL_ENV_FILE)
  if (explicit) {
    const resolvedExplicit = resolve(explicit)
    if (existsSync(resolvedExplicit)) return resolvedExplicit
  }

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const candidates = [
    join(appRoot, 'cloud-pool.env'),
    resolve(cwd, '..', 'codex-pool-cloud', '.secrets', 'friend_pool_use.env'),
    resolve(packageRoot, '..', 'codex-pool-cloud', '.secrets', 'friend_pool_use.env'),
  ]

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  return null
}

export function readCloudPoolConfig(cwd: string): CloudPoolConfig | null {
  const envFilePath = findDefaultPoolEnvFile(cwd)
  const fileVars = envFilePath ? parseEnvFile(envFilePath) : {}

  const apiUrl = trimString(process.env.GSD_CLOUD_POOL_URL || process.env.POOL_URL || fileVars.POOL_URL)
  const apiKey = trimString(
    process.env.GSD_CLOUD_POOL_TOKEN || process.env.POOL_TOKEN || fileVars.POOL_TOKEN,
  )
  const poolId = trimString(
    process.env.GSD_CLOUD_POOL_SLUG || process.env.POOL_SLUG || fileVars.POOL_SLUG,
  )

  if (!apiUrl && !apiKey && !poolId) return null

  if (!apiUrl || !apiKey || !poolId) {
    throw cloudPoolError(
      'incomplete configuration. Set GSD_CLOUD_POOL_URL, GSD_CLOUD_POOL_TOKEN, and GSD_CLOUD_POOL_SLUG (or POOL_URL, POOL_TOKEN, and POOL_SLUG).',
    )
  }

  const consumerTypeRaw = trimString(
    process.env.GSD_CLOUD_POOL_CONSUMER_TYPE || process.env.POOL_CONSUMER_TYPE,
  )
  const consumerType =
    consumerTypeRaw === 'paperclip_client' ? 'paperclip_client' : 'remote_runner'
  const leaseTtlSec = readPositiveInt(
    trimString(process.env.GSD_CLOUD_POOL_LEASE_TTL_SEC || process.env.POOL_LEASE_TTL_SEC),
    300,
  )

  return {
    apiUrl: normalizeUrlBase(apiUrl),
    apiKey,
    poolId,
    leaseTtlSec,
    consumerType,
    consumerId:
      trimString(process.env.GSD_CLOUD_POOL_CONSUMER_ID || process.env.POOL_CONSUMER_ID) ||
      `gsd:${basename(cwd)}:${process.pid}`,
    clientInstanceId:
      trimString(process.env.GSD_CLOUD_POOL_CLIENT_INSTANCE_ID || process.env.POOL_CLIENT_INSTANCE_ID) ||
      `gsd-${hostname()}-${process.pid}`,
    pinnedSessionId: trimString(
      process.env.GSD_CLOUD_POOL_PINNED_SESSION_ID || process.env.POOL_PINNED_SESSION_ID,
    ) || undefined,
    excludedSessionIds: parseListEnv(
      trimString(
        process.env.GSD_CLOUD_POOL_EXCLUDED_SESSION_IDS || process.env.POOL_EXCLUDED_SESSION_IDS,
      ),
    ),
  }
}

async function poolRequest(
  config: CloudPoolConfig,
  input: {
    path: string
    method?: 'GET' | 'POST'
    body?: unknown
    parseAs?: 'json' | 'text'
    timeoutMs?: number
  },
): Promise<{ body: unknown; headers: Headers }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(2_000, input.timeoutMs ?? 10_000))

  try {
    const response = await fetch(
      new URL(input.path.replace(/^\//, ''), `${config.apiUrl}/`),
      {
        method: input.method ?? (input.body == null ? 'GET' : 'POST'),
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          ...(input.body == null ? {} : { 'Content-Type': 'application/json' }),
        },
        body: input.body == null ? null : JSON.stringify(input.body),
        signal: controller.signal,
      },
    )

    const parseAsText =
      input.parseAs === 'text' ||
      !(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
    const body = parseAsText ? await response.text() : await response.json().catch(() => null)

    if (!response.ok) {
      const message =
        typeof body === 'string'
          ? body.trim()
          : trimString((body as JsonRecord | null)?.error) ||
            trimString((body as JsonRecord | null)?.message) ||
            `request failed with status ${response.status}`
      throw cloudPoolError(message)
    }

    return { body, headers: response.headers }
  } finally {
    clearTimeout(timer)
  }
}

function decodeJwtPayload(token: string): JsonRecord {
  const parts = token.split('.')
  if (parts.length < 2) {
    throw cloudPoolError('invalid OpenAI Codex access token in leased auth snapshot')
  }

  try {
    const payload = Buffer.from(parts[1], 'base64url').toString('utf8')
    const parsed = JSON.parse(payload)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('payload is not an object')
    }
    return parsed as JsonRecord
  } catch (error) {
    throw cloudPoolError(
      `failed to decode OpenAI Codex access token payload: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function extractExpiryMs(accessToken: string): number {
  const payload = decodeJwtPayload(accessToken)
  const exp = payload.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) {
    throw cloudPoolError('leased OpenAI Codex access token is missing exp')
  }
  return exp * 1_000
}

function extractAccountId(accessToken: string): string {
  const payload = decodeJwtPayload(accessToken)
  const auth = payload['https://api.openai.com/auth']
  if (auth && typeof auth === 'object' && !Array.isArray(auth)) {
    const value = trimString((auth as JsonRecord).chatgpt_account_id)
    if (value) return value
  }
  return ''
}

function parseJsonRecord(raw: string | undefined): JsonRecord {
  if (!raw?.trim()) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('expected a JSON object')
  }
  return parsed as JsonRecord
}

export function buildPiOpenAICodexCredential(raw: unknown): OpenAICodexCredential {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw cloudPoolError('leased auth snapshot is not a JSON object')
  }

  const record = raw as JsonRecord
  const tokens =
    record.tokens && typeof record.tokens === 'object' && !Array.isArray(record.tokens)
      ? (record.tokens as JsonRecord)
      : null

  const access = trimString(tokens?.access_token)
  const refresh = trimString(tokens?.refresh_token)
  const accountId = trimString(tokens?.account_id) || extractAccountId(access)
  const expires = access ? extractExpiryMs(access) : 0

  if (!access || !refresh || !accountId || !expires) {
    throw cloudPoolError(
      'leased auth snapshot is missing tokens.access_token, tokens.refresh_token, tokens.account_id, or a valid token expiry',
    )
  }

  return {
    type: 'oauth',
    access,
    refresh,
    expires,
    accountId,
  }
}

export class OverlayAuthStorageBackend {
  private readonly fileBackend: FileAuthStorageBackend
  private readonly provider: string
  private overlayCredential: JsonRecord

  constructor(authPath: string, provider: string, overlayCredential: JsonRecord) {
    this.fileBackend = new FileAuthStorageBackend(authPath)
    this.provider = provider
    this.overlayCredential = { ...overlayCredential }
  }

  private injectOverlay(current: string | undefined): string {
    const data = parseJsonRecord(current)
    data[this.provider] = { ...this.overlayCredential }
    return JSON.stringify(data, null, 2)
  }

  private stripOverlay(next: string): string {
    const data = parseJsonRecord(next)
    const providerValue = data[this.provider]
    if (providerValue && typeof providerValue === 'object' && !Array.isArray(providerValue)) {
      this.overlayCredential = { ...(providerValue as JsonRecord) }
    }
    delete data[this.provider]
    return JSON.stringify(data, null, 2)
  }

  withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
    return this.fileBackend.withLock((current) => {
      const { result, next } = fn(this.injectOverlay(current))
      return next === undefined ? { result } : { result, next: this.stripOverlay(next) }
    })
  }

  withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T> {
    return this.fileBackend.withLockAsync(async (current) => {
      const { result, next } = await fn(this.injectOverlay(current))
      return next === undefined ? { result } : { result, next: this.stripOverlay(next) }
    })
  }
}

export function createCloudPoolAuthStorage(
  authPath: string,
  credential: OpenAICodexCredential,
): AuthStorage {
  return AuthStorage.fromStorage(
    new OverlayAuthStorageBackend(authPath, 'openai-codex', credential),
  )
}

function parseAcquireResponse(raw: unknown): CloudPoolAcquireResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw cloudPoolError('invalid acquire response from pool')
  }

  const record = raw as JsonRecord
  const leaseId = trimString(record.leaseId)
  if (!leaseId) throw cloudPoolError('pool acquire response is missing leaseId')

  return {
    leaseId,
    accountId: trimString(record.accountId) || null,
    sessionId: trimString(record.sessionId) || null,
  }
}

export async function releaseCloudPoolLease(
  config: CloudPoolConfig,
  leaseId: string,
  reason: string,
): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/release`,
    method: 'POST',
    body: { reason },
  })
}

export async function completeCloudPoolLease(
  config: CloudPoolConfig,
  leaseId: string,
  input: {
    outcome: CloudPoolCompleteOutcome
    message?: string
    usageLimitRetryAt?: Date | null
  },
): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/complete`,
    method: 'POST',
    body: {
      outcome: input.outcome,
      ...(input.message ? { message: input.message } : {}),
      ...(input.usageLimitRetryAt ? { usageLimitRetryAt: input.usageLimitRetryAt } : {}),
    },
  })
}

export async function renewCloudPoolLease(
  config: CloudPoolConfig,
  leaseId: string,
): Promise<void> {
  await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/renew`,
    method: 'POST',
  })
}

export async function fetchCloudPoolAuthSnapshotText(
  config: CloudPoolConfig,
  leaseId: string,
): Promise<string> {
  const snapshotResponse = await poolRequest(config, {
    path: `/v1/leases/${encodeURIComponent(leaseId)}/auth-snapshot`,
    parseAs: 'text',
  })
  return typeof snapshotResponse.body === 'string'
    ? snapshotResponse.body
    : JSON.stringify(snapshotResponse.body)
}

export async function acquireCloudPoolLease(
  config: CloudPoolConfig,
): Promise<CloudPoolAcquireResponse> {
  const acquireBody: JsonRecord = {
    clientInstanceId: config.clientInstanceId,
    consumerType: config.consumerType,
    consumerId: config.consumerId,
    leaseTtlSec: config.leaseTtlSec,
  }
  if (config.pinnedSessionId) acquireBody.pinnedSessionId = config.pinnedSessionId
  if (config.excludedSessionIds.length > 0) {
    acquireBody.excludedSessionIds = config.excludedSessionIds
  }

  return parseAcquireResponse(
    (
      await poolRequest(config, {
        path: `/v1/pools/${encodeURIComponent(config.poolId)}/leases/acquire`,
        method: 'POST',
        body: acquireBody,
      })
    ).body,
  )
}

export async function prepareCloudPoolSession(
  cwd: string,
  authPath: string,
): Promise<PreparedCloudPoolSession> {
  const config = readCloudPoolConfig(cwd)
  if (!config) {
    activeCloudPoolSession = null
    delete (globalThis as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION
    return {
      authStorage: AuthStorage.create(authPath),
      poolActive: false,
      preferredProvider: null,
      rotateOnUsageLimit: async () => false,
      rotateOnAuthInvalid: async () => false,
      cleanup: async () => {},
    }
  }

  const readLeaseCredential = async (leaseId: string): Promise<OpenAICodexCredential> => {
    const snapshotText = await fetchCloudPoolAuthSnapshotText(config, leaseId)
    return buildPiOpenAICodexCredential(JSON.parse(snapshotText))
  }

  const acquireUsableLease = async (): Promise<{
    lease: CloudPoolAcquireResponse
    credential: OpenAICodexCredential
  }> => {
    let lastError: Error | null = null

    for (let attempt = 1; attempt <= maxCloudPoolLeaseAcquireAttempts; attempt += 1) {
      if (attempt > 1) {
        await sleep(Math.min(cloudPoolLeaseAcquireMaxDelayMs, (attempt - 1) * cloudPoolLeaseAcquireBaseDelayMs))
      }

      let lease: CloudPoolAcquireResponse | null = null
      try {
        lease = await acquireCloudPoolLease(config)
        const credential = await readLeaseCredential(lease.leaseId)
        if (isUsableCloudPoolCredential(credential)) {
          const validation = await validateOpenAICodexLease(credential)
          if (validation.outcome === 'healthy') {
            return { lease, credential }
          }

          if (validation.outcome === 'auth_invalid' || validation.outcome === 'usage_limited') {
            await invalidateLease(config, lease, {
              outcome: validation.outcome,
              message: validation.message,
              ...(validation.outcome === 'usage_limited'
                ? { usageLimitRetryAt: validation.retryAt }
                : {}),
            })
            lastError = cloudPoolError(
              `discarded pooled lease ${lease.leaseId} because ${validation.message}`,
            )
            continue
          }

          process.stderr.write(
            `[gsd] Cloud pool lease ${lease.leaseId} health check was inconclusive: ${validation.message}. Proceeding with the lease.\n`,
          )
          return { lease, credential }
        }

        await invalidateLease(config, lease, {
          outcome: 'auth_invalid',
          message: formatCredentialFreshnessMessage(credential),
        })
        lastError = cloudPoolError(
          `discarded pooled lease ${lease.leaseId} because ${formatCredentialFreshnessMessage(credential)}`,
        )
      } catch (error) {
        if (lease) {
          excludeLeaseSession(config, lease.sessionId)
          await releaseCloudPoolLease(config, lease.leaseId, 'gsd_auth_snapshot_failed').catch(() => {})
        }
        lastError = error instanceof Error ? error : new Error(String(error))
      }
    }

    throw lastError ?? cloudPoolError('failed to acquire a usable pooled credential')
  }

  const initialLease = await acquireUsableLease()
  let currentLease: CloudPoolAcquireResponse | null = initialLease.lease
  const initialCredential: OpenAICodexCredential = initialLease.credential

  const authStorage = createCloudPoolAuthStorage(authPath, initialCredential)
  clearCloudPoolRecoveryTrace(cwd)
  let renewTimer: NodeJS.Timeout | null = null
  let cleanedUp = false
  let rotationPromise: Promise<boolean> | null = null

  const stopRenewTimer = () => {
    if (renewTimer) {
      clearInterval(renewTimer)
      renewTimer = null
    }
  }

  const startRenewTimer = () => {
    stopRenewTimer()
    renewTimer = setInterval(() => {
      const leaseId = currentLease?.leaseId
      if (!leaseId) return
      void renewCloudPoolLease(config, leaseId)
        .then(async () => {
          try {
            const refreshedCredential = await readLeaseCredential(leaseId)
            if (isUsableCloudPoolCredential(refreshedCredential)) {
              authStorage.set('openai-codex', refreshedCredential)
            } else {
              process.stderr.write(
                `[gsd] Cloud pool lease ${leaseId} returned ${formatCredentialFreshnessMessage(refreshedCredential)} during renew sync\n`,
              )
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            process.stderr.write(`[gsd] Cloud pool credential sync failed: ${message}\n`)
          }
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          process.stderr.write(`[gsd] Cloud pool renew failed: ${message}\n`)
        })
    }, Math.max(1_000, Math.floor((config.leaseTtlSec * 1_000) / 3)))
  }

  const recoverLeaseAfterRotationFailure = async (input: {
    outcome: 'usage_limited' | 'auth_invalid'
    message: string
    previousLease: CloudPoolAcquireResponse | null
    note: string
  }): Promise<boolean> => {
    try {
      const nextLease = await acquireUsableLease()
      currentLease = nextLease.lease
      authStorage.set('openai-codex', nextLease.credential)
      clearCloudPoolRecoveryTrace(cwd)
      startRenewTimer()
      return true
    } catch (error) {
      const failureMessage = describeCloudPoolError(error)
      const tracePath = writeCloudPoolRecoveryTrace(cwd, {
        outcome: input.outcome,
        message: input.message,
        previousLease: input.previousLease,
        note: input.note,
        attempts: maxCloudPoolLeaseAcquireAttempts,
        errors: [failureMessage],
        poolId: config.poolId,
      })
      process.stderr.write(
        `[gsd] Cloud pool ${input.outcome} recovery failed after ${maxCloudPoolLeaseAcquireAttempts} acquire attempts. See ${tracePath}\n`,
      )
      return false
    }
  }

  const rotateLease = async (input: {
    outcome: 'usage_limited' | 'auth_invalid'
    message: string
    usageLimitRetryAt?: Date | null
  }): Promise<boolean> => {
    if (cleanedUp) return false
    if (rotationPromise) return rotationPromise

    rotationPromise = (async () => {
      const exhaustedLease = currentLease
      stopRenewTimer()
      if (!exhaustedLease) {
        return recoverLeaseAfterRotationFailure({
          outcome: input.outcome,
          message: input.message,
          previousLease: null,
          note: 'rotation_requested_without_active_lease',
        })
      }

      try {
        await completeCloudPoolLease(config, exhaustedLease.leaseId, {
          outcome: input.outcome,
          message: input.message,
          ...(input.outcome === 'usage_limited'
            ? { usageLimitRetryAt: input.usageLimitRetryAt ?? null }
            : {}),
        })
      } catch (error) {
        currentLease = exhaustedLease
        startRenewTimer()
        const failureMessage = describeCloudPoolError(error)
        const tracePath = writeCloudPoolRecoveryTrace(cwd, {
          outcome: input.outcome,
          message: input.message,
          previousLease: exhaustedLease,
          note: `lease_completion_failed: ${failureMessage}`,
          attempts: 0,
          errors: [failureMessage],
          poolId: config.poolId,
        })
        process.stderr.write(
          `[gsd] Cloud pool ${input.outcome} recovery could not complete the exhausted lease. See ${tracePath}\n`,
        )
        return false
      }

      currentLease = null
      excludeLeaseSession(config, exhaustedLease.sessionId)

      return recoverLeaseAfterRotationFailure({
        outcome: input.outcome,
        message: input.message,
        previousLease: exhaustedLease,
        note: 'replacement_lease_required',
      })
    })().finally(() => {
      rotationPromise = null
    })

    return rotationPromise
  }

  const rotateOnUsageLimit = async (message: string): Promise<boolean> => {
    const signal = parseUsageLimitSignal(message)
    if (!signal) return false

    return rotateLease({
      outcome: 'usage_limited',
      message: signal.message,
      usageLimitRetryAt: signal.retryAt,
    })
  }

  const rotateOnAuthInvalid = async (message: string): Promise<boolean> => {
    const signal = parseAuthInvalidSignal(message)
    if (!signal) return false

    return rotateLease({
      outcome: 'auth_invalid',
      message: signal.message,
    })
  }

  const cleanup = async () => {
    if (cleanedUp) return
    cleanedUp = true
    await rotationPromise?.catch(() => {})
    stopRenewTimer()
    const leaseId = currentLease?.leaseId
    currentLease = null
    if (leaseId) {
      await releaseCloudPoolLease(config, leaseId, 'gsd_exit').catch(() => {})
    }
    if (activeCloudPoolSession === preparedSession) {
      activeCloudPoolSession = null
    }
    if ((globalThis as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION === preparedSession) {
      delete (globalThis as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION
    }
  }

  const preparedSession: PreparedCloudPoolSession = {
    authStorage,
    poolActive: true,
    preferredProvider: 'openai-codex',
    rotateOnUsageLimit,
    rotateOnAuthInvalid,
    cleanup,
  }
  startRenewTimer()
  activeCloudPoolSession = preparedSession
  ;(globalThis as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION = preparedSession
  return preparedSession
}
