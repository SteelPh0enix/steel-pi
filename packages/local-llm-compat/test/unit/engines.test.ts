import assert from "node:assert/strict";
import { test } from "node:test";
import { crucibleAdapter } from "../../src/engine-crucible.ts";
import { gufoAdapter } from "../../src/engine-gufo.ts";
import { llamaAdapter } from "../../src/engine-llama.ts";
import {
  CHAT_TEMPLATE_THINKING_POLICY,
  ENGINE_ADAPTERS,
  inputFromModalities,
  inputFromVision,
  positiveInteger,
  positiveNumber,
} from "../../src/engines.ts";
import type { EngineContext } from "../../src/types.ts";

function context(responses: Record<string, unknown>, calls: string[] = []): EngineContext {
  return {
    root: "http://engine.test",
    debug: () => {},
    async getJson<T>(url: string): Promise<T | undefined> {
      calls.push(url);
      return responses[url] as T | undefined;
    },
  };
}

/**
 * GIVEN numbers, modality lists, and the shared policy constant,
 *
 * WHEN helper functions normalize values,
 *
 * THEN only finite positive numbers, positive safe integers, and valid modalities resolve and adapter order is Crucible, Gufo, llama.
 */
test("engine helpers normalize numbers and modalities", () => {
  assert.equal(positiveNumber(5), 5);
  assert.equal(positiveNumber(0), undefined);
  assert.equal(positiveNumber(-1), undefined);
  assert.equal(positiveNumber(Number.NaN), undefined);
  assert.equal(positiveNumber(Number.POSITIVE_INFINITY), undefined);
  assert.equal(positiveNumber("5"), undefined);
  assert.equal(positiveInteger(3), 3);
  assert.equal(positiveInteger(0), undefined);
  assert.equal(positiveInteger(1.5), undefined);
  assert.equal(positiveInteger(2 ** 53), undefined);
  assert.equal(positiveInteger("3"), undefined);
  assert.deepEqual(inputFromVision(true), ["text", "image"]);
  assert.deepEqual(inputFromVision(false), ["text"]);
  assert.equal(inputFromVision(undefined), undefined);
  assert.equal(inputFromModalities(undefined), undefined);
  assert.deepEqual(inputFromModalities(["image"]), ["text", "image"]);
  assert.deepEqual(inputFromModalities(["text"]), ["text"]);
  assert.equal(inputFromModalities([]), undefined);
  assert.equal(inputFromModalities(["audio"]), undefined);
  assert.deepEqual(CHAT_TEMPLATE_THINKING_POLICY, {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: {
      enable_thinking: { $var: "thinking.enabled" },
      reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
      preserve_thinking: true,
    },
    supportsReasoningEffort: false,
    label: "chat-template (enable_thinking+reasoning_effort)",
  });
  assert.deepEqual(
    ENGINE_ADAPTERS.map((adapter) => adapter.id),
    ["crucible", "gufo", "llama.cpp"],
  );
});

/**
 * GIVEN Crucible probes returning undefined bodies, non-array data, empty data, and malformed entries,
 *
 * WHEN the adapter resolves each context,
 *
 * THEN none is recognized and every probe resolves to undefined.
 */
test("Crucible adapter rejects unrecognized and malformed catalogs", async () => {
  const url = "http://engine.test/v1/models";
  assert.equal(await crucibleAdapter.resolve(context({})), undefined);
  assert.equal(await crucibleAdapter.resolve(context({ [url]: { data: "not-array" } })), undefined);
  assert.equal(await crucibleAdapter.resolve(context({ [url]: { data: [] } })), undefined);
  assert.equal(
    await crucibleAdapter.resolve(
      context({
        [url]: {
          data: [null, "text", { id: "other", owned_by: "other" }, { id: 7, owned_by: "crucible" }],
        },
      }),
    ),
    undefined,
  );
});

/**
 * GIVEN a Crucible `/v1/models` response with vision, modifier, context, fallback, and capability variants,
 *
 * WHEN the adapter resolves it,
 *
 * THEN entries normalize context, input, policy, modifier discoverability, AND probes only `/v1/models`.
 */
