import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const baseDir = mkdtempSync(join(tmpdir(), "searxng-pi-"));

const envKeys = ["SEARXNG_URL"];
const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(baseDir, { recursive: true, force: true });
});

async function loadSearxng(cwd: string, agentDir: string): Promise<DefaultResourceLoader> {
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
  try {
    const loader = await loadSearxng(cwd, agentDir);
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
 * GIVEN the searxng package directory, AND ambient extensions disabled,
 *
 * WHEN DefaultResourceLoader reloads the package,
 *
 * THEN loading reports no errors and registers web_search.
 */
test("pi loads searxng without errors", async () => {
  await withLoader(async ({ loader }) => {
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    const tools = result.extensions[0]?.tools;
    assert.ok(tools);
    assert.deepEqual([...tools.keys()], ["web_search"]);
  });
});

/**
 * GIVEN the loaded searxng extension, AND a local fixture SearXNG server,
 *
 * WHEN the loaded web_search definition executes,
 *
 * THEN it returns the fixture result without any model or network call.
 */
test("pi executes loaded web_search against a fixture server", async () => {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path !== "/search") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        results: [
          {
            title: "PI_FIXTURE_MARKER",
            url: "https://example.test/result",
            content: "fixture snippet",
            engines: ["fixture"],
          },
        ],
        unresponsive_engines: [["broken", "failed"]],
      }),
    );
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
    process.env.SEARXNG_URL = `http://127.0.0.1:${address.port}`;
    await withLoader(async ({ cwd, loader }) => {
      const extension = loader.getExtensions().extensions[0];
      assert.ok(extension);
      const registration = extension.tools.get("web_search");
      assert.ok(registration);
      const definition = registration.definition;
      const context = { cwd } as unknown as Parameters<typeof definition.execute>[4];
      const result = await definition.execute(
        "pi-test-call",
        { query: "fixture", page: 1 },
        undefined,
        undefined,
        context,
      );
      const block = result.content.find((item) => item.type === "text");
      assert.ok(block);
      assert.equal(
        block.text,
        "1. PI_FIXTURE_MARKER\n   https://example.test/result\n   fixture snippet\n   (via fixture)\n\nUnresponsive engines: broken (failed)",
      );
      assert.deepEqual(result.details, {
        query: "fixture",
        page: 1,
        returned: 1,
        possiblyMore: false,
        url: `http://127.0.0.1:${address.port}/search?q=fixture&format=json&pageno=1&categories=general`,
      });
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});
