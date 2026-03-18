import test from "node:test";
import assert from "node:assert/strict";
import { parseAuthInvalidSignal, parseUsageLimitSignal } from "./provider-signals.ts";

test("parseUsageLimitSignal understands relative retry windows", () => {
  const now = new Date("2026-03-11T20:00:00.000Z");
  const signal = parseUsageLimitSignal(
    "You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.",
    now,
  );

  assert.deepEqual(signal, {
    message: "You have hit your ChatGPT usage limit (team plan). Try again in ~90 min.",
    retryAt: new Date("2026-03-11T21:30:00.000Z"),
  });
});

test("parseAuthInvalidSignal recognizes deactivated workspaces and stale refresh tokens", () => {
  assert.deepEqual(
    parseAuthInvalidSignal('Error: {"detail":{"code":"deactivated_workspace"}}'),
    { message: 'Error: {"detail":{"code":"deactivated_workspace"}}' },
  );

  assert.deepEqual(
    parseAuthInvalidSignal("Authentication failed: refresh_token_reused"),
    { message: "Authentication failed: refresh_token_reused" },
  );

  assert.equal(parseAuthInvalidSignal("network timeout while calling provider"), null);
});
