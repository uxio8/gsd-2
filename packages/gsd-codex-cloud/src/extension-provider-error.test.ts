import test from "node:test";
import assert from "node:assert/strict";
import { maybeRotateManagedCloudPoolProviderError } from "./extension-provider-error.ts";

test("prefers usage-limit rotation before auth-invalid rotation", async () => {
  const calls: string[] = [];
  const outcome = await maybeRotateManagedCloudPoolProviderError(
    "You have hit your ChatGPT usage limit. Try again in 1 hour.",
    {
      isPoolActive: () => true,
      requestRotation: async (type, message) => {
        calls.push(`${type}:${message}`);
        return { id: "req-1", rotated: true, outcome: type };
      },
    },
  );

  assert.equal(outcome, "usage_limited");
  assert.deepEqual(calls, [
    "usage_limited:You have hit your ChatGPT usage limit. Try again in 1 hour.",
  ]);
});

test("falls back to auth-invalid rotation when usage-limit does not match", async () => {
  const calls: string[] = [];
  const outcome = await maybeRotateManagedCloudPoolProviderError(
    '{"detail":{"code":"deactivated_workspace"}}',
    {
      isPoolActive: () => true,
      requestRotation: async (type, message) => {
        calls.push(`${type}:${message}`);
        return { id: "req-2", rotated: type === "auth_invalid", outcome: type };
      },
    },
  );

  assert.equal(outcome, "auth_invalid");
  assert.deepEqual(calls, [
    'usage_limited:{"detail":{"code":"deactivated_workspace"}}',
    'auth_invalid:{"detail":{"code":"deactivated_workspace"}}',
  ]);
});

test("returns null when the pool is not active", async () => {
  const outcome = await maybeRotateManagedCloudPoolProviderError("anything", {
    isPoolActive: () => false,
    requestRotation: async () => {
      throw new Error("should not be called");
    },
  });

  assert.equal(outcome, null);
});
