import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = join(fileURLToPath(import.meta.url), "..", "..", "..");

async function importFresh(relativePath: string): Promise<any> {
  const absolutePath = join(projectRoot, relativePath);
  const url = `${pathToFileURL(absolutePath).href}?t=${Date.now()}-${Math.random()}`;
  return import(url);
}

test("app-paths honors GSD_AUTH_FILE_PATH override", async () => {
  const previous = process.env.GSD_AUTH_FILE_PATH;
  const overridePath = join(tmpdir(), `gsd-auth-override-${Date.now()}.json`);
  process.env.GSD_AUTH_FILE_PATH = overridePath;

  try {
    const { authFilePath } = await importFresh("src/app-paths.ts");
    assert.equal(authFilePath, overridePath);
  } finally {
    if (previous === undefined) delete process.env.GSD_AUTH_FILE_PATH;
    else process.env.GSD_AUTH_FILE_PATH = previous;
  }
});

test("search-the-web provider defaults to GSD_AUTH_FILE_PATH when set", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "gsd-auth-provider-"));
  const authPath = join(tempDir, "auth.json");
  const previous = process.env.GSD_AUTH_FILE_PATH;

  writeFileSync(
    authPath,
    JSON.stringify({
      search_provider: { type: "api_key", key: "brave" },
    }, null, 2),
    "utf8",
  );
  process.env.GSD_AUTH_FILE_PATH = authPath;

  try {
    const { getSearchProviderPreference } = await importFresh("src/resources/extensions/search-the-web/provider.ts");
    assert.equal(getSearchProviderPreference(), "brave");
  } finally {
    if (previous === undefined) delete process.env.GSD_AUTH_FILE_PATH;
    else process.env.GSD_AUTH_FILE_PATH = previous;
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("key-manager auth path honors GSD_AUTH_FILE_PATH", async () => {
  const previous = process.env.GSD_AUTH_FILE_PATH;
  const overridePath = join(tmpdir(), `gsd-key-manager-auth-${Date.now()}.json`);
  process.env.GSD_AUTH_FILE_PATH = overridePath;

  try {
    const { getAuthPath } = await importFresh("src/resources/extensions/gsd/key-manager.ts");
    assert.equal(getAuthPath(), overridePath);
  } finally {
    if (previous === undefined) delete process.env.GSD_AUTH_FILE_PATH;
    else process.env.GSD_AUTH_FILE_PATH = previous;
  }
});

test("auth consumers include the GSD_AUTH_FILE_PATH override contract", () => {
  const files = [
    "src/resources/extensions/gsd/commands-config.ts",
    "src/resources/extensions/remote-questions/remote-command.ts",
  ];

  for (const relativePath of files) {
    const source = readFileSync(join(projectRoot, relativePath), "utf8");
    assert.ok(
      source.includes("GSD_AUTH_FILE_PATH"),
      `${relativePath} should read GSD_AUTH_FILE_PATH before falling back to ~/.gsd/agent/auth.json`,
    );
  }
});
