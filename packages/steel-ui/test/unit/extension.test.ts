import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { mountFooter } from "../../src/footer.ts";
import { cols } from "../../src/format.ts";
import steelUi, { createSteelUiExtension } from "../../src/index.ts";
import { createFooterState } from "../../src/state.ts";

const LLAMA = "http://127.0.0.1:4001";
const LLAMA2 = "http://127.0.0.1:4006";
const GUFO = "http://127.0.0.1:4002";
const CRUCIBLE = "http://127.0.0.1:4003";
const UNSUPPORTED = "http://127.0.0.1:4004";
const UNREACHABLE = "http://127.0.0.1:4005";

const METRICS_TEXT = [
  "llamacpp:requests_deferred 3",
  "llamacpp:requests_processing 1",
  "llamacpp:n_busy_slots_per_decode 1.50",
  "llamacpp:spec_decode_num_accepted_tokens_total 120",
  "llamacpp:spec_decode_num_draft_tokens_total 200",
  "llamacpp:n_tokens_max 12000",
].join("\n");

// The repo's lib predates Promise.withResolvers, so deferreds are spelled out.
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  const first = deferred<void>();
  setImmediate(first.resolve);
  await first.promise;
  const again = deferred<void>();
  setImmediate(again.resolve);
  await again.promise;
};

interface SlotScript {
  processed: number;
  decoded: number;
  cache?: number;
  processing: boolean;
}

type Handler = (event: never, ctx: ExtensionContext) => unknown;
type CommandDef = {
  description: string;
  getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
  handler: (args: string, ctx: ExtensionContext) => Promise<void>;
};

class ManualClock {
  t = 0;
  private timers = new Map<
    number,
    { at: number; fn: (...args: unknown[]) => void; args: unknown[]; interval: number | null }
  >();
  private nextId = 1;

  now = (): number => this.t;

  setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    this.add(fn, ms, args, null)) as unknown as typeof setTimeout;
  setInterval = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    this.add(fn, ms, args, ms)) as unknown as typeof setInterval;
  clearTimeout = ((handle: unknown) => this.clear(handle)) as unknown as typeof clearTimeout;
  clearInterval = ((handle: unknown) => this.clear(handle)) as unknown as typeof clearInterval;

  private add(
    fn: (...args: unknown[]) => void,
    ms: number,
    args: unknown[],
    interval: number | null,
  ): { id: number; unref: () => void } {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn, args, interval });
    return { id, unref: () => {} };
  }

  private clear(handle: unknown): void {
    if (handle !== null && typeof handle === "object" && "id" in handle && typeof handle.id === "number")
      this.timers.delete(handle.id);
  }

  async tick(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      let dueId: number | undefined;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueAt = timer.at;
          dueId = id;
        }
      }
      if (dueId === undefined) break;
      const timer = this.timers.get(dueId);
      if (!timer) break;
      this.t = timer.at;
      if (timer.interval === null) this.timers.delete(dueId);
      else timer.at += timer.interval;
      timer.fn(...timer.args);
      await flush();
    }
    this.t = target;
    await flush();
  }
}

interface FakeCtx {
  ctx: ExtensionContext;
  notes: string[];
  footerCalls: string[];
  component: () => (Component & { dispose?: () => void }) | null;
  lines: (width?: number) => string[];
  entries: unknown[];
  setLeaf(leaf: string): void;
  renders: () => number;
  setContextUsage(usage: { tokens: number; contextWindow: number; percent?: number } | undefined): void;
  setStatuses(statuses: Map<string, string>): void;
  unsubscribes: () => number;
  fireBranchChange(): void;
}

interface World {
  clock: ManualClock;
  calls: string[];
  handlers: Map<string, Handler>;
  commands: Map<string, CommandDef>;
  setSlot(origin: string, script: SlotScript): void;
  setMetricsOff(origin: string): void;
  setSlotsEmpty(origin: string): void;
  setSlotsFail(origin: string): void;
  setCrucibleKv(active: number, shared: number): void;
  makeCtx(opts?: {
    origin?: string;
    mode?: string;
    cwd?: string;
    reasoning?: boolean;
    thinkingLevel?: string;
  }): FakeCtx;
  fire(event: string, ev: unknown, ctx: ExtensionContext): Promise<unknown>;
}

