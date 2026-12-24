import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AppliedModelConfig } from "../../../local-llm-compat/src/apply.ts";

const steelUiRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const compatRoot = resolve(steelUiRoot, "../local-llm-compat");

/**
 * GIVEN a temp agent directory whose models.json points at a local Crucible fixture server,
 *
 * WHEN DefaultResourceLoader reloads steel-ui and local-llm-compat together,
 *
 * THEN loading reports no errors, AND compat still registers its provider with the fixture's live context window.
 */
test("pi loads steel-ui alongside local-llm-compat without disturbing its registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "steel-ui-compat-pi-"));
  const requests: { path: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push({ path, authorization: request.headers.authorization });
    if (path === "/props") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({}));
      return;
    }
    if (path !== "/v1/models") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        data: [
          {
            id: "model-a",
            owned_by: "crucible",
            context_length: 65536,
            max_model_len: 65536,
            capabilities: { vision: true, active_modifiers: [] },
          },
        ],
      }),
    );
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const cwd = join(dir, "cwd");
    const agentDir = join(dir, "agent");
    mkdirSync(cwd);
    mkdirSync(agentDir);
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            api: "openai-completions",
            apiKey: "none",
            models: [{ id: "model-a", contextWindow: 1 }],
          },
        },
      }),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [steelUiRoot, compatRoot],
    });
    await loader.reload();
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 2);
    const registrations = result.runtime.pendingProviderRegistrations;
    assert.equal(registrations.length, 1);
    const config = registrations[0]?.config;
    assert.ok(config);
    const model = config.models?.[0] as AppliedModelConfig | undefined;
    assert.ok(model);
    assert.equal(model.id, "model-a");
    assert.equal(model.contextWindow, 65536);
    assert.deepEqual(requests, [{ path: "/v1/models", authorization: "Bearer none" }]);
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    const closed = once(server, "close");
    server.close();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});
