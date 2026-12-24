import assert from "node:assert/strict";
import { test } from "node:test";
import { activeBands, heldOf, hold, numbers, phaseOf, prefillTarget } from "../../src/derive.ts";
import type { Nums, Req } from "../../src/types.ts";

function req(overrides: Partial<Req> = {}): Req {
  return {
    root: "http://127.0.0.1:4001",
    instance: "qwen",
    processed: 0,
    cached: 0,
    decoded: 0,
    nCtx: 262144,
    slots: 1,
    processing: false,
    busy: false,
    cacheKnown: false,
    started: 0,
    base: null,
    counted: false,
    ...overrides,
  };
}

/**
 * GIVEN timings measured below and at the trust thresholds,
 *
 * WHEN numbers derives a request's figures,
 *
 * THEN pp appears only from 200 prompt tokens and tg only from 16 generated, AND partial timings do not become the whole prompt.
 */
test("numbers trusts speeds only past the thresholds", () => {
  const below = numbers(
    req({ timings: { prompt_n: 199, prompt_per_second: 700, predicted_n: 15, predicted_per_second: 50 } }),
  );
  assert.equal(below.pp, undefined);
  assert.equal(below.tg, undefined);
  const at = numbers(
    req({ timings: { prompt_n: 200, prompt_per_second: 700, predicted_n: 16, predicted_per_second: 50 } }),
  );
  assert.equal(at.pp, 700);
  assert.equal(at.tg, 50);
  const partial = numbers(req({ timings: { prompt_n: 1600, cache_n: 4000, prompt_per_second: 712.5 } }));
  assert.equal(partial.prompt, undefined);
  const finished = numbers(req({ ended: 5, timings: { prompt_n: 1600, cache_n: 4000, prompt_per_second: 712.5 } }));
  assert.equal(finished.prompt, 5600);
  assert.equal(finished.reuse, 4000);
});

/**
 * GIVEN a request with progress chunks, slot counters and speculative timings,
 *
 * WHEN numbers derives its figures,
 *
 * THEN the prompt total and reuse come from progress, evalToks takes the largest reported figure, AND speculation is paired.
 */
test("numbers prefers progress totals and pairs speculation", () => {
  const n = numbers(
    req({
      processed: 100,
      cached: 250,
      decoded: 7,
      progress: { total: 10000, cache: 4000, done: 1600 },
      timings: { prompt_n: 900, draft_n: 90, draft_n_accepted: 54 },
      firstToken: 123,
    }),
  );
  assert.equal(n.prompt, 10000);
  assert.equal(n.reuse, 4000);
  assert.equal(n.evalToks, 1600);
  assert.equal(n.out, 7);
  assert.equal(n.ttft, 123);
  assert.deepEqual(n.spec, [54, 90]);
  assert.equal(numbers(req({ timings: { draft_n: 3 } })).spec?.[0], 0);
  assert.equal(numbers(req({ timings: {} })).spec, undefined);
  assert.equal(numbers(req({ promptTotal: 5000 })).prompt, 5000);
  assert.equal(numbers(req({ cached: 250 })).reuse, 250);
  assert.equal(numbers(req({ decoded: 9, timings: { predicted_n: 42 } })).out, 42);
});

/**
 * GIVEN settled numbers from a finished request and a running request with holes,
 *
 * WHEN hold fills them,
 *
 * THEN speeds are always held, counters only until the request knows its prompt, AND nCtx is filled when missing.
 */
test("hold fills holes from the settled numbers", () => {
  const settled: Nums = { pp: 700, tg: 50, prompt: 9000, evalToks: 6000, reuse: 3000, out: 120, nCtx: 262144 };
  const unknown: Nums = {};
  hold(unknown, settled);
  assert.deepEqual(unknown, { pp: 700, tg: 50, evalToks: 6000, reuse: 3000, out: 120, nCtx: 262144 });
  const known: Nums = { pp: 800, prompt: 10000, evalToks: 10, reuse: 20, out: 1, nCtx: 131072 };
  hold(known, settled);
  assert.equal(known.pp, 800);
  assert.equal(known.tg, 50);
  assert.equal(known.evalToks, 10);
  assert.equal(known.reuse, 20);
  assert.equal(known.out, 1);
  assert.equal(known.nCtx, 131072);
  const untouched: Nums = { pp: 1 };
  hold(untouched, undefined);
  assert.deepEqual(untouched, { pp: 1 });
});