function makeWorld(): World {
  const clock = new ManualClock();
  const calls: string[] = [];
  const slotScripts = new Map<string, SlotScript>();
  const metricsOff = new Set<string>();
  const slotsEmpty = new Set<string>();
  const slotsFail = new Set<string>();
  let crucibleKvActive = 88;
  let crucibleKvShared = 0;
  const crucibleMetricsText = (): string =>
    [
      "# HELP crucible_active_requests Requests that occupy engine slots.",
      "crucible_active_requests 1",
      "crucible_queued_requests 0",
      "crucible_sessions 2",
      "crucible_context_tokens 1048576",
      "crucible_kv_page_tokens 64",
      `crucible_kv_segment_pages{segment="default",state="active"} ${crucibleKvActive}`,
      `crucible_kv_segment_pages{segment="default",state="shared"} ${crucibleKvShared}`,
      "crucible_draft_proposed_total 71",
      "crucible_draft_accepted_total 57",
    ].join("\n");

  const route = (rawUrl: string): Response => {
    const url = new URL(rawUrl);
    const origin = url.origin;
    if (origin === UNREACHABLE) throw new Error("connect refused");
    const path = url.pathname;
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path.endsWith("/props")) {
      if (origin === GUFO || origin === CRUCIBLE) return json({ error: { code: "missing_model" } }, 400);
      if (origin === UNSUPPORTED) return json({});
      return json({ role: "router", model_alias: "qwen", chat_template_caps: {} });
    }
    if (path === "/v1/models") {
      if (origin === GUFO) return json({ data: [{ id: "qwen", owned_by: "gufo" }] });
      if (origin === CRUCIBLE) return json({ data: [{ id: "model-a", owned_by: "crucible", max_model_len: 131072 }] });
      return json({ data: [{ id: "qwen", owned_by: "llamacpp" }] });
    }
    if (path === "/slots" && slotsEmpty.has(origin)) return json([]);
    if (path === "/slots" && slotsFail.has(origin)) return json({}, 500);
    if (path === "/slots") {
      const s = slotScripts.get(origin) ?? { processed: 0, decoded: 0, cache: 0, processing: false };
      return json([
        {
          id: 0,
          n_ctx: 262144,
          is_processing: s.processing,
          n_prompt_tokens: (s.cache ?? 0) + s.processed + s.decoded,
          n_prompt_tokens_processed: s.processed,
          n_prompt_tokens_cache: s.cache,
          next_token: [{ n_decoded: s.decoded }],
        },
      ]);
    }
    if (path === "/metrics") {
      if (metricsOff.has(origin)) return new Response("this server does not support metrics", { status: 501 });
      return new Response(origin === CRUCIBLE ? crucibleMetricsText() : METRICS_TEXT, { status: 200 });
    }
    return json({}, 404);
  };

  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return route(url);
  }) as typeof fetch;

  const handlers = new Map<string, Handler>();
  const commands = new Map<string, CommandDef>();
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (name: string, def: CommandDef) => commands.set(name, def),
  } as unknown as ExtensionAPI;

  createSteelUiExtension(pi, {
    fetch: fetchImpl,
    env: {},
    now: clock.now,
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    readTextFile: async () => {
      throw new Error("no models.json");
    },
  });

  const theme = {
    fg: (_token: string, s: string) => s,
    style: (s: string) => s,
    colors: {
      accent: "#c4a82e",
      success: "#00a66c",
      text: "#e4eaf3",
      borderMuted: "#2578a9",
      warning: "#d14358",
      error: "#b32d2d",
      muted: "#9b6bc1",
      dim: "#2578a9",
    },
  } as unknown as Theme;

  function makeCtx(
    opts: { origin?: string; mode?: string; cwd?: string; reasoning?: boolean; thinkingLevel?: string } = {},
  ): FakeCtx {
    const origin = opts.origin ?? LLAMA;
    const notes: string[] = [];
    const footerCalls: string[] = [];
    const entries: unknown[] = [{ type: "usage", usage: { input: 12200, output: 340, cacheRead: 9800 } }];
    let leaf = "l1";
    let component: (Component & { dispose?: () => void }) | null = null;
    let renderCount = 0;
    let unsubscribeCount = 0;
    let branchChange: (() => void) | undefined;
    let statuses = new Map<string, string>();
    let contextUsage: { tokens: number; contextWindow: number; percent?: number } | undefined = {
      tokens: 9200,
      contextWindow: 262144,
      percent: 3.5,
    };
    const footerData = {
      getGitBranch: () => "master",
      getExtensionStatuses: () => statuses,
      onBranchChange: (cb: () => void) => {
        branchChange = cb;
        return () => {
          unsubscribeCount += 1;
        };
      },
    };
    const ctx = {
      mode: opts.mode ?? "tui",
      cwd: opts.cwd ?? "/home/dev/src",
      model: { id: "qwen", baseUrl: `${origin}/v1`, contextWindow: 262144, reasoning: opts.reasoning ?? true },
      thinkingLevel: opts.thinkingLevel ?? "high",
      ui: {
        setFooter: (factory: unknown) => {
          footerCalls.push(factory ? "factory" : "undefined");
          component = factory
            ? (factory as (tui: TUI, theme: Theme, footerData: unknown) => Component)(
                {
                  requestRender: () => {
                    renderCount += 1;
                  },
                } as unknown as TUI,
                theme,
                footerData,
              )
            : null;
        },
        notify: (message: string) => notes.push(message),
        theme,
      },
      sessionManager: {
        getSessionId: () => "s",
        getLeafId: () => leaf,
        getCwd: () => opts.cwd ?? "/home/dev/src",
        getEntries: () => entries,
      },
      getContextUsage: () => contextUsage,
    };
    return {
      ctx: ctx as unknown as ExtensionContext,
      notes,
      footerCalls,
      component: () => component,
      lines: (width = 200) => (component ? [...component.render(width)] : ["(no footer)"]),
      entries,
      setLeaf: (next) => {
        leaf = next;
      },
      renders: () => renderCount,
      setContextUsage: (usage) => {
        contextUsage = usage;
      },
      setStatuses: (next) => {
        statuses = next;
      },
      unsubscribes: () => unsubscribeCount,
      fireBranchChange: () => branchChange?.(),
    };
  }

  return {
    clock,
    calls,
    handlers,
    commands,
    setSlot: (origin, script) => slotScripts.set(origin, script),
    setMetricsOff: (origin) => metricsOff.add(origin),
    setSlotsEmpty: (origin) => slotsEmpty.add(origin),
    setSlotsFail: (origin) => slotsFail.add(origin),
    setCrucibleKv: (active, shared) => {
      crucibleKvActive = active;
      crucibleKvShared = shared;
    },
    makeCtx,
    fire: async (event, ev, ctx) => handlers.get(event)?.(ev as never, ctx),
  };
}

/**
 * GIVEN a llama-shaped server behind the model's baseUrl,
 *
 * WHEN session_start fires and the probe settles,
 *
 * THEN the footer is mounted, AND its base line fills the width with the model's total.
 */
test("session_start mounts the footer for a llama.cpp model", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  assert.deepEqual(fake.footerCalls, ["factory"]);
  await flush();
  assert.ok(fake.component());
  const lines = fake.lines(200);
  assert.equal(lines.length, 2);
  assert.ok(cols(lines[0] ?? "") <= 200);
  assert.equal(cols(lines[1] ?? ""), 200);
  assert.ok(lines[1]?.includes("262,144"));
  assert.ok(lines[1]?.includes("/home/dev/src"));
  const rendersBefore = fake.renders();
  fake.fireBranchChange();
  assert.ok(fake.renders() > rendersBefore);
});

/**
 * GIVEN a scripted llama.cpp request (10k prompt, 4k cached, prefill then generation, then idle),
 *
 * WHEN the stream events and slots polls play out on the manual clock,
 *
 * THEN injection, progress, speeds, metrics cells and counting follow the server's own numbers.
 */
