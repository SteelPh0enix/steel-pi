import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { activeBands, heldOf, hold, numbers, phaseOf, prefillTarget, TRUST_PP } from "./derive.ts";
import type { Facts } from "./layout.ts";
import { createServerClient, keyOf, pickSlot, type ServerClient, serverRoot, shortHost } from "./server.ts";
import type { Compaction, EngineKind, Nums, Req, Timings } from "./types.ts";

/** `/slots` is dear: it posts a task to the server queue and answers with the whole prompt and answer detokenized
 * (~1.8 MB at a 57k context, measured). The stream carries what happens to *this* request, so it only needs to
 * say whether the slot is busy and how big it is. */
export const POLL_MS = 1000;

/** How often `/metrics` is scraped for a running request. */
export const METRICS_EVERY_MS = 2000;

/** Repaint at most this often: `timings_per_token` means one stream event per generated token. */
export const RENDER_MIN_MS = 200;

/** Dependencies of `createFooterState`; every field defaults to the real thing. */
export interface SteelUiDeps {
  /** Directory holding `models.json`; defaults to `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
  agentDir?: string;
  /** Environment for API key expansion; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Fetch implementation used for probes and polls; defaults to global `fetch`. */
  fetch?: typeof fetch;
  /** File reader used for `models.json`; defaults to Node's `readFile`. */
  readTextFile?: (path: string) => Promise<string>;
  /** Command runner used for `!command` API keys; defaults to `execSync`. */
  runCommand?: (command: string) => string;
  /** Debug logger; defaults to silence. */
  debug?: (message: string) => void;
  /** Clock; defaults to `Date.now`. */
  now?: () => number;
  /** Timer for probe retries (handed to the server client); defaults to global `setTimeout`. */
  setTimeout?: typeof setTimeout;
  /** Interval used for slots polling and compaction ticks; defaults to global `setInterval`. */
  setInterval?: typeof setInterval;
  /** Interval canceller; defaults to global `clearInterval`. */
  clearInterval?: typeof clearInterval;
  /** Server client to use; defaults to one built from the other deps. */
  serverClient?: ServerClient;
}

/** What the footer renders from, and what pi's events drive. */
export interface FooterState {
  /** Remember `ctx` as the bound context (footer renders read it through `ctxSafe`). */
  bindContext(ctx: ExtensionContext): void;
  /** The bound context, or nothing when pi has invalidated it. */
  ctxSafe(): ExtensionContext | undefined;
  /** Remember the mounted TUI, so paints reach it. */
  setTui(tui: TUI): void;
  /** Remember the width the footer last filled, so printed text breaks where the footer does. */
  setWidth(width: number): void;
  /** Columns the footer last filled. */
  width(): number;
  /** Server root of the model pi is on. */
  root(): string | undefined;
  /** Context window of the model pi is on. */
  modelNCtx(): number;
  /** Settled engine of the current model: a kind, `null` when unsupported, `undefined` while unknown. */
  engineOfModel(): EngineKind | null | undefined;
  /** Whether the current model's server is (or may yet turn out to be) supported. */
  modelSupported(): boolean;
  /** Adopt the model `ctx` is on and start probing its server; `onSettled` fires when the answer lands. */
  trackModel(ctx: ExtensionContext, onSettled: () => void): void;
  /** Zero the counters and forget the running and last requests (settled engine answers persist). */
  resetAll(): void;
  /** Mark a compaction as running; the bar holds at the context being rewritten. */
  beginCompaction(info: { reason: Compaction["reason"]; tokensBefore: number }): void;
  /** Mark the compaction over; a successful one also drops the request that led to it. */
  endCompaction(succeeded: boolean): void;
  /** Begin tracking the outgoing request; returns the payload to send, with timings asked for when the engine takes them. */
  startRequest(payload: Record<string, unknown>, ctx: ExtensionContext): Record<string, unknown> | undefined;
  /** Fold one provider stream event into the running request. */
  observeStream(data: unknown): void;
  /** Close off the running request, counting it if it has not been counted. */
  finishRequest(): void;
  /** Stop the slots poll interval. */
  stopPolling(): void;
  /** Session shutdown: stop everything and forget the running request. */
  shutdown(): void;
  /** Ask the mounted TUI to re-render; throttled to 200ms unless `throttled` is false. */
  paint(throttled?: boolean): void;
  /** Requests counted since the last reset. */
  requestCount(): number;
  /** What the footer shows right now, or `undefined` when the model's server is not supported. */
  view():
    | { facts: Facts; used: number | null; evaluating: number; pending: number; generating: number; total: number }
    | undefined;
  /** Working directory, `~`-shortened. */
  cwdOf(): string;
  /** Model id of the bound context. */
  modelOf(): string | undefined;
  /** Thinking level label of the bound context. */
  thinkingOf(): string | null;
}

