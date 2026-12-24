import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/** A named colour role; `footer.ts` maps tones to theme colours. */
export type Tone =
  | "label"
  | "value"
  | "live"
  | "dim"
  | "warn"
  | "error"
  | "separator"
  | "ident"
  | "model"
  | "number"
  | "percent"
  | "held"
  | "evaluating"
  | "pending"
  | "generating"
  | "free"
  | "none";

/** One run of text in a footer line. `bg` is the layer under `tone`, used only where two layers share a cell. */
export type Segment = { text: string; tone: Tone; bg?: Tone };

/** One metric cell: a label and its value as coloured segments. */
export type Cell = Segment[];

/** A named group of cells on the metrics line; groups drop whole, from the right, as the terminal narrows. */
export type Group = { name: string; cells: Cell[] };

/** Theme colour per tone. `none` has no colour: the text is printed plain. */
export const toneThemeColor: Record<Tone, ThemeColor | undefined> = {
  label: "dim",
  value: "text",
  live: "accent",
  dim: "dim",
  warn: "warning",
  error: "error",
  separator: "borderMuted",
  ident: "dim",
  model: "muted",
  number: "text",
  percent: "text",
  held: "accent",
  evaluating: "success",
  pending: "success",
  generating: "text",
  free: "borderMuted",
  none: undefined,
};

/** One entry of a server's `/slots` answer. */
export type Slot = {
  /** Slot index. */
  id?: number;
  /** The slot's context length. */
  n_ctx?: number;
  /** Whether the slot is processing a task right now. */
  is_processing?: boolean;
  /** The size of the slot's whole KV (`prompt.tokens.size()`): cached prefix, what it has batched and what it has
   * generated — never the size of the prompt being processed, which is why the prompt total comes from the stream. */
  n_prompt_tokens?: number;
  /** Prompt tokens evaluated in the slot's current task. */
  n_prompt_tokens_processed?: number;
  /** Prompt tokens the slot took from the KV cache. */
  n_prompt_tokens_cache?: number;
  /** Tokens generated in the slot's current task. */
  next_token?: { n_decoded?: number }[];
};

/** The `timings` object a server reports in the stream, repeatedly while a request runs and once at its end. */
export type Timings = {
  /** Tokens taken from the KV cache (exact only on the terminal timings). */
  cache_n?: number;
  /** Prompt tokens evaluated. */
  prompt_n?: number;
  /** Prompt tokens evaluated per second. */
  prompt_per_second?: number;
  /** Tokens generated. */
  predicted_n?: number;
  /** Tokens generated per second. */
  predicted_per_second?: number;
  /** Speculative tokens drafted. */
  draft_n?: number;
  /** Speculative tokens accepted. */
  draft_n_accepted?: number;
};

/** The `llamacpp:` gauges of one `/metrics` scrape. */
export type Metrics = {
  /** Requests deferred by the server's queue. */
  deferred?: number;
  /** Requests currently processing. */
  processing?: number;
  /** Busy slots per decode. */
  busy?: number;
  /** Speculative tokens accepted over the instance's lifetime. */
  accepted?: number;
  /** Speculative tokens drafted over the instance's lifetime. */
  drafted?: number;
  /** The largest context the instance has held. */
  nmax?: number;
  /** Tokens currently materialized in the server's KV pool (Crucible segment pages × page tokens). */
  kvTokens?: number;
  /** Configured decode sessions/slots on the instance (Crucible `crucible_sessions`). */
  sessions?: number;
};

/** One request pi is making through the footer: what the server reported, and what the viewer derives from it. */
export type Req = {
  /** Server root the request goes to. */
  root: string;
  /** Model instance name sent to the server. */
  instance: string;
  /** Prompt tokens evaluated, from `/slots` polls. */
  processed: number;
  /** Tokens taken from the KV cache, from `/slots` polls. */
  cached: number;
  /** Tokens generated, from `/slots` polls. */
  decoded: number;
  /** Context length as last reported. */
  nCtx: number;
  /** Number of slots on the instance. */
  slots: number;
  /** The watched slot's index. */
  slotId?: number;
  /** Whether the watched slot is processing right now. */
  processing: boolean;
  /** Whether the watched slot has been seen busy: a task that has not started cannot have ended. */
  busy: boolean;
  /** Whether the server has reported this request's reused prefix: until it has, the held band falls back. */
  cacheKnown: boolean;
  /** The server's own prefill progress: the whole prompt, its cached prefix, and how much of it is evaluated. */
  progress?: { total: number; cache: number; done: number };
  /** The prompt size the server reported in a stream `usage`, for a server without progress chunks. */
  promptTotal?: number;
  /** The slot's counters as they were last poll; a smaller one means the slot moved to another task. */
  raw?: { processed: number; decoded: number };
  /** When the request went out, on the injected clock. */
  started: number;
  /** What pi called the context when this request went out; the held band falls back to it until the server reports a prefix. */
  base: number | null;
  /** Milliseconds from request start to the first content token. */
  firstToken?: number;
  /** When the request ended, on the injected clock. */
  ended?: number;
  /** Timings from the stream, as last reported. */
  timings?: Timings;
  /** Metrics as last scraped for this request. */
  metrics?: Metrics;
  /** When metrics were last scraped for this request. */
  metricsAt?: number;
  /** Whether the request has been counted in the session total. */
  counted: boolean;
};

/** The numbers of one request: only what the server reported, or nothing until it has. */
export type Nums = {
  /** Prompt tokens evaluated per second, once enough were measured to trust it. */
  pp?: number;
  /** Tokens generated per second, once enough were measured to trust it. */
  tg?: number;
  /** Speculative tokens accepted and drafted, this request. */
  spec?: [accepted: number, drafted: number];
  /** Milliseconds to the first content token. */
  ttft?: number;
  /** The whole prompt: reused and evaluated tokens together. */
  prompt?: number;
  /** Of the prompt, the tokens that had to be computed now. */
  evalToks?: number;
  /** Of the prompt, the tokens taken from the KV cache. */
  reuse?: number;
  /** Tokens this request generated. */
  out?: number;
  /** Context length. */
  nCtx?: number;
};

/** A compaction pi is running. It is not one of our requests, so nothing is polled, but the bar must keep its level. */
export type Compaction = {
  /** What triggered the compaction. */
  reason: "manual" | "threshold" | "overflow";
  /** Context tokens being rewritten. */
  tokensBefore: number;
  /** When the compaction started, on the injected clock. */
  started: number;
};

/** The engines whose servers `steel-ui` knows how to read. */
export type EngineKind = "llama.cpp" | "gufo" | "crucible";

/** Which server endpoints a settled engine is asked for. */
export interface EngineCaps {
  /** Whether `/slots` is polled. */
  slots: boolean;
  /** Whether `/metrics` is scraped. */
  metrics: boolean;
  /** Whether outgoing requests carry `timings_per_token` and `return_progress`. */
  injectTimings: boolean;
}

/** What each settled engine is asked for, from what it is observed to serve. Crucible rejects the llama.cpp
 * injection fields with 400 and has no `/slots`, but serves plain `/metrics` gauges. */
export const ENGINE_CAPS: Record<EngineKind, EngineCaps> = {
  "llama.cpp": { slots: true, metrics: true, injectTimings: true },
  gufo: { slots: true, metrics: true, injectTimings: true },
  crucible: { slots: false, metrics: true, injectTimings: false },
};
