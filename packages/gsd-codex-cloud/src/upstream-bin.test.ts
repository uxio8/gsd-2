import test from "node:test";
import assert from "node:assert/strict";
import { resolveUpstreamBin } from "./upstream-bin.ts";

test("resolveUpstreamBin prefers GSD_CLOUD_UPSTREAM_BIN", async () => {
  const result = await resolveUpstreamBin({
    env: {
      ...process.env,
      GSD_CLOUD_UPSTREAM_BIN: "/tmp/upstream-gsd",
    },
    which: async () => {
      throw new Error("should not resolve from PATH when env override is present");
    },
  });

  assert.equal(result, "/tmp/upstream-gsd");
});

test("resolveUpstreamBin falls back to resolving gsd from PATH", async () => {
  const result = await resolveUpstreamBin({
    env: process.env,
    which: async (command: string) => {
      assert.equal(command, "gsd");
      return "/usr/local/bin/gsd";
    },
  });

  assert.equal(result, "/usr/local/bin/gsd");
});