test("a scripted llama.cpp request drives the footer end to end", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  world.setSlot(LLAMA, { processed: 2000, decoded: 80, cache: 1800, processing: false });

  const returned = await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  assert.deepEqual(returned, { model: "qwen", messages: [], timings_per_token: true, return_progress: true });
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+—/);
  assert.match(fake.lines()[0] ?? "", /\bpp\s+—/);

  world.setSlot(LLAMA, { processed: 1600, decoded: 0, cache: 4000, processing: true });
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 10000, cache: 4000, processed: 5600 } } },
    fake.ctx,
  );
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+10k\b/);
  assert.match(fake.lines()[0] ?? "", /\bpf\s+26\.7%/);
  assert.match(fake.lines()[0] ?? "", /\bev\s+1\.6k/);

  world.setSlot(LLAMA, { processed: 6000, decoded: 0, cache: 4000, processing: true });
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 10000, cache: 4000, processed: 10000 } } },
    fake.ctx,
  );
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bpf\s+100%/);

  world.setSlot(LLAMA, { processed: 6000, decoded: 120, cache: 4000, processing: true });
  await world.fire(
    "provider_stream_event",
    {
      data: {
        choices: [{ delta: { content: "hi" } }],
        timings: {
          cache_n: 4000,
          prompt_n: 6000,
          prompt_per_second: 712.5,
          predicted_n: 120,
          predicted_per_second: 57.5,
          draft_n: 90,
          draft_n_accepted: 54,
        },
        usage: { prompt_tokens: 10000 },
      },
    },
    fake.ctx,
  );
  await world.clock.tick(1000);
  const during = fake.lines().join("\n");
  assert.match(during, /\bpp\s+713\b/);
  assert.match(during, /\btg\s+58\b/);
  assert.match(during, /\bq\b.*\bfl\b.*\bbd\b/);
  assert.match(during, /\btt\b\s+\d/);
  assert.ok(world.calls.filter((url) => url.includes("/metrics")).length >= 2);

  world.setSlot(LLAMA, { processed: 6000, decoded: 120, cache: 4000, processing: false });
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);

  // A second request whose slot never goes busy: partial timings must not become its prompt, and it counts only at agent_end.
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 10000, cache: 4000, processed: 5600 } } },
    fake.ctx,
  );
  await world.fire(
    "provider_stream_event",
    { data: { timings: { cache_n: 4000, prompt_n: 1600, prompt_per_second: 712.5 } } },
    fake.ctx,
  );
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+10k\b/);
  assert.match(fake.lines()[0] ?? "", /\bpf\s+26\.7%/);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#2(?=\s|$|│)/);
});

/**
 * GIVEN a gufo server (props 400, named in /v1/models),
 *
 * WHEN a request goes out and polls tick,
 *
 * THEN timings are injected AND /slots and /metrics are asked of gufo like llama.cpp.
 */
test("gufo is injected, polled and scraped like llama.cpp", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: GUFO });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const returned = await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  assert.deepEqual(returned, { model: "qwen", messages: [], timings_per_token: true, return_progress: true });
  await world.clock.tick(1000);
  assert.ok(world.calls.some((url) => url.startsWith(`${GUFO}/slots`)));
  assert.ok(world.calls.some((url) => url.startsWith(`${GUFO}/metrics`)));
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a crucible server (named in /v1/models by owned_by, serving crucible_* metrics),
 *
 * WHEN a request goes out with a usage stream event and polls tick,
 *
 * THEN nothing is injected and no /slots is asked, AND /metrics is scraped live into the q, fl, st and max cells.
 */
test("crucible mounts, is never injected or slots-polled, and is scraped for metrics", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.ok(fake.component());
  const returned = await world.fire(
    "before_provider_request",
    { payload: { model: "model-a", messages: [] } },
    fake.ctx,
  );
  assert.equal(returned, undefined);
  await world.fire("provider_stream_event", { data: { usage: { prompt_tokens: 5000 } } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+5\.0k/);
  await world.clock.tick(3000);
  assert.equal(
    world.calls.some((url) => url.startsWith(`${CRUCIBLE}/slots`)),
    false,
  );
  assert.ok(world.calls.filter((url) => url === `${CRUCIBLE}/metrics`).length >= 2);
  const line = fake.lines()[0] ?? "";
  assert.match(line, /\bq\s+0\b/);
  assert.match(line, /\bfl\s+1\/2/);
  assert.match(line, /\bst\s+80%/);
  assert.match(line, /\bmax\s+1\.0M/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
  await world.commands.get("steel-ui")?.handler("", fake.ctx);
  assert.ok(fake.notes.at(-1)?.includes("engine crucible"));
  assert.ok(fake.notes.at(-1)?.includes("1 requests"));
});

/**
 * GIVEN a crucible server whose /metrics KV pages grow mid-request,
 *
 * WHEN the first token lands, the next scrape captures the baseline, and the KV pages then grow by eight,
 *
 * THEN the bar's used follows KV tokens AND out/tg follow the growth since the first token.
 */
test("crucible live KV drives used, out and tg during generation", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "model-a", messages: [] } }, fake.ctx);
  await flush();
  await world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "hi" } }] } }, fake.ctx);
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bout\s+0\b/);
  assert.match(fake.lines()[0] ?? "", /\btg\s+—/);
  assert.match(fake.lines()[0] ?? "", /\bpp\s+—/);
  assert.match(fake.lines()[1] ?? "", /5,632/);
  world.setCrucibleKv(96, 0);
  await world.clock.tick(2000);
  const line = fake.lines()[0] ?? "";
  assert.match(line, /\bout\s+512\b/);
  assert.match(line, /\btg\s+128\b/);
  assert.match(line, /\bfl\s+1\/2/);
  assert.match(fake.lines()[1] ?? "", /6,144/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a crucible request whose first token lands four seconds in,
 *
 * WHEN generation starts, the next scrape captures the baseline, and the terminal timings later arrive,
 *
 * THEN pp is estimated from KV tokens over time-to-first-token AND the server's pp replaces it.
 */
test("crucible pp estimate appears after first token and yields to terminal timings", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "model-a", messages: [] } }, fake.ctx);
  await world.clock.tick(4000);
  await world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "hi" } }] } }, fake.ctx);
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bout\s+0\b/);
  assert.match(fake.lines()[0] ?? "", /\btg\s+—/);
  assert.match(fake.lines()[0] ?? "", /\bpp\s+1\.4k\b/);
  await world.fire(
    "provider_stream_event",
    { data: { timings: { prompt_per_second: 900, prompt_n: 6000, predicted_n: 100, predicted_per_second: 50 } } },
    fake.ctx,
  );
  assert.match(fake.lines()[0] ?? "", /\bpp\s+900\b/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /\btg\s+50\b/);
});

/**
 * GIVEN a crucible request whose first token lands before the first scrape completes,
 *
 * WHEN the scrape then lands and KV pages grow,
 *
 * THEN the baseline is captured on that scrape AND out follows the growth from it.
 */
