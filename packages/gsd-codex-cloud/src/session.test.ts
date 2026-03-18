import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getRecoveryTracePath, prepareCloudPoolSession } from "./session.ts";

process.env.GSD_CLOUD_POOL_VALIDATE_LEASES = "0";

function makeJwt(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

test("prepareCloudPoolSession loads pool credentials from env file fallback and releases on cleanup", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "gsd-cloud-session-envfile-"));
  const baseAuthPath = join(tempDir, "auth.json");
  const runtimeDir = join(tempDir, "runtime");
  const envPath = join(tempDir, "cloud-pool.env");
  writeFileSync(baseAuthPath, JSON.stringify({ brave: { type: "api_key", key: "brave-key" } }, null, 2));

  const accessToken = makeJwt({
    exp: 1_950_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-env-file" },
  });
  const requests: string[] = [];

  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/pools/main/leases/acquire" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ leaseId: "lease-env-file", accountId: "acct-env-file", sessionId: "sess-env-file" }));
      return;
    }

    if (req.url === "/v1/leases/lease-env-file/auth-snapshot" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        tokens: {
          access_token: accessToken,
          refresh_token: "refresh-env-file",
          account_id: "acct-env-file",
        },
      }));
      return;
    }

    if (req.url === "/v1/leases/lease-env-file/release" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/v1/leases/lease-env-file/renew" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind test server");

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`);

  const previousEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE;
  delete process.env.GSD_CLOUD_POOL_URL;
  delete process.env.GSD_CLOUD_POOL_TOKEN;
  delete process.env.GSD_CLOUD_POOL_SLUG;
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath;

  try {
    const session = await prepareCloudPoolSession(process.cwd(), baseAuthPath, runtimeDir);
    assert.equal(session.poolActive, true);
    assert.equal(session.preferredProvider, "openai-codex");
    assert.equal(session.authStorage.get("openai-codex")?.type, "oauth");
    assert.deepEqual(JSON.parse(readFileSync(baseAuthPath, "utf8")), {
      brave: { type: "api_key", key: "brave-key" },
    });

    await session.cleanup();

    assert.ok(requests.includes("POST /v1/pools/main/leases/acquire"));
    assert.ok(requests.includes("GET /v1/leases/lease-env-file/auth-snapshot"));
    assert.ok(requests.includes("POST /v1/leases/lease-env-file/release"));
  } finally {
    if (previousEnvFile === undefined) delete process.env.GSD_CLOUD_POOL_ENV_FILE;
    else process.env.GSD_CLOUD_POOL_ENV_FILE = previousEnvFile;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("prepareCloudPoolSession completes usage-limited leases and rotates to a new account", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "gsd-cloud-session-rotate-"));
  const baseAuthPath = join(tempDir, "auth.json");
  const runtimeDir = join(tempDir, "runtime");
  const envPath = join(tempDir, "cloud-pool.env");
  writeFileSync(baseAuthPath, JSON.stringify({}, null, 2));

  const lease1AccessToken = makeJwt({
    exp: 1_950_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
  });
  const lease2AccessToken = makeJwt({
    exp: 1_960_000_000,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-2" },
  });

  const requests: Array<{ method?: string; url?: string; body: string }> = [];
  let acquireCount = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });

      if (req.url === "/v1/pools/main/leases/acquire" && req.method === "POST") {
        acquireCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (acquireCount === 1) {
          res.end(JSON.stringify({ leaseId: "lease-1", accountId: "acct-1", sessionId: "sess-1" }));
          return;
        }
        res.end(JSON.stringify({ leaseId: "lease-2", accountId: "acct-2", sessionId: "sess-2" }));
        return;
      }

      if (req.url === "/v1/leases/lease-1/auth-snapshot" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          tokens: {
            access_token: lease1AccessToken,
            refresh_token: "refresh-1",
            account_id: "acct-1",
          },
        }));
        return;
      }

      if (req.url === "/v1/leases/lease-2/auth-snapshot" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          tokens: {
            access_token: lease2AccessToken,
            refresh_token: "refresh-2",
            account_id: "acct-2",
          },
        }));
        return;
      }

      if (req.url === "/v1/leases/lease-1/complete" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.url === "/v1/leases/lease-2/release" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if ((req.url === "/v1/leases/lease-1/renew" || req.url === "/v1/leases/lease-2/renew") && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind test server");

  writeFileSync(envPath, `POOL_URL=http://127.0.0.1:${address.port}\nPOOL_SLUG=main\nPOOL_TOKEN=pool-token\n`);

  const previousEnvFile = process.env.GSD_CLOUD_POOL_ENV_FILE;
  delete process.env.GSD_CLOUD_POOL_URL;
  delete process.env.GSD_CLOUD_POOL_TOKEN;
  delete process.env.GSD_CLOUD_POOL_SLUG;
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath;

  try {
    const session = await prepareCloudPoolSession(process.cwd(), baseAuthPath, runtimeDir);
    assert.equal(session.authStorage.get("openai-codex")?.accountId, "acct-1");

    const rotated = await session.rotateOnUsageLimit(
      "You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.",
    );
    assert.equal(rotated, true);
    assert.equal(session.authStorage.get("openai-codex")?.accountId, "acct-2");

    await session.cleanup();

    const completeRequest = requests.find(
      (request) => request.method === "POST" && request.url === "/v1/leases/lease-1/complete",
    );
    assert.ok(completeRequest);
    const completePayload = JSON.parse(completeRequest.body);
    assert.equal(completePayload.outcome, "usage_limited");
    assert.ok(
      requests.some(
        (request) =>
          request.method === "POST"
          && request.url === "/v1/pools/main/leases/acquire"
          && request.body.includes('"excludedSessionIds":["sess-1"]'),
      ),
    );
  } finally {
    if (previousEnvFile === undefined) delete process.env.GSD_CLOUD_POOL_ENV_FILE;
    else process.env.GSD_CLOUD_POOL_ENV_FILE = previousEnvFile;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("getRecoveryTracePath points to the project-local trace file", () => {
  assert.equal(getRecoveryTracePath("/repo"), "/repo/.gsd/cloud-pool-recovery.json");
});
