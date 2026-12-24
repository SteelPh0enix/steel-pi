import type { Nums, Req } from "./types.ts";

/** Below these measured amounts the server's own speed is noise rather than a signal. */
export const TRUST_PP = 200;

/** Below these measured amounts the server's own speed is noise rather than a signal. */
export const TRUST_TG = 16;

/** A request phase as the footer shows it. */
export type Phase = "idle" | "prefill" | "decode" | "done" | "compact";

/** The numbers of one request: only what the server reported, or nothing until it has. */
export function numbers(r: Req): Nums {
  const timing = r.timings;
  // Only a finished task's timings describe its whole prompt: `timings_per_token` repeats them after every token with
  // `prompt_n` counting what has been evaluated *so far*. The server's progress chunks carry the real total for the
  // same reason, and they arrive before prefill has done anything with the prompt.
  const exact = timing !== undefined && r.ended !== undefined;
  const total = r.progress?.total ?? r.promptTotal ?? (exact ? (timing.prompt_n ?? 0) + (timing.cache_n ?? 0) : 0);
  // A server number measured over a handful of tokens is worse than no number at all; below the trust threshold the
  // cell keeps the last one the server reported, which `hold` puts back.
  return {
    pp: (timing?.prompt_n ?? 0) >= TRUST_PP ? timing?.prompt_per_second : undefined,
    tg: (timing?.predicted_n ?? 0) >= TRUST_TG ? timing?.predicted_per_second : undefined,
    spec: timing?.draft_n ? [timing.draft_n_accepted ?? 0, timing.draft_n] : undefined,
    ttft: r.firstToken,
    prompt: total > 0 ? total : undefined,
    evalToks: Math.max(timing?.prompt_n ?? 0, r.progress?.done ?? 0, r.processed),
    reuse: r.progress?.cache ?? (exact ? (timing.cache_n ?? 0) : r.cached),
    out: timing?.predicted_n ?? r.decoded,
    nCtx: r.nCtx,
  };
}

/**
 * The holes of `n` filled with the last values the server reported; speeds are held whatever else is known. Once
 * the request knows its own prompt its token counters are its own, and nothing is taken from the last one.
 */
export function hold(n: Nums, settled: Nums | undefined): void {
  const p = settled;
  if (!p) return;
  if (!n.nCtx) n.nCtx = p.nCtx;
  if (n.pp === undefined) n.pp = p.pp;
  if (n.tg === undefined) n.tg = p.tg;
  if (n.prompt !== undefined) return;
  if (!n.evalToks) n.evalToks = p.evalToks;
  if (!n.reuse) n.reuse = p.reuse;
  if (!n.out) n.out = p.out;
}

/** The phase to draw bright, from the compaction, the running request and the last finished one. */
export function phaseOf(input: { compacting: boolean; req: Req | undefined; last: Req | undefined }): Phase {
  if (input.compacting) return "compact";
  const r = input.req;
  if (!r) return input.last ? "done" : "idle";
  if (r.ended !== undefined) return "done";
  return r.decoded > 0 || (r.timings?.predicted_n ?? 0) > 0 ? "decode" : "prefill";
}

/** The prompt tokens a request has to evaluate: its whole prompt, the cached part of it excluded. */
export function prefillTarget(n: Nums): number {
  return Math.max(0, (n.prompt ?? 0) - (n.reuse ?? 0));
}

/**
 * What is landing in the KV right now and what is still to come: what prefill has evaluated, the prompt tokens it
 * has yet to evaluate, and what generation has produced. A running request's prompt size is the server's own
 * number from `/slots` (which counts the cached part too), so what is left to evaluate needs no estimating;
 * without `/slots` the stream's generated-token count stands in for generation's.
 */
export function activeBands(
  n: Nums,
  req: Req | undefined,
  compacting: boolean,
): { evaluating: number; generating: number; pending: number } {
  if (compacting || req === undefined || req.ended !== undefined) return { evaluating: 0, generating: 0, pending: 0 };
  const done = n.evalToks ?? 0;
  return {
    evaluating: done,
    generating: Math.max(req.decoded, req.timings?.predicted_n ?? 0),
    pending: Math.max(0, prefillTarget(n) - done),
  };
}

/**
 * What the context already holds while this request runs: the reused prefix of its prompt, once the server has
 * said what it is. `re` is the same number, and held + evaluating + pending is then the whole prompt. Until it is
 * known the caller falls back to pi's own figure; after the request the exact timings carry it.
 */
export function heldOf(r: Req | undefined): number | undefined {
  if (!r) return undefined;
  if (r.ended !== undefined) return r.timings?.cache_n ?? r.progress?.cache ?? (r.cacheKnown ? r.cached : undefined);
  return r.progress?.cache ?? (r.cacheKnown ? r.cached : undefined);
}
