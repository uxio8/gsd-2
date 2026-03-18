import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRuntimeAuthData,
  mergePersistentAuthData,
} from "./auth-runtime.ts";

const leasedCodexCredential = {
  type: "oauth" as const,
  access: "access-token",
  refresh: "refresh-token",
  expires: 1_800_000_000_000,
  accountId: "acct-1",
};

test("buildRuntimeAuthData overlays openai-codex while preserving other providers", () => {
  const runtime = buildRuntimeAuthData(
    {
      brave: { type: "api_key", key: "brave-key" },
      "openai-codex": { type: "oauth", access: "old", refresh: "old", expires: 1, accountId: "old" },
      context7: { type: "api_key", key: "ctx-key" },
    },
    leasedCodexCredential,
  );

  assert.deepEqual(runtime["openai-codex"], leasedCodexCredential);
  assert.deepEqual(runtime.brave, { type: "api_key", key: "brave-key" });
  assert.deepEqual(runtime.context7, { type: "api_key", key: "ctx-key" });
});

test("mergePersistentAuthData copies non-pooled changes back without persisting openai-codex", () => {
  const nextBase = mergePersistentAuthData(
    {
      brave: { type: "api_key", key: "brave-key" },
      tavily: { type: "api_key", key: "tavily-key" },
      "openai-codex": { type: "oauth", access: "local", refresh: "local", expires: 2, accountId: "local" },
    },
    {
      brave: { type: "api_key", key: "brave-key-updated" },
      context7: { type: "api_key", key: "ctx-key" },
      "openai-codex": leasedCodexCredential,
    },
  );

  assert.deepEqual(nextBase, {
    brave: { type: "api_key", key: "brave-key-updated" },
    context7: { type: "api_key", key: "ctx-key" },
    tavily: { type: "api_key", key: "tavily-key" },
    "openai-codex": { type: "oauth", access: "local", refresh: "local", expires: 2, accountId: "local" },
  });
});
