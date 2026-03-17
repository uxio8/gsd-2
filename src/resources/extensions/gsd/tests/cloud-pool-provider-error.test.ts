import test from "node:test";
import assert from "node:assert/strict";
import {
  getManagedCloudPoolSession,
  maybeRotateManagedCloudPoolProviderError,
} from "../cloud-pool-provider-error.ts";

test("reads the managed cloud pool session from globalThis", () => {
  const fakeGlobal = {
    __GSD_ACTIVE_CLOUD_POOL_SESSION: {
      poolActive: true,
      rotateOnUsageLimit: async () => false,
      rotateOnAuthInvalid: async () => false,
    },
  } as typeof globalThis;

  assert.equal(getManagedCloudPoolSession(fakeGlobal)?.poolActive, true);
});

test("prefers usage-limit rotation before auth-invalid rotation", async () => {
  const calls: string[] = [];
  const fakeGlobal = {
    __GSD_ACTIVE_CLOUD_POOL_SESSION: {
      poolActive: true,
      rotateOnUsageLimit: async (message: string) => {
        calls.push(`usage:${message}`);
        return true;
      },
      rotateOnAuthInvalid: async (message: string) => {
        calls.push(`auth:${message}`);
        return true;
      },
    },
  } as typeof globalThis;

  const outcome = await maybeRotateManagedCloudPoolProviderError(
    "You have hit your ChatGPT usage limit. Try again in 1 hour.",
    fakeGlobal,
  );

  assert.equal(outcome, "usage_limited");
  assert.deepEqual(calls, [
    "usage:You have hit your ChatGPT usage limit. Try again in 1 hour.",
  ]);
});

test("rotates auth-invalid pooled sessions when usage-limit rotation does not match", async () => {
  const calls: string[] = [];
  const fakeGlobal = {
    __GSD_ACTIVE_CLOUD_POOL_SESSION: {
      poolActive: true,
      rotateOnUsageLimit: async (message: string) => {
        calls.push(`usage:${message}`);
        return false;
      },
      rotateOnAuthInvalid: async (message: string) => {
        calls.push(`auth:${message}`);
        return true;
      },
    },
  } as typeof globalThis;

  const outcome = await maybeRotateManagedCloudPoolProviderError(
    '{"detail":{"code":"deactivated_workspace"}}',
    fakeGlobal,
  );

  assert.equal(outcome, "auth_invalid");
  assert.deepEqual(calls, [
    'usage:{"detail":{"code":"deactivated_workspace"}}',
    'auth:{"detail":{"code":"deactivated_workspace"}}',
  ]);
});