test("crucible live KV baseline is captured on the first scrape after the first token", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const started = world.fire("before_provider_request", { payload: { model: "model-a", messages: [] } }, fake.ctx);
  const streamed = world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "hi" } }] } }, fake.ctx);
  await started;
  await streamed;
  await world.clock.tick(2000);
  world.setCrucibleKv(96, 0);
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bout\s+512\b/);
  assert.match(fake.lines()[1] ?? "", /6,144/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a crucible request with only 128 KV tokens materialized at generation start,
 *
 * WHEN the first token lands a second in,
 *
 * THEN no pp estimate is shown AND out stays at zero.
 */
test("crucible pp estimate stays off below 200 baseline tokens", async () => {
  const world = makeWorld();
  world.setCrucibleKv(2, 0);
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "model-a", messages: [] } }, fake.ctx);
  await flush();
  await world.clock.tick(1000);
  await world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "hi" } }] } }, fake.ctx);
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bpp\s+—/);
  assert.match(fake.lines()[0] ?? "", /\bout\s+0\b/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a server that does not answer at all,
 *
 * WHEN session_start fires, a request goes out, and the first probe wait elapses,
 *
 * THEN the footer stays mounted optimistically, AND nothing is injected or polled while the identity is unknown.
 */
test("an unreachable server stays unknown: mounted, uninjected, unpolled", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: UNREACHABLE });
  await world.fire("session_start", {}, fake.ctx);
  assert.deepEqual(fake.footerCalls, ["factory"]);
  await flush();
  const returned = await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  assert.equal(returned, undefined);
  await world.clock.tick(1000);
  assert.equal(
    world.calls.some((url) => url.includes("/slots") || url.includes("/metrics")),
    false,
  );
  const propsBefore = world.calls.filter((url) => url.endsWith("/props")).length;
  await world.clock.tick(1000);
  assert.equal(world.calls.filter((url) => url.endsWith("/props")).length, propsBefore + 1);
  assert.ok(fake.component());
});

/**
 * GIVEN a server whose /props carries no engine fields,
 *
 * WHEN the probe settles,
 *
 * THEN the footer is handed back, AND no request of any kind is tracked or polled against it.
 */
test("an unsupported engine hands the footer back and is left alone", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: UNSUPPORTED });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.equal(fake.component(), null);
  assert.ok(fake.footerCalls.includes("undefined"));
  const returned = await world.fire("before_provider_request", { payload: { model: "x", messages: [] } }, fake.ctx);
  assert.equal(returned, undefined);
  await world.clock.tick(3000);
  assert.deepEqual(
    world.calls.filter((url) => url.startsWith(UNSUPPORTED)),
    [`${UNSUPPORTED}/props`],
  );
  await world.commands.get("steel-ui")?.handler("", fake.ctx);
  assert.ok(fake.notes.at(-1)?.includes("not on a supported engine"));
});

/**
 * GIVEN a mounted footer whose engine then settles unsupported,
 *
 * WHEN the captured component renders once more,
 *
 * THEN it draws only the base line with an unknown used figure, AND dispose unsubscribes the branch listener.
 */
test("a stale component renders the no-view base line after hand-back", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: UNSUPPORTED });
  await world.fire("session_start", {}, fake.ctx);
  const component = fake.component();
  assert.ok(component);
  await flush();
  assert.equal(fake.component(), null);
  const lines = component.render(200);
  assert.equal(lines.length, 1);
  assert.equal(cols(lines[0] ?? ""), 200);
  assert.ok(lines[0]?.includes("262,144"));
  assert.ok(lines[0]?.includes("—"));
  component.invalidate();
  component.dispose?.();
  assert.equal(fake.unsubscribes(), 1);
});

/**
 * GIVEN a counted llama.cpp request,
 *
 * WHEN pi compacts the context (threshold, then a manual attempt that fails),
 *
 * THEN the compact cells lead while it runs and the bar follows the rewritten context afterwards.
 */
test("compaction leads the line while running and resets the bar after", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 198000 } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /compact\s+threshold\s+before\s+198k/);
  assert.ok(fake.lines()[1]?.includes("198,000"));
  await world.clock.tick(1000);
  assert.ok((fake.lines()[0] ?? "").includes("1.0s"));
  await world.fire("session_compact", {}, fake.ctx);
  assert.doesNotMatch(fake.lines()[0] ?? "", /compact\s/);
  assert.ok(fake.lines()[1]?.includes("9,200"));
  await world.fire("session_before_compact", { reason: "manual", preparation: { tokensBefore: 120000 } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /compact\s+manual/);
  await world.fire("session_compact_failed", {}, fake.ctx);
  assert.doesNotMatch(fake.lines()[0] ?? "", /compact\s/);
  assert.ok(fake.lines()[1]?.includes("9,200"));
});

/**
 * GIVEN a session with one counted llama.cpp request,
 *
 * WHEN a background (non-TUI) context fires every lifecycle event,
 *
 * THEN the counter, the rendered cwd and the fetch log are all untouched.
 */
test("a background session cannot drive the footer", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire("agent_end", {}, fake.ctx);
  const callsBefore = world.calls.length;

  const bg = world.makeCtx({ mode: "print", cwd: "/home/dev/subagent" });
  await world.fire("session_start", {}, bg.ctx);
  const returned = await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, bg.ctx);
  assert.equal(returned, undefined);
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 900, cache: 0, processed: 450 } } },
    bg.ctx,
  );
  await world.fire("agent_end", {}, bg.ctx);

  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
  assert.equal(fake.lines().join("\n").includes("/home/dev/subagent"), false);
  assert.equal(world.calls.length, callsBefore);
});

/**
 * GIVEN the bound ctx invalidated by pi (every read throws),
 *
 * WHEN the footer renders on its timer,
 *
 * THEN it draws a fallback line instead of throwing.
 */
test("an invalidated ctx leaves the line instead of killing it", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("model_select", {}, fake.ctx);
  const raw = fake.ctx as unknown as Record<string, unknown>;
  const saved = { cwd: raw.cwd, mode: raw.mode, sessionManager: raw.sessionManager, model: raw.model };
  for (const name of Object.keys(saved)) {
    Object.defineProperty(fake.ctx, name, {
      configurable: true,
      get() {
        throw new Error("this ctx is stale");
      },
    });
  }
  let lines: string[] = [];
  assert.doesNotThrow(() => {
    lines = fake.lines(120);
  });
  assert.ok(lines.length >= 1);
  for (const [name, value] of Object.entries(saved)) {
    delete raw[name];
    raw[name] = value;
  }
});

/**
 * GIVEN speeds measured on one llama.cpp origin,
 *
 * WHEN the model switches to a second origin,
 *
 * THEN nothing measured on the first machine leaks into the cells.
 */
test("model_select resets the counter and speeds", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire(
    "provider_stream_event",
    {
      data: {
        choices: [{ delta: { content: "hi" } }],
        timings: { prompt_n: 6000, prompt_per_second: 712.5, predicted_n: 120, predicted_per_second: 57.5 },
      },
    },
    fake.ctx,
  );
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines().join("\n"), /\bpp\s+713\b/);

  const raw = fake.ctx as unknown as { model: { baseUrl: string } };
  raw.model = { ...raw.model, baseUrl: `${LLAMA2}/v1` };
  await world.fire("model_select", {}, fake.ctx);
  await flush();
  const text = fake.lines().join("\n");
  assert.match(text, /\bpp\s+—/);
  assert.ok(text.includes("#0"));
  assert.equal(text.includes("713"), false);
});

