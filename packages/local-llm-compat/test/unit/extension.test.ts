import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { type AppliedModelConfig, applyEngineModel, describeModel, selectEngineModels } from "../../src/apply.ts";
import localLlmCompat, { createLocalLlmCompatExtension } from "../../src/index.ts";
import {
  type ProviderRegistrar,
  type ProviderRegistrationDeps,
  registerConfiguredProvider,
} from "../../src/provider.ts";
import type { ConfiguredModel, EngineAdapter, EngineModel, ThinkingPolicy } from "../../src/types.ts";

interface Registration {
  name: string;
  config: ProviderConfig;
}

interface FetchCall {
  url: string;
  headers: HeadersInit | undefined;
}

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

function servedModel(id: string, overrides: Partial<EngineModel> = {}): EngineModel {
  return { id, matchKeys: [id], discoverable: true, ...overrides };
}

function fakeRegistrar(): { pi: ProviderRegistrar; calls: Registration[] } {
  const calls: Registration[] = [];
  return {
    calls,
    pi: {
      registerProvider(name, config) {
        calls.push({ name, config });
      },
    },
  };
}

function recordingFetch(calls: FetchCall[], body = "{}"): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: init?.headers });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
}

function depsFor(
  adapters: readonly EngineAdapter[],
  debug: string[],
  overrides: Partial<ProviderRegistrationDeps> = {},
): ProviderRegistrationDeps {
  return {
    fetch: recordingFetch([]),
    env: {},
    runCommand: () => "",
    debug: (message) => debug.push(message),
    timeoutMs: 100,
    adapters,
    ...overrides,
  };
}

function refreshContext(overrides: Partial<RefreshContext> = {}): RefreshContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => false,
    ...overrides,
  };
}

/**
 * GIVEN declared models, served entries with ids and match keys, discoverable entries, and a missing declaration,
 *
 * WHEN selectEngineModels runs,
 *
 * THEN declared order is preserved with first matches, discovery keeps only discoverable entries, AND a miss yields undefined.
 */
test("selectEngineModels matches declarations and discovers primaries", () => {
  const a = servedModel("a");
  const b = servedModel("b-id", { matchKeys: ["alias", "b"] });
  const configured: ConfiguredModel[] = [{ id: "b" }, { id: "a" }];
  const selected = selectEngineModels(configured, [a, b]);
  assert.equal(selected?.length, 2);
  assert.equal(selected?.[0]?.configured, configured[0]);
  assert.equal(selected?.[0]?.served, b);
  assert.equal(selected?.[1]?.configured, configured[1]);
  assert.equal(selected?.[1]?.served, a);
  assert.equal(selectEngineModels([{ id: "missing" }], [a]), undefined);
  const primary = servedModel("primary");
  const hidden = servedModel("hidden", { discoverable: false });
  const discovered = selectEngineModels([], [hidden, primary]);
  assert.deepEqual(discovered?.[0]?.configured, { id: "primary", name: "primary" });
  assert.equal(discovered?.[0]?.served, primary);
  assert.equal(selectEngineModels([], [hidden]), undefined);
});

/**
 * GIVEN a model configured with user fields, compat, cost, a thinking map, AND stale shared metadata,
 *
 * WHEN applyEngineModel merges live context, vision, provider compat, AND compatibility defaults,
 *
 * THEN live fields win, user fields survive, costs merge, compat merges, AND stale llamaShared is removed.
 */