test("Crucible adapter normalizes model metadata", async () => {
  const url = "http://engine.test/v1/models";
  const calls: string[] = [];
  const data = [
    {
      id: "m1",
      owned_by: "crucible",
      max_model_len: 32768,
      context_length: 16384,
      capabilities: { vision: true, active_modifiers: ["reasoning"] },
    },
    {
      id: "m2",
      owned_by: "crucible",
      max_model_len: 0,
      context_length: 8192,
      capabilities: { vision: false, active_modifiers: [] },
    },
    { id: "m3", owned_by: "crucible" },
    {
      id: "m4",
      owned_by: "crucible",
      capabilities: { vision: "yes", active_modifiers: "none" },
    },
    {
      id: "m5",
      owned_by: "crucible",
      context_length: 0,
      capabilities: null,
    },
  ];
  const models = await crucibleAdapter.resolve(context({ [url]: { data } }, calls));
  assert.deepEqual(calls, [url]);
  assert.deepEqual(models, [
    {
      id: "m1",
      matchKeys: ["m1"],
      contextWindow: 32768,
      input: ["text", "image"],
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: false,
    },
    {
      id: "m2",
      matchKeys: ["m2"],
      contextWindow: 8192,
      input: ["text"],
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: true,
    },
    {
      id: "m3",
      matchKeys: ["m3"],
      contextWindow: undefined,
      input: undefined,
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: true,
    },
    {
      id: "m4",
      matchKeys: ["m4"],
      contextWindow: undefined,
      input: undefined,
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: true,
    },
    {
      id: "m5",
      matchKeys: ["m5"],
      contextWindow: undefined,
      input: undefined,
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: true,
    },
  ]);
});

/**
 * GIVEN Gufo probes returning undefined bodies, non-array data, empty data, AND only malformed or non-text entries,
 *
 * WHEN the adapter resolves each context,
 *
 * THEN no text catalogs are recognized and every probe resolves to undefined.
 */
test("Gufo adapter rejects non-text and malformed catalogs", async () => {
  const url = "http://engine.test/v1/models";
  assert.equal(await gufoAdapter.resolve(context({})), undefined);
  assert.equal(await gufoAdapter.resolve(context({ [url]: { data: "not-array" } })), undefined);
  assert.equal(await gufoAdapter.resolve(context({ [url]: { data: [] } })), undefined);
  assert.equal(
    await gufoAdapter.resolve(
      context({
        [url]: {
          data: [
            null,
            "text",
            { id: "other", owned_by: "other" },
            { id: 7, owned_by: "gufo" },
            { id: "embed", owned_by: "gufo", capability: "embedding" },
          ],
        },
      }),
    ),
    undefined,
  );
});

/**
 * GIVEN Gufo `/v1/models` responses with text and capability entries AND modality variants,
 *
 * WHEN the adapter resolves the catalog,
 *
 * THEN only text entries are returned, the first is discoverable, context and input modalities normalize, AND unclaimed entries stay out.
 */
test("Gufo adapter normalizes text model metadata", async () => {
  const url = "http://engine.test/v1/models";
  const calls: string[] = [];
  const data = [
    {
      id: "g1",
      owned_by: "gufo",
      context_length: 8192,
      architecture: { input_modalities: ["text", "image"] },
    },
    {
      id: "g2",
      owned_by: "gufo",
      context_length: 0,
      architecture: { input_modalities: ["text"] },
    },
    { id: "g3", owned_by: "gufo", architecture: null },
    { id: "g4", owned_by: "gufo" },
    { id: "g5", owned_by: "gufo", capability: "embedding", context_length: 2048 },
  ];
  const models = await gufoAdapter.resolve(context({ [url]: { data } }, calls));
  assert.deepEqual(calls, [url]);
  assert.deepEqual(models, [
    {
      id: "g1",
      matchKeys: ["g1"],
      contextWindow: 8192,
      input: ["text", "image"],
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: true,
    },
    {
      id: "g2",
      matchKeys: ["g2"],
      contextWindow: undefined,
      input: ["text"],
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: false,
    },
    {
      id: "g3",
      matchKeys: ["g3"],
      contextWindow: undefined,
      input: undefined,
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: false,
    },
    {
      id: "g4",
      matchKeys: ["g4"],
      contextWindow: undefined,
      input: undefined,
      policy: CHAT_TEMPLATE_THINKING_POLICY,
      discoverable: false,
    },
  ]);
});

/**
 * GIVEN llama probes with null, primitive, non-llama props, AND malformed or empty model catalogs,
 *
 * WHEN the adapter resolves each context,
 *
 * THEN non-llama props are rejected while recognized route/model/capability shapes return empty lists.
 */