/**
 * GIVEN a fresh llama.cpp session,
 *
 * WHEN /steel-ui runs bare, with info, and with reset after a counted request,
 *
 * THEN the notices report dashes not zeros, explain the line, AND reset zeroes the counter.
 */
test("/steel-ui bare, info and reset report and reset", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const command = world.commands.get("steel-ui");
  assert.ok(command);

  await command.handler("", fake.ctx);
  const bare = fake.notes.at(-1) ?? "";
  assert.ok(bare.includes("0 requests"));
  assert.ok(bare.includes("— pp"));
  assert.ok(bare.includes("— tg"));
  assert.ok(bare.includes("engine llama.cpp"));
  assert.ok(bare.includes("local:4001"));

  await command.handler("info", fake.ctx);
  const info = fake.notes.at(-1) ?? "";
  assert.ok(info.startsWith("\x1b[0m"));
  assert.ok(info.includes("compaction, while it runs"));
  assert.ok(info.includes("throughput"));
  assert.ok(info.includes("markers"));

  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire("agent_end", {}, fake.ctx);
  await command.handler("reset", fake.ctx);
  assert.ok(fake.notes.at(-1)?.includes("cleared"));
  await command.handler("", fake.ctx);
  assert.ok(fake.notes.at(-1)?.includes("0 requests"));
});

/**
 * GIVEN the registered /steel-ui command,
 *
 * WHEN argument completions are asked,
 *
 * THEN info and reset complete by prefix and anything else completes nothing.
 */
test("/steel-ui completions filter info and reset", () => {
  const world = makeWorld();
  const command = world.commands.get("steel-ui");
  assert.ok(command);
  assert.deepEqual(command.getArgumentCompletions?.("i"), [{ value: "info", label: "info" }]);
  assert.deepEqual(command.getArgumentCompletions?.(""), [
    { value: "info", label: "info" },
    { value: "reset", label: "reset" },
  ]);
  assert.equal(command.getArgumentCompletions?.("x"), null);
});

/**
 * GIVEN a running request on a manual clock,
 *
 * WHEN the session shuts down,
 *
 * THEN the footer is handed back, AND advancing the clock produces no fetches or renders.
 */
test("session_shutdown hands back and stops the timers", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await flush();
  await world.fire("session_shutdown", {}, fake.ctx);
  assert.equal(fake.component(), null);
  assert.equal(fake.footerCalls.at(-1), "undefined");
  const callsBefore = world.calls.length;
  const rendersBefore = fake.renders();
  await world.clock.tick(3000);
  assert.equal(world.calls.length, callsBefore);
  assert.equal(fake.renders(), rendersBefore);
});

/**
 * GIVEN session entries pi recorded (usage, assistant message, compaction),
 *
 * WHEN more entries append and the leaf moves,
 *
 * THEN the session cells follow the new totals, AND entries without usage count nothing.
 */
test("session totals follow appended entries", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.ok((fake.lines()[0] ?? "").includes("↑12k"));
  fake.entries.push({
    type: "message",
    message: { role: "assistant", usage: { input: 800, output: 60, cacheRead: 200 } },
  });
  fake.entries.push({ type: "message", message: { role: "user", content: "hi" } });
  fake.setLeaf("l2");
  assert.ok((fake.lines()[0] ?? "").includes("↑13k"));
  fake.entries.push({ type: "compaction", usage: { input: 1000, output: 10, cacheRead: 0 } });
  fake.setLeaf("l3");
  assert.ok((fake.lines()[0] ?? "").includes("↑14k"));
});

/**
 * GIVEN a context whose usage estimate is unavailable throughout,
 *
 * WHEN the footer renders idle and a request goes out and ends,
 *
 * THEN the used figure is the placeholder, the total still comes from the model, AND the request counts.
 */
test("without pi's usage estimate the used figure is a placeholder", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  fake.setContextUsage(undefined);
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const lines = fake.lines(200);
  assert.match(lines[0] ?? "", /\bfp\s+—/);
  assert.ok(lines[1]?.includes("262,144"));
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
});

/**
 * GIVEN other extensions' status texts with control characters,
 *
 * WHEN the footer renders,
 *
 * THEN they appear sanitised on their own line above the metrics.
 */
test("extension statuses render sanitised above the metrics", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  fake.setStatuses(new Map([["ext", "hello\r\nworld\tagain  spaced"]]));
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const lines = fake.lines(200);
  assert.equal(lines.length, 3);
  assert.equal(lines[0], "hello world again spaced");
});

/**
 * GIVEN HOME set above the working directory,
 *
 * WHEN the footer renders,
 *
 * THEN the path is ~-shortened in the base line.
 */
