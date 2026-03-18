import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readCloudPoolConfig } from "./pool-config.ts";

test("readCloudPoolConfig loads POOL_* values from the configured env file", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "gsd-cloud-config-"));
  const envPath = join(tempDir, "pool.env");
  const previous = {
    envFile: process.env.GSD_CLOUD_POOL_ENV_FILE,
    url: process.env.GSD_CLOUD_POOL_URL,
    token: process.env.GSD_CLOUD_POOL_TOKEN,
    slug: process.env.GSD_CLOUD_POOL_SLUG,
  };

  writeFileSync(
    envPath,
    [
      "POOL_URL=https://pool.example.com",
      "POOL_TOKEN=pool-token",
      "POOL_SLUG=friend-pool",
      "POOL_CONSUMER_ID=consumer-1",
    ].join("\n"),
    "utf8",
  );

  delete process.env.GSD_CLOUD_POOL_URL;
  delete process.env.GSD_CLOUD_POOL_TOKEN;
  delete process.env.GSD_CLOUD_POOL_SLUG;
  process.env.GSD_CLOUD_POOL_ENV_FILE = envPath;

  try {
    const config = readCloudPoolConfig(process.cwd());
    assert.ok(config);
    assert.equal(config.apiUrl, "https://pool.example.com");
    assert.equal(config.apiKey, "pool-token");
    assert.equal(config.poolId, "friend-pool");
    assert.equal(config.consumerId, "consumer-1");
  } finally {
    if (previous.envFile === undefined) delete process.env.GSD_CLOUD_POOL_ENV_FILE;
    else process.env.GSD_CLOUD_POOL_ENV_FILE = previous.envFile;
    if (previous.url === undefined) delete process.env.GSD_CLOUD_POOL_URL;
    else process.env.GSD_CLOUD_POOL_URL = previous.url;
    if (previous.token === undefined) delete process.env.GSD_CLOUD_POOL_TOKEN;
    else process.env.GSD_CLOUD_POOL_TOKEN = previous.token;
    if (previous.slug === undefined) delete process.env.GSD_CLOUD_POOL_SLUG;
    else process.env.GSD_CLOUD_POOL_SLUG = previous.slug;
    rmSync(tempDir, { recursive: true, force: true });
  }
});