test("applyEngineModel applies live metadata while preserving configured fields", () => {
  const configured: ConfiguredModel = {
    id: "config-id",
    name: "Display",
    label: "note",
    baseUrl: "http://custom/v1",
    api: "openai-completions",
    samplingParams: { temperature: 0.2 },
    input: ["text"],
    contextWindow: 2048,
    maxTokens: 64000,
    reasoning: true,
    thinkingLevelMap: { low: "configured-low" },
    cost: { input: 1, cacheRead: 0.5, extraCost: 7 },
    compat: { supportsStore: true, modelOnly: true },
    llamaShared: { pool: 1, slots: 1 },
    customField: "kept",
  };
  const served = servedModel("served-id", {
    matchKeys: ["served-id", "config-id"],
    contextWindow: 32768,
    requestedContext: 4096,
    input: ["text", "image"],
  });
  const result = applyEngineModel(configured, { providerOnly: true, supportsStore: true }, served);
  assert.equal(result.id, "config-id");
  assert.equal(result.name, "Display");
  assert.equal(result.contextWindow, 32768);
  assert.equal(result.maxTokens, 32768);
  assert.deepEqual(result.input, ["text", "image"]);
  assert.equal(result.reasoning, true);
  assert.deepEqual(result.thinkingLevelMap, { low: "configured-low" });
  assert.deepEqual(result.cost, { input: 1, output: 0, cacheRead: 0.5, cacheWrite: 0, extraCost: 7 });
  assert.deepEqual(result.compat, {
    providerOnly: true,
    supportsStore: false,
    modelOnly: true,
    supportsDeveloperRole: false,
    supportsStrictMode: false,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
  });
  const extra = result as unknown as Record<string, unknown>;
  assert.equal(extra.label, "note");
  assert.equal(extra.customField, "kept");
  assert.equal(extra.baseUrl, "http://custom/v1");
  assert.equal(extra.api, "openai-completions");
  assert.deepEqual(extra.samplingParams, { temperature: 0.2 });
  assert.equal("llamaShared" in result, false);
});

/**
 * GIVEN minimal and fallback configured models AND served policies with and without thinking fields,
 *
 * WHEN applyEngineModel resolves each model,
 *
 * THEN context, input, reasoning, maps, compat fields, AND shared pools follow the override precedence.
 */