test("the cwd is home-shortened", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  const savedHome = process.env.HOME;
  process.env.HOME = "/home/dev";
  try {
    await world.fire("session_start", {}, fake.ctx);
    await flush();
    const base = fake.lines(200)[1] ?? "";
    assert.ok(base.includes("~/src"), base);
    assert.equal(base.includes("/home/dev/src"), false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

/**
 * GIVEN thinking levels off and a non-reasoning model,
 *
 * WHEN the footer renders,
 *
 * THEN "thinking off" shows for the former, AND no thinking label for the latter.
 */
test("thinking labels follow the level and reasoning support", async () => {
  const world = makeWorld();
  const off = world.makeCtx({ thinkingLevel: "off" });
  await world.fire("session_start", {}, off.ctx);
  await flush();
  assert.ok((off.lines(200)[1] ?? "").includes("thinking off"));

  const plain = world.makeCtx({ reasoning: false });
  await world.fire("session_start", {}, plain.ctx);
  await flush();
  const base = plain.lines(200)[1] ?? "";
  assert.equal(base.includes("•"), false);
  assert.equal(base.includes("thinking"), false);
});

/**
 * GIVEN a request payload without a model field,
 *
 * WHEN slots are polled,
 *
 * THEN the model query falls back to the session model's id.
 */
test("the slots query falls back to the model id", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { messages: [] } }, fake.ctx);
  await world.clock.tick(1000);
  assert.ok(world.calls.some((url) => url.startsWith(`${LLAMA}/slots?model=qwen`)));
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN stream events arriving before any request, and a reasoning delta during one,
 *
 * WHEN they are observed,
 *
 * THEN the early ones are ignored without throwing, AND the reasoning delta records time to first token.
 */
test("stream events before a request are ignored; reasoning deltas count as first token", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("provider_stream_event", { data: null }, fake.ctx);
  await world.fire("provider_stream_event", { data: "text" }, fake.ctx);
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 10, cache: 0, processed: 5 } } },
    fake.ctx,
  );
  assert.match(fake.lines()[0] ?? "", /\bfp\s+—/);

  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.clock.tick(500);
  await world.fire(
    "provider_stream_event",
    { data: { choices: [{ delta: { reasoning_content: "thinking" } }] } },
    fake.ctx,
  );
  const line = fake.lines()[0] ?? "";
  assert.match(line, /\btt\s+\d/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a busy slot whose counters go down between polls (the slot moved to another task),
 *
 * WHEN the next poll lands,
 *
 * THEN the running request's counters restart from the slot's new task.
 */
test("falling slot counters restart the running request's progress", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  world.setSlot(LLAMA, { processed: 3000, decoded: 40, cache: 1000, processing: true });
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bev\s+3\.0k/);
  world.setSlot(LLAMA, { processed: 100, decoded: 2, cache: 1000, processing: true });
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bev\s+100\b/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a print-mode context,
 *
 * WHEN every lifecycle event fires against it,
 *
 * THEN no footer is mounted and no fetch goes out.
 */
test("every lifecycle event ignores a print-mode context", async () => {
  const world = makeWorld();
  const bg = world.makeCtx({ mode: "print" });
  await world.fire("session_start", {}, bg.ctx);
  await world.fire("model_select", {}, bg.ctx);
  assert.equal(await world.fire("before_provider_request", { payload: { model: "qwen" } }, bg.ctx), undefined);
  await world.fire(
    "provider_stream_event",
    { data: { prompt_progress: { total: 10, cache: 0, processed: 5 } } },
    bg.ctx,
  );
  await world.fire("agent_end", {}, bg.ctx);
  await world.fire("session_before_compact", { reason: "manual", preparation: { tokensBefore: 10 } }, bg.ctx);
  await world.fire("session_compact", {}, bg.ctx);
  await world.fire("session_compact_failed", {}, bg.ctx);
  await world.fire("session_shutdown", {}, bg.ctx);
  await flush();
  assert.deepEqual(bg.footerCalls, []);
  assert.equal(world.calls.length, 0);
});

/**
 * GIVEN a ctx invalidated while its probe is still in flight,
 *
 * WHEN the probe settles,
 *
 * THEN the settle path paints instead of mounting and nothing throws.
 */
test("a ctx invalidated mid-probe settles to a paint, not a mount", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  const raw = fake.ctx as unknown as Record<string, unknown>;
  const savedCwd = raw.cwd;
  Object.defineProperty(fake.ctx, "cwd", {
    configurable: true,
    get() {
      throw new Error("stale");
    },
  });
  await flush();
  assert.ok(fake.renders() >= 1);
  delete raw.cwd;
  raw.cwd = savedCwd;
});

/**
 * GIVEN a bare fake pi,
 *
 * WHEN the default export wires the extension with no options,
 *
 * THEN the lifecycle handlers and the /steel-ui command are registered.
 */
test("the default export registers handlers and command", () => {
  const handlers = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const pi = {
    on: (event: string, handler: unknown) => handlers.set(event, handler),
    registerCommand: (name: string, def: unknown) => commands.set(name, def),
  } as unknown as ExtensionAPI;
  steelUi(pi);
  for (const event of [
    "session_start",
    "model_select",
    "before_provider_request",
    "provider_stream_event",
    "agent_end",
    "session_before_compact",
    "session_compact",
    "session_compact_failed",
    "session_shutdown",
  ]) {
    assert.ok(handlers.has(event), event);
  }
  assert.ok(commands.has("steel-ui"));
});

/**
 * GIVEN an unreachable origin whose identity is still unknown,
 *
 * WHEN /steel-ui runs bare,
 *
 * THEN the notice names the engine as detecting.
 */
test("bare /steel-ui says detecting while the engine is unknown", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: UNREACHABLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.commands.get("steel-ui")?.handler("", fake.ctx);
  assert.ok(fake.notes.at(-1)?.includes("engine detecting"));
});

/**
 * GIVEN entries of every usage-carrying kind plus a usage-less entry,
 *
 * WHEN the footer renders after a leaf move,
 *
 * THEN the session totals include toolResult, compaction and branch_summary usage and skip the empty entry.
 */
test("session totals include every usage-carrying entry kind", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  fake.entries.push({ type: "usage" });
  fake.entries.push({
    type: "message",
    message: { role: "toolResult", usage: { input: 800, output: 2, cacheRead: 3 } },
  });
  fake.entries.push({ type: "branch_summary", usage: { input: 50, output: 1, cacheRead: 0 } });
  fake.setLeaf("l2");
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const line = fake.lines()[0] ?? "";
  assert.ok(line.includes("↑13k"), line);
  assert.ok(line.includes("↓343"), line);
});

/**
 * GIVEN a model declaring contextWindow 0 while pi's usage reports 131072,
 *
 * WHEN the footer renders idle,
 *
 * THEN the total comes from pi's usage figure.
 */
test("the bar total falls back to pi's usage context window", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  const raw = fake.ctx as unknown as { model: { contextWindow: number }; getContextUsage: () => unknown };
  raw.model = { ...raw.model, contextWindow: 0 };
  raw.getContextUsage = () => ({ tokens: 9200, contextWindow: 131072, percent: 7 });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.ok((fake.lines(200)[1] ?? "").includes("131,072"));
});

/**
 * GIVEN a session with no usage entries and a request in flight before any progress,
 *
 * WHEN the footer renders,
 *
 * THEN pi's context estimate is not counted as held yet.
 */
test("the held band stays empty on the first request of a session", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  fake.entries.length = 0;
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  const base = fake.lines(200)[1] ?? "";
  assert.equal(base.includes("9,200"), false);
  assert.ok(base.includes("262,144"));
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a counted request whose context pi estimated at its start,
 *
 * WHEN the leaf moves and pi's usage estimate disappears,
 *
 * THEN the idle bar falls back to the finished request's base figure.
 */
test("the idle bar falls back to the last request's base", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire("agent_end", {}, fake.ctx);
  fake.setContextUsage(undefined);
  fake.setLeaf("l2");
  assert.ok((fake.lines(200)[1] ?? "").includes("9,200"));
});

/**
 * GIVEN /slots answering an empty list,
 *
 * WHEN polls tick during a request,
 *
 * THEN no slot is read and the request is not ended early.
 */
test("an empty slots answer reads nothing and ends nothing", async () => {
  const world = makeWorld();
  world.setSlotsEmpty(LLAMA);
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+—/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
});

