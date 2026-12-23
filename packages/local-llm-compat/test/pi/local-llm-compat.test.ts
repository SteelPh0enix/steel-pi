import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, type ProviderConfig, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AppliedModelConfig } from "../../src/apply.ts";

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const baseDir = mkdtempSync(join(tmpdir(), "local-llm-compat-pi-"));

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

interface Fixture {
  loader: DefaultResourceLoader;
  baseUrl: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  setContextLength(value: number): void;
}

function refreshContext(overrides: Partial<RefreshContext> = {}): RefreshContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => false,
    ...overrides,
  };
}

async function withFixture(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(baseDir, "case-"));
  const cwd = join(dir, "cwd");
  const agentDir = join(dir, "agent");
  mkdirSync(cwd);
  mkdirSync(agentDir);
  let contextLength = 65536;
  const requests: Fixture["requests"] = [];
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push({ path, authorization: request.headers.authorization });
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
            context_length: contextLength,
            max_model_len: contextLength,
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
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            baseUrl,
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
      additionalExtensionPaths: [packageRoot],
    });
    await loader.reload();
    await fn({
      loader,
      baseUrl,
      requests,
      setContextLength(value) {
        contextLength = value;
      },
    });
  } finally {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    const closed = once(server, "close");
    server.close();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}

after(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

/**
 * GIVEN a temp agent directory whose models.json points at a local Crucible fixture server,
 *
 * WHEN DefaultResourceLoader reloads the local-llm-compat package,
 *
 * THEN loading reports no errors, queues fixture provider metadata with live Crucible fields and chat-template compat, AND probes only /v1/models with the configured bearer key.
 */
test("pi loads local-llm-compat and registers Crucible metadata", async () => {
  await withFixture(async ({ loader, requests }) => {
    const result = loader.getExtensions();
    assert.deepEqual(result.errors, []);
    assert.equal(result.extensions.length, 1);
    const registrations = result.runtime.pendingProviderRegistrations;
    assert.equal(registrations.length, 1);
    const registration = registrations[0];
    assert.ok(registration);
    assert.equal(registration.name, "fixture");
    const config = registration.config;
    assert.equal(config.api, "openai-completions");
    assert.equal("baseUrl" in config, false);
    const model = config.models?.[0] as AppliedModelConfig | undefined;
    assert.ok(model);
    assert.equal(model.id, "model-a");
    assert.equal(model.name, "model-a");
    assert.equal(model.contextWindow, 65536);
    assert.equal(model.maxTokens, 65536);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.compat, {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsStrictMode: false,
      supportsUsageInStreaming: true,
      maxTokensField: "max_tokens",
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled" },
        reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
        preserve_thinking: true,
      },
      supportsReasoningEffort: false,
    });
    assert.deepEqual(requests, [{ path: "/v1/models", authorization: "Bearer none" }]);
  });
});

/**
 * GIVEN the loaded extension AND a Crucible fixture whose context length changes to 131072,
 *
 * WHEN refreshModels runs online, offline, AND with an aborted signal,
 *
 * THEN the online refresh replaces context metadata while offline and aborted refreshes keep it without new requests or publication.
 */
test("pi refreshModels updates metadata and skips offline or aborted refreshes", async () => {
  await withFixture(async ({ loader, baseUrl, requests, setContextLength }) => {
    const config = loader.getExtensions().runtime.pendingProviderRegistrations[0]?.config;
    const refresh = config?.refreshModels;
    assert.ok(refresh);
    setContextLength(131072);
    let publishCount = 0;
    const online = await refresh(
      refreshContext({
        baseUrl,
        publish: async () => {
          publishCount++;
          return false;
        },
      }),
    );
    const onlineModel = online[0] as AppliedModelConfig | undefined;
    assert.equal(onlineModel?.contextWindow, 131072);
    assert.equal(onlineModel?.maxTokens, 131072);
    assert.equal(requests.length, 2);
    const offline = await refresh(
      refreshContext({
        allowNetwork: false,
        baseUrl,
        publish: async () => {
          publishCount++;
          return false;
        },
      }),
    );
    assert.equal((offline[0] as AppliedModelConfig | undefined)?.contextWindow, 131072);
    assert.equal(requests.length, 2);
    const aborted = await refresh(
      refreshContext({
        baseUrl,
        signal: AbortSignal.abort(),
        publish: async () => {
          publishCount++;
          return false;
        },
      }),
    );
    assert.equal((aborted[0] as AppliedModelConfig | undefined)?.contextWindow, 131072);
    assert.equal(requests.length, 2);
    assert.equal(publishCount, 0);
  });
});