test("applyEngineModel resolves fallbacks and policy compat branches", () => {
  const minimal = applyEngineModel({ id: "m" }, undefined, servedModel("m"));
  assert.equal(minimal.name, "m");
  assert.equal(minimal.contextWindow, 128000);
  assert.equal(minimal.maxTokens, 128000);
  assert.deepEqual(minimal.input, ["text"]);
  assert.equal(minimal.reasoning, false);
  assert.equal("thinkingLevelMap" in minimal, false);
  assert.equal("llamaShared" in minimal, false);
  assert.deepEqual(minimal.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(minimal.compat, {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsStrictMode: false,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
  });
  assert.equal(describeModel(minimal), "m: ctx=128000 max=128000 in=text reasoning=false");
  const requested = applyEngineModel({ id: "m" }, undefined, servedModel("m", { requestedContext: 4096 }));
  assert.equal(requested.contextWindow, 4096);
  assert.equal(requested.maxTokens, 4096);
  const fallback = applyEngineModel(
    { id: "m", contextWindow: 8192, input: ["text"], maxTokens: 1000 },
    undefined,
    servedModel("m"),
  );
  assert.equal(fallback.contextWindow, 8192);
  assert.equal(fallback.maxTokens, 1000);
  assert.deepEqual(fallback.input, ["text"]);
  const tagsPolicy: ThinkingPolicy = { reasoning: false, label: "none" };
  const policyConfigured: ConfiguredModel = {
    id: "m",
    reasoning: true,
    thinkingLevelMap: { low: "cfg" },
    compat: {
      thinkingFormat: "old",
      chatTemplateKwargs: { old: true },
      supportsReasoningEffort: true,
      modelFlag: true,
    },
  };
  const tagsResult = applyEngineModel(
    policyConfigured,
    { providerFlag: true, thinkingFormat: "provider" },
    servedModel("m", { contextWindow: 8000, policy: tagsPolicy }),
  );
  assert.equal(tagsResult.reasoning, false);
  assert.deepEqual(tagsResult.thinkingLevelMap, { low: "cfg" });
  assert.deepEqual(tagsResult.compat, {
    providerFlag: true,
    modelFlag: true,
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsStrictMode: false,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
    supportsReasoningEffort: false,
  });
  const fullPolicy: ThinkingPolicy = {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
    supportsReasoningEffort: true,
    thinkingLevelMap: { low: "low" },
    label: "full",
  };
  const fullResult = applyEngineModel(
    { id: "m", thinkingLevelMap: { low: "cfg" }, llamaShared: { pool: 1, slots: 1 } },
    undefined,
    servedModel("m", { contextWindow: 9000, policy: fullPolicy, pool: { pool: 12000, slots: 3 } }),
  );
  assert.equal(fullResult.reasoning, true);
  assert.deepEqual(fullResult.thinkingLevelMap, { low: "low" });
  assert.deepEqual(fullResult.llamaShared, { pool: 12000, slots: 3 });
  assert.deepEqual(fullResult.compat, {
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
    supportsReasoningEffort: true,
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsStrictMode: false,
    supportsUsageInStreaming: true,
    maxTokensField: "max_tokens",
  });
});

/**
 * GIVEN providers failing name, api, model, base-URL, empty-catalog, and model-base-URL guards,
 *
 * WHEN registerConfiguredProvider attempts them with no adapters,
 *
 * THEN every invalid provider is skipped with a debug reason AND no registration is queued.
 */
test("registerConfiguredProvider skips unsupported provider configurations", async () => {
  const { pi, calls } = fakeRegistrar();
  const debug: string[] = [];
  const deps = depsFor([], debug);
  await registerConfiguredProvider(pi, "llama.cpp", { baseUrl: "http://engine.test/v1" }, deps);
  await registerConfiguredProvider(pi, "badapi", { api: "anthropic-messages", baseUrl: "http://engine.test/v1" }, deps);
  await registerConfiguredProvider(
    pi,
    "badtype",
    { api: "openai-completions", models: [{ id: "img", type: "image" }], baseUrl: "http://engine.test/v1" },
    deps,
  );
  await registerConfiguredProvider(
    pi,
    "badmodelapi",
    { models: [{ id: "other", api: "anthropic-messages" }], baseUrl: "http://engine.test/v1" },
    deps,
  );
  await registerConfiguredProvider(pi, "badurl", { baseUrl: "ftp://bad", models: [{ id: "m" }] }, deps);
  await registerConfiguredProvider(pi, "emptyurl", {}, deps);
  await registerConfiguredProvider(pi, "nourl", { models: [{ id: "n" }] }, deps);
  await registerConfiguredProvider(pi, "modelurl", { models: [{ id: "m", baseUrl: "http://model.test/v1" }] }, deps);
  assert.equal(calls.length, 0);
  assert.ok(debug.some((message) => /built-in/.test(message)));
  assert.ok(debug.some((message) => /unsupported api/.test(message)));
  assert.ok(debug.some((message) => /unsupported model/.test(message)));
  assert.ok(debug.some((message) => /invalid baseUrl/.test(message)));
  assert.ok(debug.some((message) => /no engine adapter matched/.test(message)));
});

/**
 * GIVEN adapter chains that never match, return an empty list, and would match only after the empty list,
 *
 * WHEN registerConfiguredProvider resolves them,
 *
 * THEN it skips on no adapter or no matching served models without consulting later adapters or registering.
 */
test("registerConfiguredProvider leaves providers untouched on adapter and selection misses", async () => {
  const { pi, calls } = fakeRegistrar();
  const debug: string[] = [];
  let thirdCalled = false;
  const none: EngineAdapter = {
    id: "none",
    async resolve() {
      return undefined;
    },
  };
  const empty: EngineAdapter = {
    id: "empty",
    async resolve() {
      return [];
    },
  };
  const third: EngineAdapter = {
    id: "third",
    async resolve() {
      thirdCalled = true;
      return [servedModel("m")];
    },
  };
  await registerConfiguredProvider(
    pi,
    "noadapter",
    { baseUrl: "http://engine.test/v1", models: [{ id: "m" }] },
    depsFor([none], debug),
  );
  await registerConfiguredProvider(
    pi,
    "empty",
    { baseUrl: "http://engine.test/v1", models: [{ id: "m" }] },
    depsFor([none, empty, third], debug),
  );
  assert.equal(calls.length, 0);
  assert.equal(thirdCalled, false);
  assert.ok(debug.some((message) => /no engine adapter matched/.test(message)));
  assert.ok(debug.some((message) => /no matching served models/.test(message)));
});

/**
 * GIVEN a declared provider with a literal API key, provider compat, AND a probing adapter,
 *
 * WHEN registerConfiguredProvider runs,
 *
 * THEN it registers minimal completions config with a bearer probe header, debug summary, AND offline/aborted refresh returns current models.
 */
test("registerConfiguredProvider registers declared providers and auth headers", async () => {
  const { pi, calls } = fakeRegistrar();
  const fetchCalls: FetchCall[] = [];
  const debug: string[] = [];
  const roots: string[] = [];
  const adapter: EngineAdapter = {
    id: "probe",
    async resolve(ctx) {
      roots.push(ctx.root);
      await ctx.getJson(`${ctx.root}/v1/models`);
      return [servedModel("m", { contextWindow: 1000, matchKeys: ["m"] })];
    },
  };
  await registerConfiguredProvider(
    pi,
    "local",
    {
      baseUrl: "http://engine.test:8080/v1",
      apiKey: "none",
      compat: { providerFlag: true },
      models: [{ id: "m", name: "Model", type: "chat", api: "openai-completions", contextWindow: 1 }],
    },
    depsFor([adapter], debug, { fetch: recordingFetch(fetchCalls) }),
  );
  assert.equal(calls.length, 1);
  const config = calls[0].config;
  assert.equal(calls[0].name, "local");
  assert.equal(config.api, "openai-completions");
  assert.equal("baseUrl" in config, false);
  assert.equal("apiKey" in config, false);
  assert.equal("name" in config, false);
  assert.equal("headers" in config, false);
  assert.equal("authHeader" in config, false);
  assert.deepEqual(roots, ["http://engine.test:8080"]);
  assert.deepEqual(fetchCalls[0], {
    url: "http://engine.test:8080/v1/models",
    headers: { authorization: "Bearer none" },
  });
  const model = config.models?.[0] as AppliedModelConfig | undefined;
  assert.ok(model);
  assert.equal(model.id, "m");
  assert.equal(model.name, "Model");
  assert.equal(model.contextWindow, 1000);
  assert.equal(model.maxTokens, 1000);
  assert.equal(model.reasoning, false);
  const compat = model.compat as unknown as Record<string, unknown>;
  assert.equal(compat.providerFlag, true);
  assert.equal(compat.supportsStore, false);
  assert.deepEqual(debug, ["local <- http://engine.test:8080: m: ctx=1000 max=1000 in=text reasoning=false"]);
  const refresh = config.refreshModels;
  assert.ok(refresh);
  assert.equal(await refresh(refreshContext({ allowNetwork: false })), config.models);
  assert.equal(await refresh(refreshContext({ signal: AbortSignal.abort() })), config.models);
  assert.equal(fetchCalls.length, 1);
});

/**
 * GIVEN a discovery provider with an empty API key AND served primary and alias entries,
 *
 * WHEN registerConfiguredProvider runs,
 *
 * THEN only the primary is registered, baseUrl is included, AND the probe sends no authorization header.
 */
test("registerConfiguredProvider discovers primary models without auth", async () => {
  const { pi, calls } = fakeRegistrar();
  const fetchCalls: FetchCall[] = [];
  const debug: string[] = [];
  const adapter: EngineAdapter = {
    id: "discover",
    async resolve(ctx) {
      await ctx.getJson(`${ctx.root}/v1/models`);
      return [
        servedModel("primary", { discoverable: true, contextWindow: 5000 }),
        servedModel("alias", { discoverable: false }),
      ];
    },
  };
  await registerConfiguredProvider(
    pi,
    "gufo",
    { baseUrl: "http://gufo.test/v1", apiKey: "" },
    depsFor([adapter], debug, { fetch: recordingFetch(fetchCalls) }),
  );
  assert.equal(calls.length, 1);
  const config = calls[0].config;
  assert.equal(config.baseUrl, "http://gufo.test/v1");
  assert.equal(config.models?.length, 1);
  const model = config.models?.[0] as AppliedModelConfig | undefined;
  assert.equal(model?.id, "primary");
  assert.equal(model?.name, "primary");
  assert.equal(model?.contextWindow, 5000);
  assert.deepEqual(fetchCalls[0], { url: "http://gufo.test/v1/models", headers: undefined });
});

/**
 * GIVEN a provider whose base URL comes from its declared model AND an adapter that changes metadata on refresh,
 *
 * WHEN registration and a refresh without a context base URL complete,
 *
 * THEN initial and refreshed models use the declared model base URL and no config-level baseUrl is registered.
 */
test("registerConfiguredProvider falls back to declared model base URLs on refresh", async () => {
  const { pi, calls } = fakeRegistrar();
  const fetchCalls: FetchCall[] = [];
  const debug: string[] = [];
  let version = 1000;
  const adapter: EngineAdapter = {
    id: "declared",
    async resolve(ctx) {
      await ctx.getJson(`${ctx.root}/v1/models`);
      return [servedModel("m", { contextWindow: version, matchKeys: ["m"] })];
    },
  };
  await registerConfiguredProvider(
    pi,
    "declaredurl",
    { models: [{ id: "m", baseUrl: "http://model.test/v1" }] },
    depsFor([adapter], debug, { fetch: recordingFetch(fetchCalls) }),
  );
  assert.equal(calls.length, 1);
  const config = calls[0].config;
  assert.equal("baseUrl" in config, false);
  assert.equal((config.models?.[0] as AppliedModelConfig | undefined)?.contextWindow, 1000);
  assert.equal(fetchCalls[0].url, "http://model.test/v1/models");
  version = 2000;
  const refreshed = await config.refreshModels?.(refreshContext());
  assert.ok(refreshed);
  assert.equal((refreshed[0] as AppliedModelConfig | undefined)?.contextWindow, 2000);
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].url, "http://model.test/v1/models");
});