/**
 * GIVEN a processing slot that omits its cache counter,
 *
 * WHEN a poll ticks,
 *
 * THEN the processed counter still lands in the ev cell.
 */
test("a slot without a cache counter still reports progress", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  world.setSlot(LLAMA, { processed: 3000, decoded: 0, processing: true });
  await world.clock.tick(1000);
  assert.match(fake.lines()[0] ?? "", /\bev\s+3\.0k/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN HOME and USERPROFILE both unset,
 *
 * WHEN the footer renders,
 *
 * THEN the working directory prints unchanged.
 */
test("without a home the cwd prints unchanged", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  delete process.env.HOME;
  delete process.env.USERPROFILE;
  try {
    await world.fire("session_start", {}, fake.ctx);
    await flush();
    assert.ok((fake.lines(200)[1] ?? "").includes("/home/dev/src"));
  } finally {
    if (savedHome !== undefined) process.env.HOME = savedHome;
    if (savedProfile !== undefined) process.env.USERPROFILE = savedProfile;
  }
});

/**
 * GIVEN the working directory exactly equal to HOME,
 *
 * WHEN the footer renders,
 *
 * THEN the path shortens to a bare ~.
 */
test("the home directory itself shortens to ~", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ cwd: "/home/dev/src" });
  const savedHome = process.env.HOME;
  process.env.HOME = "/home/dev/src";
  try {
    await world.fire("session_start", {}, fake.ctx);
    await flush();
    const base = fake.lines(200)[1] ?? "";
    assert.ok(base.startsWith("~"), base);
    assert.equal(base.includes("/home/dev/src"), false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

/**
 * GIVEN a reasoning model with no thinking level set,
 *
 * WHEN the footer renders,
 *
 * THEN it reads thinking off.
 */
test("an unset thinking level reads as thinking off", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  (fake.ctx as unknown as { thinkingLevel?: string }).thinkingLevel = undefined;
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.ok((fake.lines(200)[1] ?? "").includes("thinking off"));
});

/**
 * GIVEN a model whose baseUrl is not a URL,
 *
 * WHEN session_start and a request fire,
 *
 * THEN no footer is mounted, the request is untracked, and nothing is fetched.
 */
test("a model without a usable baseUrl mounts nothing and tracks nothing", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  const raw = fake.ctx as unknown as { model: { baseUrl: string } };
  raw.model = { ...raw.model, baseUrl: "not-a-url" };
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  assert.deepEqual(fake.footerCalls, ["undefined"]);
  assert.equal(await world.fire("before_provider_request", { payload: { model: "qwen" } }, fake.ctx), undefined);
  await world.clock.tick(2000);
  assert.equal(world.calls.length, 0);
});

/**
 * GIVEN a running compaction replaced by a second one, then a model switch,
 *
 * WHEN the clock ticks on,
 *
 * THEN the second compaction shows while it runs, AND the switch clears the indicator for good.
 */
test("a second compaction replaces the first; model_select clears it", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 198000 } }, fake.ctx);
  await world.clock.tick(1000);
  await world.fire("session_before_compact", { reason: "manual", preparation: { tokensBefore: 120000 } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /compact\s+manual/);
  assert.ok((fake.lines(200)[1] ?? "").includes("120,000"));
  await world.fire("model_select", {}, fake.ctx);
  assert.doesNotMatch(fake.lines()[0] ?? "", /compact\s/);
  await world.clock.tick(2000);
  assert.doesNotMatch(fake.lines()[0] ?? "", /compact\s/);
});

/**
 * GIVEN a request whose first delta is empty and whose second carries content,
 *
 * WHEN both stream events fire,
 *
 * THEN ttft stays blank after the empty delta and is measured at the content one.
 */