/**
 * GIVEN every combination of compaction, running request, ended request and last request,
 *
 * WHEN phaseOf picks the phase,
 *
 * THEN compaction wins, then the running request's own state, then done-or-idle from the last request.
 */
test("phaseOf follows compaction, the running request, then the last", () => {
  assert.equal(phaseOf({ compacting: true, req: req({ decoded: 3 }), last: undefined }), "compact");
  assert.equal(phaseOf({ compacting: false, req: undefined, last: undefined }), "idle");
  assert.equal(phaseOf({ compacting: false, req: undefined, last: req() }), "done");
  assert.equal(phaseOf({ compacting: false, req: req({ ended: 1, decoded: 3 }), last: undefined }), "done");
  assert.equal(phaseOf({ compacting: false, req: req({ decoded: 1 }), last: undefined }), "decode");
  assert.equal(phaseOf({ compacting: false, req: req({ timings: { predicted_n: 2 } }), last: undefined }), "decode");
  assert.equal(phaseOf({ compacting: false, req: req(), last: undefined }), "prefill");
});

/**
 * GIVEN derived numbers and requests in each state,
 *
 * WHEN prefillTarget, activeBands and heldOf run,
 *
 * THEN the target floors at zero, bands vanish outside a running request, AND held follows timings, progress, then slot cache.
 */
test("bands and held follow the request state", () => {
  assert.equal(prefillTarget({ prompt: 10000, reuse: 4000 }), 6000);
  assert.equal(prefillTarget({ prompt: 100, reuse: 400 }), 0);
  assert.equal(prefillTarget({}), 0);
  const running = req({ decoded: 30, timings: { predicted_n: 50 } });
  assert.deepEqual(activeBands({ prompt: 10000, reuse: 4000, evalToks: 1600 }, running, false), {
    evaluating: 1600,
    generating: 50,
    pending: 4400,
  });
  assert.deepEqual(activeBands({ evalToks: 5 }, running, true), { evaluating: 0, generating: 0, pending: 0 });
  assert.deepEqual(activeBands({ evalToks: 5 }, undefined, false), { evaluating: 0, generating: 0, pending: 0 });
  assert.deepEqual(activeBands({ evalToks: 5 }, req({ ended: 1 }), false), {
    evaluating: 0,
    generating: 0,
    pending: 0,
  });
  assert.equal(heldOf(undefined), undefined);
  assert.equal(heldOf(req({ ended: 1, timings: { cache_n: 111 }, progress: { total: 1, cache: 222, done: 0 } })), 111);
  assert.equal(heldOf(req({ ended: 1, progress: { total: 1, cache: 222, done: 0 } })), 222);
  assert.equal(heldOf(req({ ended: 1, cacheKnown: true, cached: 333 })), 333);
  assert.equal(heldOf(req({ ended: 1 })), undefined);
  assert.equal(heldOf(req({ progress: { total: 1, cache: 444, done: 0 } })), 444);
  assert.equal(heldOf(req({ cacheKnown: true, cached: 555 })), 555);
  assert.equal(heldOf(req()), undefined);
});

/**
 * GIVEN a finished request whose timings carry only the cache count,
 *
 * WHEN numbers derives its figures,
 *
 * THEN the prompt total is the cache count alone.
 */
test("numbers totals a cache-only finished timing", () => {
  const n = numbers(req({ ended: 1, timings: { cache_n: 4000 } }));
  assert.equal(n.prompt, 4000);
  assert.equal(n.reuse, 4000);
  assert.equal(n.pp, undefined);
});

/**
 * GIVEN derived numbers with no evaluated-token figure,
 *
 * WHEN activeBands runs for a running request,
 *
 * THEN nothing is evaluating yet and the whole target is pending.
 */
test("activeBands treats a missing eval figure as zero", () => {
  assert.deepEqual(activeBands({ prompt: 10000, reuse: 4000 }, req(), false), {
    evaluating: 0,
    generating: 0,
    pending: 6000,
  });
});