type Totals = {
  input: number;
  output: number;
  cacheRead: number;
  hasUsage: boolean;
  context: { tokens: number | null; contextWindow: number } | undefined;
};

/**
 * Whether this is the pi in the terminal. Extensions load into every session pi makes, including the in-memory
 * ones another extension runs a subagent in, and those share this module — so they are passed over entirely.
 */
export function isInteractive(ctx: ExtensionContext): boolean {
  return ctx.mode === "tui";
}

/**
 * Creates the request state: the polled slot, the scraped metrics and the stream's timings turned into the
 * numbers the footer shows, with the last speeds the server reported standing in between. All mutable state
 * lives in the returned closure.
 */
export function createFooterState(deps: SteelUiDeps = {}): FooterState {
  const client = deps.serverClient ?? createServerClient(deps);
  const debug = deps.debug ?? (() => {});
  const now = deps.now ?? Date.now;
  const setIntervalImpl = deps.setInterval ?? setInterval;
  const clearIntervalImpl = deps.clearInterval ?? clearInterval;

  let boundCtx: ExtensionContext | undefined;
  let tui: TUI | undefined;
  let modelRoot: string | undefined;
  let modelNCtxStored = 0;
  let widthStored = 0;

  let req: Req | undefined;
  let last: Req | undefined;
  /** Requests counted since the last reset; pi's own usage entries carry the token totals. */
  let reqCount = 0;
  let idlePolls = 0;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  /** The numbers of the request that ended last, frozen: a new request holds them until it measures its own. */
  let settledNums: Nums | undefined;
  /** KV tokens the latest Crucible scrape saw materialized, for the running request. */
  let kvNow: number | undefined;
  /** KV tokens at generation start (the prompt materialized): the baseline `out` and the `pp` estimate grow from. */
  let kvBase: number | undefined;
  let compacting: Compaction | undefined;
  let compactTimer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let painted = 0;
  let totalsCache: { key: string; value: Totals } | undefined;

  /**
   * The bound context, or nothing. pi invalidates a context as soon as its session is replaced, reloaded or
   * disposed — a background session does all three — and reading anything from an invalid one throws. The footer
   * renders on a timer, so it has to ask this way rather than touch the stored context directly.
   */
  function ctxSafe(): ExtensionContext | undefined {
    if (!boundCtx) return undefined;
    try {
      void boundCtx.cwd;
    } catch {
      boundCtx = undefined;
      return undefined;
    }
    return boundCtx;
  }

  /** Stream events come once per generated token, and /slots polls four times a second: a panel only needs a few. */
  function paint(throttled = true): void {
    const t = now();
    if (throttled && t - painted < RENDER_MIN_MS) return;
    painted = t;
    tui?.requestRender();
  }

  function stopPolling(): void {
    if (pollTimer) clearIntervalImpl(pollTimer);
    pollTimer = undefined;
    idlePolls = 0;
  }

  function finalize(r: Req): void {
    if (r.counted) return;
    r.counted = true;
    const n = numbers(r);
    settledNums = n;
    reqCount += 1;
    last = r;
    debug(
      `#${reqCount} prompt=${n.prompt} eval=${n.evalToks} reuse=${n.reuse} out=${n.out} pp=${Math.round(n.pp ?? 0)} tg=${Math.round(n.tg ?? 0)} ttft=${n.ttft}`,
    );
  }

  async function refreshMetrics(r: Req): Promise<void> {
    // Nothing is asked of a server whose engine has not settled as one that serves /metrics.
    if (!client.capsOf(r.root)?.metrics) return;
    const m = await client.scrapeMetrics(r.root, r.instance);
    if (!m) return;
    r.metrics = m;
    if (m.kvTokens !== undefined) {
      kvNow = m.kvTokens;
      if (kvBase === undefined && req?.firstToken !== undefined) kvBase = kvNow;
    }
    paint();
  }

  /**
   * One /slots at a time. It posts a task to the server queue and answers with the whole prompt detokenized, so a
   * server that is up to its neck in prefill answers it slowly, and queueing them up only makes every one of them
   * time out — which stops the panel moving entirely.
   */
  async function poll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      await pollOnce();
    } finally {
      polling = false;
    }
  }

  async function pollOnce(): Promise<void> {
    // Waiting for the probe is not waiting on the server: `/props` answers in 1.5 s at worst, and the request the bar
    // describes is normally long in flight by then.
    const r = req;
    const caps = r ? client.capsOf(r.root) : undefined;
    if (!r || !caps) return;
    const t0 = now();
    if (caps.metrics && t0 - (r.metricsAt ?? 0) >= METRICS_EVERY_MS) {
      r.metricsAt = t0;
      void refreshMetrics(r);
    }
    if (!caps.slots) return;
    const slots = (await client.fetchSlots(r.root, r.instance)) ?? [];
    const slot = pickSlot(slots); // nothing to read while the instance is loading or without --slots
    if (!slot) return;
    const t = now();
    const processed = slot.n_prompt_tokens_processed ?? 0;
    const decoded = slot.next_token?.[0]?.n_decoded ?? 0;

    // What the slot counts belongs to this request only while it is busy with it: until it takes the task it answers
    // with the previous one, and a task that ends clears its stats. Once it is busy, a counter that went down since
    // last poll means the slot moved to another task, so this one starts over instead of holding it.
    r.nCtx = slot.n_ctx ?? r.nCtx;
    r.slots = slots.length;
    r.slotId = slot.id;
    r.processing = slot.is_processing === true;
    if (r.processing) {
      if (r.raw && (processed < r.raw.processed || decoded < r.raw.decoded)) {
        r.processed = 0;
        r.decoded = 0;
        r.cached = 0;
      }
      r.raw = { processed, decoded };
      r.processed = Math.max(r.processed, processed);
      r.decoded = Math.max(r.decoded, decoded);
      r.cached = Math.max(r.cached, slot.n_prompt_tokens_cache ?? 0);
      r.cacheKnown = true;
    }
    r.busy ||= r.processing;

    // The server task ends before pi's agent loop does (tools follow), and is_processing drops between prefill
    // chunks, so only a lasting idle with work done means the request is over. A slot that has never been seen
    // busy is a queue or a loading model, not a finished request.
    idlePolls = r.processing ? 0 : idlePolls + 1;
    if (idlePolls >= 2 && r.busy && (r.processed > 0 || r.decoded > 0)) {
      r.ended = t;
      finalize(r);
    }
    debug(
      `total=${slot.n_prompt_tokens ?? 0} processed=${processed} cache=${slot.n_prompt_tokens_cache ?? 0} decoded=${decoded}`,
    );
    paint();
  }

  /**
   * What pi recorded for this session, plus its own estimate of the context. Both walk the whole session, so they
   * are taken once per leaf: entries are append-only, and every append moves the leaf.
   *
   * The walk is pi's own `getSessionStats()` arithmetic (usage entries, assistant and tool-result messages, and the
   * usage a compaction or branch summary carries); it has no equivalent on ExtensionContext, so if pi changes what
   * counts towards a session, this is what has to follow.
   */
  function sessionState(): Totals {
    const ctx = ctxSafe();
    const key = `${ctx?.sessionManager.getSessionId()}/${ctx?.sessionManager.getLeafId()}/${ctx?.model?.id}`;
    if (totalsCache?.key === key) return totalsCache.value;
    const totals = { input: 0, output: 0, cacheRead: 0, hasUsage: false };
    const add = (u: { input: number; output: number; cacheRead: number } | undefined): void => {
      if (!u) return;
      totals.input += u.input;
      totals.output += u.output;
      totals.cacheRead += u.cacheRead;
      totals.hasUsage = true;
    };
    for (const entry of ctx?.sessionManager.getEntries() ?? []) {
      if (entry.type === "usage") add(entry.usage);
      else if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult"))
        add(entry.message.usage);
      else if (entry.type === "compaction" || entry.type === "branch_summary") add(entry.usage);
    }
    const usage = ctx?.getContextUsage();
    const value: Totals = {
      ...totals,
      context: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : undefined,
    };
    totalsCache = { key, value };
    return value;
  }

  function finishRequest(): void {
    if (!req) return;
    req.ended ??= now();
    finalize(req);
  }

  return {
    bindContext: (ctx) => {
      boundCtx = ctx;
    },
    ctxSafe,
    setTui: (t) => {
      tui = t;
    },
    setWidth: (w) => {
      widthStored = w;
    },
    width: () => widthStored,
    root: () => modelRoot,
    modelNCtx: () => modelNCtxStored,
    engineOfModel: () => (modelRoot === undefined ? undefined : client.engineOf(modelRoot)),
    modelSupported: () => client.isSupported(modelRoot),
    trackModel: (ctx, onSettled) => {
      if (!isInteractive(ctx)) return;
      boundCtx = ctx;
      modelRoot = serverRoot(ctx.model?.baseUrl ?? "");
      modelNCtxStored = ctx.model?.contextWindow ?? 0;
      if (modelRoot) client.probeRoot(modelRoot, () => onSettled());
    },
    resetAll: () => {
      reqCount = 0;
      req = undefined;
      last = undefined;
      settledNums = undefined;
      kvNow = undefined;
      kvBase = undefined;
      compacting = undefined;
      if (compactTimer) clearIntervalImpl(compactTimer);
      compactTimer = undefined;
      client.clearShownMetrics();
    },
    beginCompaction: (info) => {
      stopPolling();
      compacting = { ...info, started: now() };
      if (compactTimer) clearIntervalImpl(compactTimer);
      compactTimer = setIntervalImpl(() => paint(false), 1000); // the elapsed time on the line has to move
      paint(false);
    },
    endCompaction: (succeeded) => {
      if (compactTimer) clearIntervalImpl(compactTimer);
      compactTimer = undefined;
      compacting = undefined;
      if (succeeded) {
        req = undefined;
        last = undefined;
        settledNums = undefined;
        stopPolling();
      }
      paint(false);
    },
    startRequest: (payload, ctx) => {
      if (!isInteractive(ctx)) return undefined;
      const root = serverRoot(ctx.model?.baseUrl ?? "");
      // A server that has settled as unsupported is never tracked: another provider's request never becomes ours.
      if (!root || !client.isSupported(root)) return undefined;
      boundCtx = ctx;
      // A tool call that finished faster than the idle detection still belongs to the session totals.
      finishRequest();
      req = {
        root,
        instance: String(payload.model ?? ctx.model?.id ?? "?"),
        processed: 0,
        cached: 0,
        decoded: 0,
        nCtx: ctx.model?.contextWindow ?? 0,
        slots: 0,
        processing: false,
        busy: false,
        cacheKnown: false,
        started: now(),
        base: ctx.getContextUsage()?.tokens ?? null,
        counted: false,
      };
      kvNow = undefined;
      kvBase = undefined;
      stopPolling();
      void refreshMetrics(req); // learns whether this server has --metrics at all
      pollTimer = setIntervalImpl(() => void poll(), POLL_MS);
      // `return_progress` makes the server post its own prefill progress (`prompt_progress`) into the stream once
      // per batch, which is the only exact figure for what it has to evaluate: `/slots` answers with the size of
      // the slot's whole KV, cached prefix and generated tokens included, so it cannot say how big this prompt is.
      // Only an engine settled as one that takes these fields is asked for them.
      return client.capsOf(root)?.injectTimings === true
        ? { ...payload, timings_per_token: true, return_progress: true }
        : undefined;
    },
    observeStream: (data) => {
      if (!data || typeof data !== "object" || !req) return;
      const event = data as {
        timings?: Timings;
        usage?: { prompt_tokens?: number };
        prompt_progress?: { total?: number; cache?: number; processed?: number };
        choices?: { delta?: { content?: string | null; reasoning_content?: string | null } }[];
      };
      const delta = event.choices?.[0]?.delta;
      if (req.firstToken === undefined && (delta?.content || delta?.reasoning_content)) {
        req.firstToken = now() - req.started;
        if (kvBase === undefined && kvNow !== undefined) kvBase = kvNow;
      }
      if (event.timings) req.timings = event.timings;
      const p = event.prompt_progress;
      if (p?.total) {
        req.progress = { total: p.total, cache: p.cache ?? 0, done: Math.max(0, (p.processed ?? 0) - (p.cache ?? 0)) };
        req.cacheKnown = true;
        debug(`progress total=${p.total} cache=${p.cache} processed=${p.processed}`);
      }
      // A server may send its usage only when asked for it, so the prompt size can also arrive this way — the only
      // one a server without progress chunks has.
      if (event.usage?.prompt_tokens) req.promptTotal = event.usage.prompt_tokens;
      paint();
    },
    finishRequest,
    stopPolling,
    shutdown: () => {
      if (compactTimer) clearIntervalImpl(compactTimer);
      compactTimer = undefined;
      compacting = undefined;
      stopPolling();
      req = undefined;
    },
    paint,
    requestCount: () => reqCount,
    view: () => {
      const root = req?.root ?? last?.root ?? modelRoot;
      if (root === undefined || !client.isSupported(root)) return undefined;
      const r = req ?? last;
      const phase = phaseOf({ compacting: compacting !== undefined, req, last });
      const n: Nums = r ? numbers(r) : { nCtx: modelNCtxStored };
      if (req?.ended === undefined) hold(n, settledNums);
      const liveOut =
        req !== undefined && req.ended === undefined && kvBase !== undefined && kvNow !== undefined
          ? Math.max(0, kvNow - kvBase)
          : undefined;
      if (liveOut !== undefined) {
        n.out = liveOut;
        if (req?.firstToken !== undefined) {
          const liveElapsedS = (now() - (req.started + req.firstToken)) / 1000;
          if (liveOut >= 64 && liveElapsedS >= 1) n.tg = liveOut / liveElapsedS;
          const ttftS = req.firstToken / 1000;
          if (n.pp === undefined && kvBase !== undefined && kvBase >= TRUST_PP && ttftS > 0) n.pp = kvBase / ttftS;
        }
      }
      const session = sessionState();
      const m = r ? (r.metrics ?? client.shownMetrics(keyOf(r))) : undefined;
      const hasMetrics = r ? client.metricsSupported(keyOf(r)) : false;

      // The held band is what the context already holds: the reused prefix of this request, so held + evaluating +
      // pending is exactly the whole prompt. Before the server has reported one, pi's own figure stands in —
      // except on the first request of a session, where pi can only estimate the whole prompt and would count it
      // a second time on top of the moving bands; there the held band stays empty instead.
      const committed = req !== undefined && req.ended !== undefined ? (n.evalToks ?? 0) + (n.out ?? 0) : 0;
      const held = req ? (heldOf(req) ?? (session.hasUsage ? (req.base ?? undefined) : 0)) : undefined;
      const liveUsed = req !== undefined && req.ended === undefined && kvNow !== undefined ? kvNow : undefined;
      // While compaction runs the bar holds at the context it is rewriting, not at a request's committed tokens.
      const base = compacting
        ? compacting.tokensBefore
        : liveUsed !== undefined
          ? liveUsed
          : req
            ? held === undefined
              ? null
              : held + committed
            : (session.context?.tokens ?? last?.base ?? null);
      const facts: Facts = {
        live: phase,
        compacting: compacting
          ? { reason: compacting.reason, tokensBefore: compacting.tokensBefore, elapsed: now() - compacting.started }
          : undefined,
        pp: n.pp,
        tg: n.tg,
        prompt: n.prompt,
        eval: n.evalToks,
        pfDone: n.evalToks,
        pfTarget: prefillTarget(n),
        reuse: n.reuse,
        out: n.out,
        reqs: reqCount,
        sessionIn: session.input,
        sessionOut: session.output,
        cacheRead: session.cacheRead,
        specAccepted: n.spec?.[0],
        specDrafted: n.spec?.[1],
        ttft: n.ttft,
        host: shortHost(root),
        slotId: r?.slotId,
        slots: Math.max(r?.slots || m?.sessions || 1, 1),
        nTokensMax: m?.nmax,
      };
      if (hasMetrics) {
        facts.queue = m?.deferred;
        facts.processing = m?.processing;
        facts.busy = m?.busy;
        facts.specLifeAccepted = m?.accepted;
        facts.specLifeDrafted = m?.drafted;
      }
      return {
        facts,
        used: base,
        ...activeBands(n, req, compacting !== undefined),
        total: n.nCtx || session.context?.contextWindow || modelNCtxStored,
      };
    },
    cwdOf: () => {
      const ctx = ctxSafe();
      const path = ctx?.sessionManager.getCwd() ?? process.cwd();
      const home = process.env.HOME ?? process.env.USERPROFILE;
      return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
    },
    modelOf: () => ctxSafe()?.model?.id,
    thinkingOf: () => {
      const ctx = ctxSafe();
      if (!ctx?.model?.reasoning) return null;
      return !ctx.thinkingLevel || ctx.thinkingLevel === "off" ? "thinking off" : ctx.thinkingLevel;
    },
  };
}
