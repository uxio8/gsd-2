import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createRotationRequest,
  getRecoveryTracePath,
  readRotationResponse,
  writeRotationResponse,
} from "./runtime-contract.ts";

test("createRotationRequest writes a serializable request file and returns its id", () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "gsd-cloud-runtime-contract-"));
  try {
    const request = createRotationRequest(runtimeDir, "usage_limited", "hit limit");
    const persisted = JSON.parse(
      readFileSync(join(runtimeDir, "requests", `${request.id}.json`), "utf8"),
    );

    assert.equal(persisted.id, request.id);
    assert.equal(persisted.type, "usage_limited");
    assert.equal(persisted.message, "hit limit");
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test("readRotationResponse reads the response file for a completed request", async () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "gsd-cloud-runtime-response-"));
  try {
    writeFileSync(join(runtimeDir, ".keep"), "", "utf8");
    writeRotationResponse(runtimeDir, {
      id: "req-1",
      rotated: true,
      outcome: "usage_limited",
      tracePath: getRecoveryTracePath("/repo"),
    });

    const response = await readRotationResponse(runtimeDir, "req-1");
    assert.deepEqual(response, {
      id: "req-1",
      rotated: true,
      outcome: "usage_limited",
      tracePath: "/repo/.gsd/cloud-pool-recovery.json",
    });
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});