test("an empty first delta does not count as the first token", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.clock.tick(400);
  await world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "" } }] } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /\btt\s+—/);
  await world.clock.tick(300);
  await world.fire("provider_stream_event", { data: { choices: [{ delta: { content: "hi" } }] } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /\btt\s+700ms/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a bare state with no injected logger, a model-less ctx, a print ctx, and a model with only a baseUrl,
 *
 * WHEN it tracks, starts a request against a gated /slots, and finishes,
 *
 * THEN fallbacks engage (instance ?, window 0), one poll runs at a time, AND counters and the zero total read back.
 */
test("bare state: defaults, model fallbacks, one poll at a time", async () => {
  const clock = new ManualClock();
  const calls: string[] = [];
  const gate = deferred<Response>();
  let slotsCalls = 0;
  const fetchImpl = (async (input: string) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/props")) return new Response(JSON.stringify({ role: "router" }), { status: 200 });
    if (url.includes("/slots")) {
      slotsCalls += 1;
      return slotsCalls === 1 ? gate.promise : new Response("[]", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const state = createFooterState({
    fetch: fetchImpl,
    now: clock.now,
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    readTextFile: async () => {
      throw new Error("none");
    },
  });
  const world = makeWorld();
  const printFake = world.makeCtx({ mode: "print" });
  const noModelFake = world.makeCtx();
  (noModelFake.ctx as unknown as { model?: unknown }).model = undefined;
  state.trackModel(noModelFake.ctx, () => {});
  assert.equal(state.root(), undefined);
  assert.equal(state.modelNCtx(), 0);
  assert.equal(state.engineOfModel(), undefined);
  state.trackModel(printFake.ctx, () => {});
  assert.equal(state.root(), undefined);
  mountFooter(state, printFake.ctx);
  assert.deepEqual(printFake.footerCalls, []);
  assert.equal(state.startRequest({}, noModelFake.ctx), undefined);

  const fake = world.makeCtx();
  fake.setContextUsage({ tokens: 5, contextWindow: 0, percent: 0 });
  (fake.ctx as unknown as { model: unknown }).model = { baseUrl: `${LLAMA}/v1` };
  state.trackModel(fake.ctx, () => {});
  assert.equal(state.root(), LLAMA);
  assert.equal(state.modelNCtx(), 0);
  assert.equal(state.startRequest({}, fake.ctx), undefined);
  await flush();
  assert.equal(state.engineOfModel(), "llama.cpp");
  await clock.tick(1000);
  await clock.tick(1000);
  assert.equal(slotsCalls, 1);
  gate.resolve(
    new Response(JSON.stringify([{ id: 0, is_processing: false }]), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  await flush();
  assert.ok(
    calls.some((url) => url.includes("model=%3F")),
    calls.join(" "),
  );
  state.finishRequest();
  assert.equal(state.requestCount(), 1);
  state.shutdown();
  const view = state.view();
  assert.ok(view);
  assert.equal(view.total, 0);
});

/**
 * GIVEN a llama.cpp server answering 501 for /metrics,
 *
 * WHEN a request goes out and polls tick,
 *
 * THEN no server cells appear on the metrics line.
 */
test("a server without /metrics shows no server cells", async () => {
  const world = makeWorld();
  world.setMetricsOff(LLAMA);
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await flush();
  await world.clock.tick(2000);
  assert.doesNotMatch(fake.lines()[0] ?? "", /\bbd\b/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN /slots answering 500,
 *
 * WHEN polls tick during a request,
 *
 * THEN the request reads nothing from the slot and still counts at agent_end.
 */
test("failing slots polls read nothing but lose nothing", async () => {
  const world = makeWorld();
  world.setSlotsFail(LLAMA);
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+—/);
  await world.fire("agent_end", {}, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
});

/**
 * GIVEN a slot seen busy only decoding (nothing processed), then idle,
 *
 * WHEN two idle polls land,
 *
 * THEN the request is counted without waiting for agent_end.
 */
test("a decode-only request ends on idle polls", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  world.setSlot(LLAMA, { processed: 0, decoded: 50, cache: 0, processing: true });
  await world.clock.tick(1000);
  world.setSlot(LLAMA, { processed: 0, decoded: 50, cache: 0, processing: false });
  await world.clock.tick(2000);
  assert.match(fake.lines()[0] ?? "", /#1(?=\s|$|│)/);
});

/**
 * GIVEN a prompt_progress chunk carrying only the prompt total,
 *
 * WHEN the footer renders,
 *
 * THEN the prompt is anchored with zero evaluated and zero reused.
 */
test("a bare progress chunk anchors the prompt at zero", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire("provider_stream_event", { data: { prompt_progress: { total: 10000 } } }, fake.ctx);
  assert.match(fake.lines()[0] ?? "", /\bfp\s+10k\b/);
  assert.match(fake.lines()[0] ?? "", /\bpf\s+0\.00%/);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN measured stream timings on a counted request,
 *
 * WHEN /steel-ui runs bare,
 *
 * THEN the notice prints the measured pp and tg speeds.
 */
test("bare /steel-ui prints measured speeds", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.fire(
    "provider_stream_event",
    {
      data: {
        choices: [{ delta: { content: "hi" } }],
        timings: { prompt_n: 6000, prompt_per_second: 712.5, predicted_n: 120, predicted_per_second: 57.5 },
      },
    },
    fake.ctx,
  );
  await world.commands.get("steel-ui")?.handler("", fake.ctx);
  const note = fake.notes.at(-1) ?? "";
  assert.ok(note.includes("713 pp"), note);
  assert.ok(note.includes("58 tg t/s"), note);
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN session usage entries but no pi context estimate when the request goes out,
 *
 * WHEN /steel-ui runs bare mid-request,
 *
 * THEN the bar percentage reads 0.00% for the unknown used figure.
 */
test("bare /steel-ui reads a null used figure as 0%", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  fake.setContextUsage(undefined);
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "qwen", messages: [] } }, fake.ctx);
  await world.commands.get("steel-ui")?.handler("", fake.ctx);
  assert.ok((fake.notes.at(-1) ?? "").includes("bar 0.00%"), fake.notes.at(-1) ?? "");
  await world.fire("agent_end", {}, fake.ctx);
});

/**
 * GIVEN a compaction in flight,
 *
 * WHEN the session shuts down and the clock ticks,
 *
 * THEN the compaction timer produces no further renders.
 */
test("shutdown during compaction stops its timer", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("session_before_compact", { reason: "manual", preparation: { tokensBefore: 50000 } }, fake.ctx);
  await world.fire("session_shutdown", {}, fake.ctx);
  const renders = fake.renders();
  await world.clock.tick(3000);
  assert.equal(fake.renders(), renders);
});

/**
 * GIVEN a mounted llama.cpp footer,
 *
 * WHEN it renders at a cramped width,
 *
 * THEN it still returns its lines without throwing.
 */
test("the footer renders at a cramped width", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  const lines = fake.lines(12);
  assert.ok(lines.length >= 1);
  assert.ok(lines.length <= 2);
});

/**
 * GIVEN STEEL_UI_DEBUG=1 in the environment and no injected logger,
 *
 * WHEN a probe settles,
 *
 * THEN the default logger writes the settle line to stderr.
 */
test("the default debug logger writes to stderr when enabled", async () => {
  const world = makeWorld();
  const fake = world.makeCtx();
  const written: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const handlers = new Map<string, Handler>();
    const pi = {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerCommand: () => {},
    } as unknown as ExtensionAPI;
    createSteelUiExtension(pi, {
      fetch: (async () => new Response(JSON.stringify({ role: "router" }), { status: 200 })) as typeof fetch,
      env: { STEEL_UI_DEBUG: "1" },
      now: world.clock.now,
      setTimeout: world.clock.setTimeout,
      setInterval: world.clock.setInterval,
      clearInterval: world.clock.clearInterval,
      readTextFile: async () => {
        throw new Error("none");
      },
    });
    await handlers.get("session_start")?.({} as never, fake.ctx);
    await flush();
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.ok(
    written.some((line) => line.includes("steel-ui: ") && line.includes("engine=llama.cpp")),
    written.join(""),
  );
});

/**
 * GIVEN a crucible request whose stream carries timings only on the final chunk,
 *
 * WHEN that chunk lands and the request ends,
 *
 * THEN pp, tg and the per-request speculation rate show from the terminal timings.
 */
test("crucible's terminal stream timings land pp and tg at request end", async () => {
  const world = makeWorld();
  const fake = world.makeCtx({ origin: CRUCIBLE });
  await world.fire("session_start", {}, fake.ctx);
  await flush();
  await world.fire("before_provider_request", { payload: { model: "model-a", messages: [] } }, fake.ctx);
  await world.fire(
    "provider_stream_event",
    {
      data: {
        choices: [{ delta: { content: "hi" } }],
        timings: {
          cache_n: 13,
          prompt_n: 600,
          prompt_per_second: 312.5,
          predicted_n: 48,
          predicted_per_second: 140.7,
          draft_n: 16,
          draft_n_accepted: 9,
          draft_rounds: 8,
        },
        usage: { prompt_tokens: 613 },
      },
    },
    fake.ctx,
  );
  await world.fire("agent_end", {}, fake.ctx);
  const line = fake.lines().join("\n");
  assert.match(line, /\bpp\s+313\b/);
  assert.match(line, /\btg\s+141\b/);
  assert.match(line, /\bsc\s+56%/);
});