test("llama adapter detects props and filters model entries", async () => {
  const propsUrl = "http://engine.test/props";
  const modelsUrl = "http://engine.test/v1/models";
  assert.equal(await llamaAdapter.resolve(context({})), undefined);
  assert.equal(await llamaAdapter.resolve(context({ [propsUrl]: null })), undefined);
  assert.equal(await llamaAdapter.resolve(context({ [propsUrl]: "text" })), undefined);
  assert.equal(await llamaAdapter.resolve(context({ [propsUrl]: { foo: "bar" } })), undefined);
  assert.deepEqual(await llamaAdapter.resolve(context({ [propsUrl]: { model_alias: "single" } })), []);
  assert.deepEqual(
    await llamaAdapter.resolve(context({ [propsUrl]: { chat_template_caps: {} }, [modelsUrl]: { data: "bad" } })),
    [],
  );
  assert.deepEqual(
    await llamaAdapter.resolve(
      context({
        [propsUrl]: { role: "router", models_autoload: false },
        [modelsUrl]: { data: [null, "text", { foo: 1 }, { id: 2 }] },
      }),
    ),
    [],
  );
});

/**
 * GIVEN a single-model llama server with vision, a template, aliases, embedding flags, AND effort/parallel flags,
 *
 * WHEN the adapter resolves its catalog,
 *
 * THEN every entry inherits root context, templates, and vision while aliases, requested context, embedding discoverability, AND bad args normalize.
 */
test("llama adapter resolves single-model props and entry metadata", async () => {
  const propsUrl = "http://engine.test/props";
  const modelsUrl = "http://engine.test/v1/models";
  const template = `{% if enable_thinking %}<${"think"}>{% endif %}`;
  const props = {
    model_alias: "single",
    chat_template: template,
    modalities: { vision: true },
    default_generation_settings: { n_ctx: 4096 },
  };
  const data = [
    {
      id: "Mixed",
      aliases: ["alias", 7, "mixed"],
      status: { args: ["--ctx-size", "2048"] },
      architecture: { input_modalities: ["text"] },
    },
    { id: "emb", status: { args: ["--embeddings"] } },
    { id: "pool", status: { args: ["--pooling"] } },
    { id: "plain" },
    { id: "badArgs", status: { args: "--parallel" } },
  ];
  const models = await llamaAdapter.resolve(context({ [propsUrl]: props, [modelsUrl]: { data } }));
  assert.ok(models);
  const byId = new Map(models.map((model) => [model.id, model]));
  assert.deepEqual(byId.get("Mixed")?.matchKeys, ["Mixed", "alias", "mixed"]);
  assert.equal(byId.get("Mixed")?.contextWindow, 4096);
  assert.equal(byId.get("Mixed")?.requestedContext, 2048);
  assert.deepEqual(byId.get("Mixed")?.input, ["text", "image"]);
  assert.equal(byId.get("Mixed")?.policy?.label, "enable_thinking");
  assert.equal(byId.get("Mixed")?.discoverable, true);
  assert.equal("pool" in (byId.get("Mixed") ?? {}), false);
  assert.equal(byId.get("emb")?.discoverable, false);
  assert.equal(byId.get("pool")?.discoverable, false);
  assert.equal(byId.get("plain")?.discoverable, true);
  assert.equal(byId.get("plain")?.requestedContext, undefined);
  assert.equal(byId.get("badArgs")?.requestedContext, undefined);
  assert.equal(byId.get("badArgs")?.discoverable, true);
});

/**
 * GIVEN a single-model server with shared KV metadata AND entries exercising every context and parallel flag form,
 *
 * WHEN the adapter resolves the catalog,
 *
 * THEN shared context divides by parallel slots, pools report totals, `--no-kv-unified` wins, AND invalid or missing flags default safely.
 */