/**
 * GIVEN a discovery provider whose adapter yields a sequence of updates, misses, and non-discoverable entries,
 *
 * WHEN refreshModels runs offline, aborted, with a valid base URL override, through failures, with an invalid override, AND with fallback,
 *
 * THEN successful refreshes replace current models while offline, aborted, invalid, AND miss cases keep the last models.
 */
test("refreshModels handles overrides, failures, offline, and aborted refreshes", async () => {
  const { pi, calls } = fakeRegistrar();
  const fetchCalls: FetchCall[] = [];
  const debug: string[] = [];
  const steps: Array<EngineModel[] | undefined> = [
    [servedModel("primary", { contextWindow: 1000 })],
    [servedModel("primary", { contextWindow: 2000 })],
    undefined,
    [servedModel("hidden", { discoverable: false })],
    [servedModel("primary", { contextWindow: 3000 })],
  ];
  let step = 0;
  const adapter: EngineAdapter = {
    id: "sequence",
    async resolve(ctx) {
      await ctx.getJson(`${ctx.root}/v1/models`);
      return steps[step++];
    },
  };
  await registerConfiguredProvider(
    pi,
    "sequence",
    { baseUrl: "http://initial.test/v1" },
    depsFor([adapter], debug, { fetch: recordingFetch(fetchCalls) }),
  );
  const config = calls[0].config;
  const refresh = config.refreshModels;
  assert.ok(refresh);
  assert.equal((config.models?.[0] as AppliedModelConfig | undefined)?.contextWindow, 1000);
  assert.equal(fetchCalls.length, 1);
  await refresh(refreshContext({ allowNetwork: false }));
  await refresh(refreshContext({ signal: AbortSignal.abort() }));
  assert.equal(fetchCalls.length, 1);
  const updated = await refresh(refreshContext({ baseUrl: "http://mirror.test/v1" }));
  assert.equal((updated[0] as AppliedModelConfig | undefined)?.contextWindow, 2000);
  assert.equal(fetchCalls[1].url, "http://mirror.test/v1/models");
  const noAdapter = await refresh(refreshContext());
  assert.equal((noAdapter[0] as AppliedModelConfig | undefined)?.contextWindow, 2000);
  const noSelection = await refresh(refreshContext());
  assert.equal((noSelection[0] as AppliedModelConfig | undefined)?.contextWindow, 2000);
  assert.equal(fetchCalls.length, 4);
  const invalidOverride = await refresh(refreshContext({ baseUrl: "ftp://bad" }));
  assert.equal((invalidOverride[0] as AppliedModelConfig | undefined)?.contextWindow, 2000);
  assert.equal(fetchCalls.length, 4);
  const fallback = await refresh(refreshContext());
  assert.equal((fallback[0] as AppliedModelConfig | undefined)?.contextWindow, 3000);
  assert.equal(fetchCalls[4].url, "http://initial.test/v1/models");
  const offlineAfterUpdate = await refresh(refreshContext({ allowNetwork: false }));
  assert.equal((offlineAfterUpdate[0] as AppliedModelConfig | undefined)?.contextWindow, 3000);
});

