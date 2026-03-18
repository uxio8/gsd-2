import test from "node:test";
import assert from "node:assert/strict";
import { buildLauncherEnv, buildUpstreamArgs } from "./launcher.ts";

test("buildUpstreamArgs prepends the external extension without losing user args", () => {
  const args = buildUpstreamArgs(["headless", "--json", "next"], "/tmp/cloud-extension.ts");
  assert.deepEqual(args, ["--extension", "/tmp/cloud-extension.ts", "headless", "--json", "next"]);
});

test("buildLauncherEnv injects auth path, runtime dir, pool active flag, and reentrant GSD_BIN_PATH", () => {
  const env = buildLauncherEnv({
    baseEnv: { HOME: "/Users/tester" },
    authPath: "/tmp/runtime-auth.json",
    runtimeDir: "/tmp/gsd-cloud-runtime",
    gsdCloudBinPath: "/usr/local/bin/gsd-cloud",
    poolActive: true,
  });

  assert.equal(env.GSD_AUTH_FILE_PATH, "/tmp/runtime-auth.json");
  assert.equal(env.GSD_CLOUD_POOL_STATE_DIR, "/tmp/gsd-cloud-runtime");
  assert.equal(env.GSD_CLOUD_POOL_ACTIVE, "1");
  assert.equal(env.GSD_BIN_PATH, "/usr/local/bin/gsd-cloud");
  assert.equal(env.HOME, "/Users/tester");
});