test("llama adapter divides shared KV pools and parses context/parallel flags", async () => {
  const propsUrl = "http://engine.test/props";
  const modelsUrl = "http://engine.test/v1/models";
  const props = {
    model_alias: "single",
    default_generation_settings: { n_ctx: 12000 },
    modalities: { vision: false },
  };
  const argsList = [
    ["--kv-unified", "-np", "4", "--ctx-size", "8192"],
    ["--kv-unified", "--parallel", "3"],
    ["--kv-unified", "--parallel=2", "-c", "4096"],
    ["--kv-unified", "-ctx", "4096", "-np", "2"],
    ["--kv-unified"],
    ["--kv-unified", "--parallel", "-np", "2"],
    ["--kv-unified", "--parallel=0"],
    ["--kv-unified", "--parallel"],
    ["--kv-unified", "--no-kv-unified", "-np", "2"],
    ["--kv-unified", "-np", "2", "--ctx-size", "1000"],
    ["--kv-unified", "-np", "2", "-c", "abc"],
  ];
  const data = argsList.map((args, index) => ({ id: `m${index}`, status: { args } }));
  const models = await llamaAdapter.resolve(context({ [propsUrl]: props, [modelsUrl]: { data } }));
  assert.ok(models);
  const expected = [
    { contextWindow: 3000, requestedContext: 2048, pool: { pool: 12000, slots: 4 } },
    { contextWindow: 4000, requestedContext: undefined, pool: { pool: 12000, slots: 3 } },
    { contextWindow: 6000, requestedContext: 2048, pool: { pool: 12000, slots: 2 } },
    { contextWindow: 6000, requestedContext: 2048, pool: { pool: 12000, slots: 2 } },
    { contextWindow: 12000, requestedContext: undefined, pool: undefined },
    { contextWindow: 6000, requestedContext: undefined, pool: { pool: 12000, slots: 2 } },
    { contextWindow: 12000, requestedContext: undefined, pool: undefined },
    { contextWindow: 12000, requestedContext: undefined, pool: undefined },
    { contextWindow: 12000, requestedContext: undefined, pool: undefined },
    { contextWindow: 6000, requestedContext: 500, pool: { pool: 12000, slots: 2 } },
    { contextWindow: 6000, requestedContext: undefined, pool: { pool: 12000, slots: 2 } },
  ];
  assert.equal(models.length, expected.length);
  for (const [index, model] of models.entries()) {
    assert.equal(model.contextWindow, expected[index].contextWindow);
    assert.equal(model.requestedContext, expected[index].requestedContext);
    assert.deepEqual(model.pool, expected[index].pool);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.policy, undefined);
    assert.equal(model.discoverable, true);
  }
});

/**
 * GIVEN a llama router with loaded, sleeping, cold, failed, preset, non-preset, and embedding entries,
 *
 * WHEN the adapter resolves its catalog with autoload enabled,
 *
 * THEN loaded/sleeping props supply live metadata, cold entries fall back to entry fields, shared pools normalize, AND routability filters discoverability.
 */