/**
 * GIVEN explicit extension options with two providers using environment AND command API keys,
 *
 * WHEN createLocalLlmCompatExtension loads providers,
 *
 * THEN injected dependencies are used, both providers register with resolved auth headers, AND debug summaries are emitted.
 */
test("createLocalLlmCompatExtension wires options and registers multiple providers", async () => {
  const { pi, calls } = fakeRegistrar();
  const fetchCalls: FetchCall[] = [];
  const readPaths: string[] = [];
  const commands: string[] = [];
  const debug: string[] = [];
  const adapter: EngineAdapter = {
    id: "custom",
    async resolve(ctx) {
      await ctx.getJson(`${ctx.root}/v1/models`);
      const id = ctx.root.includes("alpha") ? "alpha-model" : "beta-model";
      return [servedModel(id, { matchKeys: [id] })];
    },
  };
  const modelsJson = JSON.stringify({
    providers: {
      alpha: {
        baseUrl: "http://alpha.test/v1",
        apiKey: "$ALPHA_KEY",
        models: [{ id: "alpha-model" }],
      },
      beta: {
        baseUrl: "http://beta.test/v1",
        apiKey: "!echo",
        models: [{ id: "beta-model" }],
      },
    },
  });
  await createLocalLlmCompatExtension(pi as unknown as ExtensionAPI, {
    agentDir: "/virtual-agent",
    env: { ALPHA_KEY: "alpha-secret" },
    fetch: recordingFetch(fetchCalls),
    readTextFile: async (path) => {
      readPaths.push(path);
      return modelsJson;
    },
    runCommand: (command) => {
      commands.push(command);
      return `cmd-${command}`;
    },
    debug: (message) => debug.push(message),
    timeoutMs: 25,
    adapters: [adapter],
  });
  assert.deepEqual(readPaths, [join("/virtual-agent", "models.json")]);
  assert.deepEqual(commands, ["echo"]);
  assert.deepEqual(calls.map((call) => call.name).sort(), ["alpha", "beta"]);
  assert.equal(calls.length, 2);
  const configs = new Map(calls.map((call) => [call.name, call.config]));
  assert.equal((configs.get("alpha")?.models?.[0] as AppliedModelConfig | undefined)?.id, "alpha-model");
  assert.equal((configs.get("beta")?.models?.[0] as AppliedModelConfig | undefined)?.id, "beta-model");
  assert.deepEqual(
    fetchCalls.map((call) => [call.url, call.headers]),
    [
      ["http://alpha.test/v1/models", { authorization: "Bearer alpha-secret" }],
      ["http://beta.test/v1/models", { authorization: "Bearer cmd-echo" }],
    ],
  );
  assert.equal(debug.length, 2);
  assert.ok(debug.some((message) => message.startsWith("alpha <- http://alpha.test:")));
  assert.ok(debug.some((message) => message.startsWith("beta <- http://beta.test:")));
});

