import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const fixtureBin = fileURLToPath(new URL("../fixtures/fake-agent-browser.mjs", import.meta.url));
const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const baseDir = mkdtempSync(join(tmpdir(), "webfetch-pi-"));

const envKeys = ["PI_WEBFETCH_BIN", "PI_WEBFETCH_BROWSER", "PI_WEBFETCH_PROFILE"];
const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(baseDir, { recursive: true, force: true });
});

async function loadWebfetch(cwd: string, agentDir: string): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [packageRoot],
  });
  await loader.reload();
  return loader;
}

async function withLoader<T>(
  fn: (context: { cwd: string; agentDir: string; loader: DefaultResourceLoader }) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(baseDir, "case-"));
  const cwd = join(dir, "cwd");
  const agentDir = join(dir, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  process.env.PI_WEBFETCH_BIN = fixtureBin;
  process.env.PI_WEBFETCH_BROWSER = fixtureBin;
  process.env.PI_WEBFETCH_PROFILE = join(dir, "profile");
  try {
    const loader = await loadWebfetch(cwd, agentDir);
    return await fn({ cwd, agentDir, loader });
  } finally {
    for (const key of envKeys) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * GIVEN the webfetch package directory, AND ambient extensions disabled,
 *
 * WHEN DefaultResourceLoader reloads the package,
 *
 * THEN loading reports no errors and both tools are registered.
 */
test("pi loads webfetch without errors", async () => {
  await withLoader(async ({ loader }) => {
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    const tools = result.extensions[0]?.tools;
    assert.ok(tools);
    assert.deepEqual([...tools.keys()].sort(), ["web_fetch", "web_interact"]);
    assert.equal(tools.get("web_fetch")?.definition.executionMode, "sequential");
    assert.equal(tools.get("web_interact")?.definition.executionMode, "sequential");
  });
});

/**
 * GIVEN the loaded webfetch extension, AND the fixture CLI,
 *
 * WHEN the loaded web_fetch definition executes over HTTP,
 *
 * THEN it returns the fixture page without any model or network call.
 */
test("pi executes loaded web_fetch with fixture CLI", async () => {
  await withLoader(async ({ cwd, loader }) => {
    const extension = loader.getExtensions().extensions[0];
    assert.ok(extension);
    const registration = extension.tools.get("web_fetch");
    assert.ok(registration);
    const definition = registration.definition;
    const context = { cwd } as unknown as Parameters<typeof definition.execute>[4];
    const result = await definition.execute(
      "pi-test-call",
      { url: "http://example.test/page", mode: "http" },
      undefined,
      undefined,
      context,
    );

    const block = result.content.find((item) => item.type === "text");
    assert.ok(block);
    assert.equal(block.text, "HTTP_PAGE_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/page",
      status: 200,
      rendered: false,
      chars: 16,
      truncated: false,
    });
  });
});

/**
 * GIVEN the loaded webfetch extension, AND the fixture CLI,
 *
 * WHEN the loaded web_interact definition executes a snapshot,
 *
 * THEN it returns the fixture snapshot without any model or network call.
 */
test("pi executes loaded web_interact with fixture CLI", async () => {
  await withLoader(async ({ cwd, loader }) => {
    const extension = loader.getExtensions().extensions[0];
    assert.ok(extension);
    const registration = extension.tools.get("web_interact");
    assert.ok(registration);
    const definition = registration.definition;
    const context = { cwd } as unknown as Parameters<typeof definition.execute>[4];
    const result = await definition.execute(
      "pi-test-call",
      { action: "snapshot", urls: true },
      undefined,
      undefined,
      context,
    );

    const block = result.content.find((item) => item.type === "text");
    assert.ok(block);
    assert.equal(block.text, "SNAPSHOT_MARKER URLS");
    assert.deepEqual(result.details, {
      action: "snapshot",
      rendered: true,
      chars: 20,
      truncated: false,
    });
  });
});