test("llama adapter resolves router props, fallbacks, and routability", async () => {
  const propsUrl = "http://engine.test/props";
  const modelsUrl = "http://engine.test/v1/models";
  const loadedPropsUrl = "http://engine.test/props?model=loaded&autoload=false";
  const sleepingPropsUrl = "http://engine.test/props?model=sleeping&autoload=false";
  const metaPropsUrl = "http://engine.test/props?model=metafallback&autoload=false";
  const template = `{% if enable_thinking %}<${"think"}>{% endif %}`;
  const responses: Record<string, unknown> = {
    [propsUrl]: { role: "router", models_autoload: true },
    [modelsUrl]: {
      data: [
        {
          id: "loaded",
          status: { value: "loaded", args: ["--ctx-size", "9000", "-np", "3"] },
        },
        {
          id: "sleeping",
          status: { value: "sleeping", args: ["--kv-unified", "-np", "2", "--ctx-size", "4000"] },
        },
        {
          id: "loadfail",
          context_length: 6000,
          meta: { n_ctx: 5000 },
          architecture: { input_modalities: ["image"] },
          status: { value: "loaded", args: ["-np", "2"] },
        },
        {
          id: "metafallback",
          context_length: 0,
          meta: { n_ctx: 7000 },
          architecture: { input_modalities: ["text"] },
          status: { value: "sleeping", args: ["--ctx-size", "3500"] },
        },
        {
          id: "preset",
          source: "preset",
          status: {
            value: "unloaded",
            failed: false,
            args: ["--ctx-size", "2000", "--kv-unified", "-np", "2"],
          },
        },
        {
          id: "failed",
          source: "preset",
          status: { value: "unloaded", failed: true },
        },
        {
          id: "nonpreset",
          source: "model",
          status: { value: "unloaded", failed: false },
        },
        {
          id: "unknownstatus",
          source: "preset",
          architecture: null,
          status: { value: "loading" },
        },
        {
          id: "nostatus",
          source: "preset",
          aliases: "not-array",
        },
        {
          id: "embLoaded",
          source: "preset",
          context_length: 5000,
          status: { value: "loaded", args: ["--embeddings"] },
        },
        {
          id: "poolingLoaded",
          source: "preset",
          status: { value: "loaded", args: ["--pooling"] },
        },
        {
          id: "nopool",
          source: "preset",
          status: { value: "unloaded", failed: false, args: ["--kv-unified", "-np", "2"] },
        },
        {
          id: "nolive",
          source: "preset",
          meta: { n_ctx: 0 },
          status: { value: "loaded" },
        },
      ],
    },
    [loadedPropsUrl]: {
      default_generation_settings: { n_ctx: 10000 },
      total_slots: 4,
      modalities: { vision: true },
      chat_template: template,
      chat_template_caps: { supports_reasoning_effort: true },
    },
    [sleepingPropsUrl]: {
      default_generation_settings: { n_ctx: 8000 },
      total_slots: 2,
      modalities: { vision: false },
    },
    [metaPropsUrl]: {
      default_generation_settings: null,
      modalities: null,
    },
  };
  const models = await llamaAdapter.resolve(context(responses));
  assert.ok(models);
  const byId = new Map(models.map((model) => [model.id, model]));
  const loaded = byId.get("loaded");
  assert.equal(loaded?.contextWindow, 10000);
  assert.equal(loaded?.requestedContext, 9000);
  assert.deepEqual(loaded?.input, ["text", "image"]);
  assert.equal(loaded?.policy?.label, "enable_thinking");
  assert.equal(loaded?.policy?.thinkingFormat, "chat-template");
  assert.equal(loaded?.discoverable, true);
  const sleeping = byId.get("sleeping");
  assert.equal(sleeping?.contextWindow, 4000);
  assert.equal(sleeping?.requestedContext, 2000);
  assert.deepEqual(sleeping?.pool, { pool: 8000, slots: 2 });
  assert.deepEqual(sleeping?.input, ["text"]);
  assert.equal(sleeping?.policy, undefined);
  assert.equal(sleeping?.discoverable, true);
  const loadfail = byId.get("loadfail");
  assert.equal(loadfail?.contextWindow, 6000);
  assert.equal(loadfail?.requestedContext, undefined);
  assert.deepEqual(loadfail?.input, ["text", "image"]);
  assert.equal(loadfail?.policy, undefined);
  assert.equal(loadfail?.discoverable, true);
  const metafallback = byId.get("metafallback");
  assert.equal(metafallback?.contextWindow, 7000);
  assert.equal(metafallback?.requestedContext, 3500);
  assert.deepEqual(metafallback?.input, ["text"]);
  assert.equal(metafallback?.policy, undefined);
  assert.equal(metafallback?.discoverable, true);
  const preset = byId.get("preset");
  assert.equal(preset?.contextWindow, undefined);
  assert.equal(preset?.requestedContext, 1000);
  assert.deepEqual(preset?.pool, { pool: 2000, slots: 2 });
  assert.equal(preset?.input, undefined);
  assert.equal(preset?.discoverable, true);
  assert.equal(byId.get("failed")?.discoverable, false);
  assert.equal(byId.get("nonpreset")?.discoverable, false);
  assert.equal(byId.get("unknownstatus")?.discoverable, false);
  assert.equal(byId.get("unknownstatus")?.input, undefined);
  assert.equal(byId.get("nostatus")?.discoverable, false);
  assert.deepEqual(byId.get("nostatus")?.matchKeys, ["nostatus"]);
  assert.equal(byId.get("embLoaded")?.contextWindow, 5000);
  assert.equal(byId.get("embLoaded")?.discoverable, false);
  assert.equal(byId.get("poolingLoaded")?.discoverable, false);
  const nopool = byId.get("nopool");
  assert.equal(nopool?.contextWindow, undefined);
  assert.equal(nopool?.requestedContext, undefined);
  assert.equal("pool" in (nopool ?? {}), false);
  assert.equal(nopool?.discoverable, true);
  const nolive = byId.get("nolive");
  assert.equal(nolive?.contextWindow, undefined);
  assert.equal(nolive?.requestedContext, undefined);
  assert.equal(nolive?.policy, undefined);
  assert.equal(nolive?.discoverable, true);
});

/**
 * GIVEN a router with autoload disabled AND an unloaded preset entry,
 *
 * WHEN the adapter resolves its catalog,
 *
 * THEN the unloaded preset is not discoverable.
 */
test("llama router ignores unloaded presets when autoload is disabled", async () => {
  const propsUrl = "http://engine.test/props";
  const modelsUrl = "http://engine.test/v1/models";
  const responses: Record<string, unknown> = {
    [propsUrl]: { role: "router", models_autoload: false },
    [modelsUrl]: { data: [{ id: "preset", source: "preset", status: { value: "unloaded", failed: false } }] },
  };
  const models = await llamaAdapter.resolve(context(responses));
  assert.equal(models?.[0]?.discoverable, false);
});