/**
 * GIVEN PI_CODING_AGENT_DIR pointing at an empty directory AND debug disabled,
 *
 * WHEN the default extension export loads,
 *
 * THEN it uses default dependencies, reads no providers, AND registers nothing.
 */
test("default extension export uses default dependencies without providers", async () => {
  const keys = ["PI_CODING_AGENT_DIR", "LOCAL_LLM_COMPAT_DEBUG"] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  const dir = mkdtempSync(join(tmpdir(), "local-llm-index-"));
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.LOCAL_LLM_COMPAT_DEBUG;
    const { pi, calls } = fakeRegistrar();
    await localLlmCompat(pi as unknown as ExtensionAPI);
    assert.equal(calls.length, 0);
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * GIVEN an enabled debug environment, a malformed models.json reader, AND no custom logger,
 *
 * WHEN createLocalLlmCompatExtension loads providers,
 *
 * THEN the default logger writes the unreadable message to stderr and no provider registers.
 */
test("createLocalLlmCompatExtension default debug logger writes to stderr", async () => {
  const writes: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const { pi, calls } = fakeRegistrar();
    await createLocalLlmCompatExtension(pi as unknown as ExtensionAPI, {
      agentDir: "/virtual-agent",
      env: { LOCAL_LLM_COMPAT_DEBUG: "1" },
      readTextFile: async () => "{",
    });
    assert.equal(calls.length, 0);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.ok(writes.some((text) => text.startsWith("local-llm-compat: models.json unreadable:")));
});
