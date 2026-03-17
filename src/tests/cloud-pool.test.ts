import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildPiOpenAICodexCredential,
  createCloudPoolAuthStorage,
  getCloudPoolRecoveryTracePath,
  parseAuthInvalidSignal,
  parseUsageLimitSignal,
  prepareCloudPoolSession,
} from '../cloud-pool.ts'

process.env.GSD_CLOUD_POOL_VALIDATE_LEASES = '0'

function makeJwt(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`
}

test('buildPiOpenAICodexCredential translates leased Codex auth into Pi OAuth shape', () => {
  const accessToken = makeJwt({
    exp: 1_777_777_777,
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acct-from-jwt',
    },
  })

  const credential = buildPiOpenAICodexCredential({
    tokens: {
      access_token: accessToken,
      refresh_token: 'refresh-token',
      account_id: 'acct-from-snapshot',
    },
  })

  assert.deepEqual(credential, {
    type: 'oauth',
    access: accessToken,
    refresh: 'refresh-token',
    expires: 1_777_777_777_000,
    accountId: 'acct-from-snapshot',
  })
})

test('cloud pool auth overlay keeps openai-codex session-only and persists local keys', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-test-'))
  const authPath = join(tmp, 'auth.json')
  writeFileSync(
    authPath,
    JSON.stringify({
      brave: { type: 'api_key', key: 'brave-key' },
    }, null, 2),
  )

  const initialCredential = {
    type: 'oauth' as const,
    access: makeJwt({
      exp: 1_800_000_000,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' },
    }),
    refresh: 'refresh-1',
    expires: 1_800_000_000_000,
    accountId: 'acct-1',
  }

  try {
    const authStorage = createCloudPoolAuthStorage(authPath, initialCredential)

    assert.deepEqual(authStorage.get('openai-codex'), initialCredential)
    assert.deepEqual(authStorage.get('brave'), { type: 'api_key', key: 'brave-key' })

    authStorage.set('context7', { type: 'api_key', key: 'ctx-key' })

    const rotatedCredential = {
      type: 'oauth' as const,
      access: makeJwt({
        exp: 1_900_000_000,
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' },
      }),
      refresh: 'refresh-2',
      expires: 1_900_000_000_000,
      accountId: 'acct-1',
    }
    authStorage.set('openai-codex', rotatedCredential)
    authStorage.reload()

    assert.deepEqual(authStorage.get('openai-codex'), rotatedCredential)
    assert.deepEqual(authStorage.get('context7'), { type: 'api_key', key: 'ctx-key' })

    const persisted = JSON.parse(readFileSync(authPath, 'utf8'))
    assert.equal(persisted['openai-codex'], undefined)
    assert.deepEqual(persisted.brave, { type: 'api_key', key: 'brave-key' })
    assert.deepEqual(persisted.context7, { type: 'api_key', key: 'ctx-key' })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession loads pool credentials from env file fallback', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-envfile-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const accessToken = makeJwt({
    exp: 1_950_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-env-file' },
  })
  const requests: string[] = []

  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ leaseId: 'lease-env-file', accountId: 'acct-env-file', sessionId: 'sess-env-file' }))
      return
    }

    if (req.url === '/v1/leases/lease-env-file/auth-snapshot' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        tokens: {
          access_token: accessToken,
          refresh_token: 'refresh-env-file',
          account_id: 'acct-env-file',
        },
      }))
      return
    }

    if (req.url === '/v1/leases/lease-env-file/release' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (req.url === '/v1/leases/lease-env-file/renew' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    assert.equal(session.poolActive, true)
    assert.equal(session.preferredProvider, 'openai-codex')
    assert.equal(session.authStorage.get('openai-codex')?.type, 'oauth')
    await session.cleanup()

    assert.ok(requests.includes('POST /v1/pools/main/leases/acquire'))
    assert.ok(requests.includes('GET /v1/leases/lease-env-file/auth-snapshot'))
    assert.ok(requests.includes('POST /v1/leases/lease-env-file/release'))
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('parseUsageLimitSignal understands relative retry windows from provider errors', () => {
  const now = new Date('2026-03-11T20:00:00.000Z')
  const signal = parseUsageLimitSignal(
    'You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.',
    now,
  )

  assert.deepEqual(signal, {
    message: 'You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.',
    retryAt: new Date('2026-03-11T21:30:00.000Z'),
  })
})

test('parseAuthInvalidSignal recognizes deactivated workspaces and stale refresh tokens', () => {
  assert.deepEqual(
    parseAuthInvalidSignal('Error: {"detail":{"code":"deactivated_workspace"}}'),
    {
      message: 'Error: {"detail":{"code":"deactivated_workspace"}}',
    },
  )

  assert.deepEqual(
    parseAuthInvalidSignal(
      'Authentication failed for "openai-codex". refresh_token_reused. Run \'/login openai-codex\' to re-authenticate.',
    ),
    {
      message:
        'Authentication failed for "openai-codex". refresh_token_reused. Run \'/login openai-codex\' to re-authenticate.',
    },
  )

  assert.equal(parseAuthInvalidSignal('network timeout while calling provider'), null)
})

test('prepareCloudPoolSession completes usage-limited leases and rotates to a new account', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-rotate-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const lease1AccessToken = makeJwt({
    exp: 1_950_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' },
  })
  const lease2AccessToken = makeJwt({
    exp: 1_960_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-2' },
  })

  const requests: Array<{ method?: string; url?: string; body: string }> = []
  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body })

      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        if (acquireCount === 1) {
          res.end(JSON.stringify({ leaseId: 'lease-1', accountId: 'acct-1', sessionId: 'sess-1' }))
          return
        }
        res.end(JSON.stringify({ leaseId: 'lease-2', accountId: 'acct-2', sessionId: 'sess-2' }))
        return
      }

      if (req.url === '/v1/leases/lease-1/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: 'refresh-1',
            account_id: 'acct-1',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-2/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease2AccessToken,
            refresh_token: 'refresh-2',
            account_id: 'acct-2',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-1/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-2/release' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if ((req.url === '/v1/leases/lease-1/renew' || req.url === '/v1/leases/lease-2/renew') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-1')

    const rotated = await session.rotateOnUsageLimit(
      'You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.',
    )
    assert.equal(rotated, true)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-2')

    await session.cleanup()

    const completeRequest = requests.find(
      (request) => request.method === 'POST' && request.url === '/v1/leases/lease-1/complete',
    )
    assert.ok(completeRequest)
    const completePayload = JSON.parse(completeRequest.body)
    assert.equal(completePayload.outcome, 'usage_limited')
    assert.equal(
      completePayload.message,
      'You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.',
    )
    const retryAt = new Date(completePayload.usageLimitRetryAt).getTime()
    const deltaMinutes = Math.round((retryAt - Date.now()) / 60_000)
    assert.ok(deltaMinutes >= 89 && deltaMinutes <= 91)

    const secondAcquire = requests.find(
      (request) =>
        request.method === 'POST' &&
        request.url === '/v1/pools/main/leases/acquire' &&
        request.body.includes('"excludedSessionIds":["sess-1"]'),
    )
    assert.ok(secondAcquire)
    assert.ok(
      requests.some(
        (request) => request.method === 'POST' && request.url === '/v1/leases/lease-2/release',
      ),
    )
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession retries pooled acquire after a usage-limited lease completes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-usage-retry-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const lease1AccessToken = makeJwt({
    exp: 1_950_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-retry-1' },
  })
  const lease2AccessToken = makeJwt({
    exp: 1_960_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-retry-2' },
  })

  const requests: Array<{ method?: string; url?: string; body: string }> = []
  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body })

      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        if (acquireCount === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ leaseId: 'lease-retry-1', accountId: 'acct-retry-1', sessionId: 'sess-retry-1' }))
          return
        }
        if (acquireCount === 2) {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'no pooled account available yet' }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ leaseId: 'lease-retry-2', accountId: 'acct-retry-2', sessionId: 'sess-retry-2' }))
        return
      }

      if (req.url === '/v1/leases/lease-retry-1/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: 'refresh-retry-1',
            account_id: 'acct-retry-1',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-retry-2/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease2AccessToken,
            refresh_token: 'refresh-retry-2',
            account_id: 'acct-retry-2',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-retry-1/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-retry-2/release' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if ((req.url === '/v1/leases/lease-retry-1/renew' || req.url === '/v1/leases/lease-retry-2/renew') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    const rotated = await session.rotateOnUsageLimit(
      'You have hit your ChatGPT usage limit (team plan). Try again in ~5 min.',
    )

    assert.equal(rotated, true)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-retry-2')
    assert.equal(
      requests.filter((request) => request.method === 'POST' && request.url === '/v1/pools/main/leases/acquire').length,
      3,
    )

    await session.cleanup()
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession writes a recovery trace when pooled reacquire stays exhausted', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-usage-trace-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const lease1AccessToken = makeJwt({
    exp: 1_950_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-trace-1' },
  })

  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        if (acquireCount === 1) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ leaseId: 'lease-trace-1', accountId: 'acct-trace-1', sessionId: 'sess-trace-1' }))
          return
        }
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no pooled account available yet' }))
        return
      }

      if (req.url === '/v1/leases/lease-trace-1/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: 'refresh-trace-1',
            account_id: 'acct-trace-1',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-trace-1/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-trace-1/renew' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    const rotated = await session.rotateOnUsageLimit(
      'You have hit your ChatGPT usage limit (team plan). Try again in ~5 min.',
    )

    assert.equal(rotated, false)
    const tracePath = getCloudPoolRecoveryTracePath(process.cwd())
    const trace = JSON.parse(readFileSync(tracePath, 'utf8'))
    assert.equal(trace.reason, 'usage_limited')
    assert.equal(trace.previousLeaseId, 'lease-trace-1')
    assert.equal(trace.note, 'replacement_lease_required')
    assert.equal(trace.attempts, 6)
    assert.ok(Array.isArray(trace.errors))
    assert.ok(trace.errors.length >= 1)

    await session.cleanup()
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession completes auth-invalid leases and rotates to a new account', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-auth-invalid-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const lease1AccessToken = makeJwt({
    exp: 1_950_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-auth-1' },
  })
  const lease2AccessToken = makeJwt({
    exp: 1_960_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-auth-2' },
  })

  const requests: Array<{ method?: string; url?: string; body: string }> = []
  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body })

      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        if (acquireCount === 1) {
          res.end(JSON.stringify({ leaseId: 'lease-auth-1', accountId: 'acct-auth-1', sessionId: 'sess-auth-1' }))
          return
        }
        res.end(JSON.stringify({ leaseId: 'lease-auth-2', accountId: 'acct-auth-2', sessionId: 'sess-auth-2' }))
        return
      }

      if (req.url === '/v1/leases/lease-auth-1/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: 'refresh-auth-1',
            account_id: 'acct-auth-1',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-auth-2/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease2AccessToken,
            refresh_token: 'refresh-auth-2',
            account_id: 'acct-auth-2',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-auth-1/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-auth-2/release' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (
        (req.url === '/v1/leases/lease-auth-1/renew' || req.url === '/v1/leases/lease-auth-2/renew') &&
        req.method === 'POST'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-auth-1')

    const rotated = await session.rotateOnAuthInvalid(
      'Error: {"detail":{"code":"deactivated_workspace"}}',
    )
    assert.equal(rotated, true)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-auth-2')

    await session.cleanup()

    const completeRequest = requests.find(
      (request) => request.method === 'POST' && request.url === '/v1/leases/lease-auth-1/complete',
    )
    assert.ok(completeRequest)
    const completePayload = JSON.parse(completeRequest.body)
    assert.equal(completePayload.outcome, 'auth_invalid')
    assert.equal(
      completePayload.message,
      'Error: {"detail":{"code":"deactivated_workspace"}}',
    )

    const secondAcquire = requests.find(
      (request) =>
        request.method === 'POST' &&
        request.url === '/v1/pools/main/leases/acquire' &&
        request.body.includes('"excludedSessionIds":["sess-auth-1"]'),
    )
    assert.ok(secondAcquire)
    assert.ok(
      requests.some(
        (request) => request.method === 'POST' && request.url === '/v1/leases/lease-auth-2/release',
      ),
    )
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession skips pooled accounts whose Codex workspace is already deactivated', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-health-check-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const lease1AccessToken = makeJwt({
    exp: 1_970_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-health-1' },
  })
  const lease2AccessToken = makeJwt({
    exp: 1_980_000_000,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-health-2' },
  })

  const requests: Array<{ method?: string; url?: string; body: string; accountId?: string | null }> = []
  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        body,
        accountId: req.headers['chatgpt-account-id'] ? String(req.headers['chatgpt-account-id']) : null,
      })

      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        if (acquireCount === 1) {
          res.end(JSON.stringify({ leaseId: 'lease-health-1', accountId: 'acct-health-1', sessionId: 'sess-health-1' }))
          return
        }
        res.end(JSON.stringify({ leaseId: 'lease-health-2', accountId: 'acct-health-2', sessionId: 'sess-health-2' }))
        return
      }

      if (req.url === '/v1/leases/lease-health-1/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: 'refresh-health-1',
            account_id: 'acct-health-1',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-health-2/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: lease2AccessToken,
            refresh_token: 'refresh-health-2',
            account_id: 'acct-health-2',
          },
        }))
        return
      }

      if (req.url === '/backend-api/codex/responses' && req.method === 'POST') {
        if (req.headers['chatgpt-account-id'] === 'acct-health-1') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ detail: { code: 'deactivated_workspace' } }))
          return
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: {"type":"response.completed","response":{"status":"completed"}}\n\n')
        return
      }

      if (req.url === '/v1/leases/lease-health-1/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-health-2/release' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (
        (req.url === '/v1/leases/lease-health-1/renew' || req.url === '/v1/leases/lease-health-2/renew') &&
        req.method === 'POST'
      ) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  const baseUrl = `http://127.0.0.1:${address.port}`
  writeFileSync(envPath, `POOL_URL=${baseUrl}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  const prevCodexBaseUrl = process.env.GSD_CLOUD_POOL_CODEX_BASE_URL
  const prevLeaseValidation = process.env.GSD_CLOUD_POOL_VALIDATE_LEASES
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath
  process.env.GSD_CLOUD_POOL_CODEX_BASE_URL = `${baseUrl}/backend-api`
  process.env.GSD_CLOUD_POOL_VALIDATE_LEASES = '1'

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-health-2')
    await session.cleanup()

    const invalidatedLease = requests.find(
      (request) => request.method === 'POST' && request.url === '/v1/leases/lease-health-1/complete',
    )
    assert.ok(invalidatedLease)
    const invalidatedPayload = JSON.parse(invalidatedLease.body)
    assert.equal(invalidatedPayload.outcome, 'auth_invalid')
    assert.equal(invalidatedPayload.message, '{"detail":{"code":"deactivated_workspace"}}')

    const secondAcquire = requests.find(
      (request) =>
        request.method === 'POST' &&
        request.url === '/v1/pools/main/leases/acquire' &&
        request.body.includes('"excludedSessionIds":["sess-health-1"]'),
    )
    assert.ok(secondAcquire)

    const validationAccounts = requests
      .filter((request) => request.method === 'POST' && request.url === '/backend-api/codex/responses')
      .map((request) => request.accountId)
    assert.deepEqual(validationAccounts, ['acct-health-1', 'acct-health-2'])
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    if (prevCodexBaseUrl) process.env.GSD_CLOUD_POOL_CODEX_BASE_URL = prevCodexBaseUrl
    else delete process.env.GSD_CLOUD_POOL_CODEX_BASE_URL
    if (prevLeaseValidation) process.env.GSD_CLOUD_POOL_VALIDATE_LEASES = prevLeaseValidation
    else delete process.env.GSD_CLOUD_POOL_VALIDATE_LEASES
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('prepareCloudPoolSession skips leases whose access token is already expired', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-cloud-pool-expired-lease-'))
  const authPath = join(tmp, 'auth.json')
  const envPath = join(tmp, 'cloud-pool.env')
  writeFileSync(authPath, JSON.stringify({}, null, 2))

  const expiredAccessToken = makeJwt({
    exp: Math.floor(Date.now() / 1000) - 60,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-expired' },
  })
  const validAccessToken = makeJwt({
    exp: Math.floor(Date.now() / 1000) + 20 * 60,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-valid' },
  })

  const requests: Array<{ method?: string; url?: string; body: string }> = []
  let acquireCount = 0

  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body })

      if (req.url === '/v1/pools/main/leases/acquire' && req.method === 'POST') {
        acquireCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        if (acquireCount === 1) {
          res.end(JSON.stringify({ leaseId: 'lease-expired', accountId: 'acct-expired', sessionId: 'sess-expired' }))
          return
        }
        res.end(JSON.stringify({ leaseId: 'lease-valid', accountId: 'acct-valid', sessionId: 'sess-valid' }))
        return
      }

      if (req.url === '/v1/leases/lease-expired/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: expiredAccessToken,
            refresh_token: 'refresh-expired',
            account_id: 'acct-expired',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-valid/auth-snapshot' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tokens: {
            access_token: validAccessToken,
            refresh_token: 'refresh-valid',
            account_id: 'acct-valid',
          },
        }))
        return
      }

      if (req.url === '/v1/leases/lease-expired/complete' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.url === '/v1/leases/lease-valid/release' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if ((req.url === '/v1/leases/lease-valid/renew' || req.url === '/v1/leases/lease-expired/renew') && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      res.writeHead(404)
      res.end('not found')
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind test server')
  }

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`)

  const prevEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE
  const prevUrl = process.env.GSD_CLOUD_POOL_URL
  const prevToken = process.env.GSD_CLOUD_POOL_TOKEN
  const prevSlug = process.env.GSD_CLOUD_POOL_SLUG
  delete process.env.GSD_CLOUD_POOL_URL
  delete process.env.GSD_CLOUD_POOL_TOKEN
  delete process.env.GSD_CLOUD_POOL_SLUG
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath

  try {
    const session = await prepareCloudPoolSession(process.cwd(), authPath)
    assert.equal(session.authStorage.get('openai-codex')?.accountId, 'acct-valid')
    await session.cleanup()

    const expiredComplete = requests.find(
      (request) => request.method === 'POST' && request.url === '/v1/leases/lease-expired/complete',
    )
    assert.ok(expiredComplete)
    const completePayload = JSON.parse(expiredComplete.body)
    assert.equal(completePayload.outcome, 'auth_invalid')
    assert.match(completePayload.message, /expired or near expiry/)

    const secondAcquire = requests.find(
      (request) =>
        request.method === 'POST' &&
        request.url === '/v1/pools/main/leases/acquire' &&
        request.body.includes('"excludedSessionIds":["sess-expired"]'),
    )
    assert.ok(secondAcquire)
  } finally {
    if (prevEnvFile) process.env.GSD_CLOUD_POOL_ENV_FILE = prevEnvFile
    else delete process.env.GSD_CLOUD_POOL_ENV_FILE
    if (prevUrl) process.env.GSD_CLOUD_POOL_URL = prevUrl
    else delete process.env.GSD_CLOUD_POOL_URL
    if (prevToken) process.env.GSD_CLOUD_POOL_TOKEN = prevToken
    else delete process.env.GSD_CLOUD_POOL_TOKEN
    if (prevSlug) process.env.GSD_CLOUD_POOL_SLUG = prevSlug
    else delete process.env.GSD_CLOUD_POOL_SLUG
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    rmSync(tmp, { recursive: true, force: true })
  }
})
