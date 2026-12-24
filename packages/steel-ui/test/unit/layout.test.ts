import assert from "node:assert/strict";
import { test } from "node:test";
import { cols, cut, flatten, fmtMs, full, load, percent, short } from "../../src/format.ts";
import { barCells, baseLine, contextBar, type Facts, metricGroups, metricsLine } from "../../src/layout.ts";
import { legend } from "../../src/legend.ts";

const TOTAL = 262144;
const CWD = "~/src/steel-pi";
const MODEL = "qwen3-coder-27b";

const SCENARIOS: {
  name: string;
  facts: Facts;
  used: number | null;
  evaluating: number;
  pending: number;
  generating: number;
}[] = [
  {
    name: "idle",
    facts: {
      live: "idle",
      pp: 658,
      tg: 59,
      prompt: 8400,
      eval: 1800,
      pfDone: 1800,
      pfTarget: 1800,
      reuse: 6600,
      out: 21,
      reqs: 2,
      sessionIn: 10200,
      sessionOut: 80,
      cacheRead: 3500,
      queue: 0,
      processing: 0,
      slots: 1,
      busy: 1,
      specAccepted: 13,
      specDrafted: 21,
      specLifeAccepted: 1240,
      specLifeDrafted: 1430,
      ttft: 10100,
      host: "fwpc:51536",
      slotId: 0,
      nTokensMax: 12300,
    },
    used: 8400,
    evaluating: 0,
    pending: 0,
    generating: 0,
  },
  {
    name: "prefilling",
    facts: {
      live: "prefill",
      pp: 712,
      tg: 58,
      prompt: 15200,
      eval: 3300,
      pfDone: 3300,
      pfTarget: 6600,
      reuse: 8600,
      out: 0,
      reqs: 3,
      sessionIn: 25400,
      sessionOut: 260,
      cacheRead: 12800,
      queue: 0,
      processing: 1,
      slots: 1,
      busy: 1,
      specAccepted: 22,
      specDrafted: 35,
      specLifeAccepted: 1262,
      specLifeDrafted: 1465,
      host: "fwpc:51536",
      slotId: 0,
      nTokensMax: 12300,
    },
    used: 8400,
    evaluating: 3300,
    pending: 3300,
    generating: 0,
  },
  {
    name: "decoding",
    facts: {
      live: "decode",
      pp: 640,
      tg: 57.8,
      prompt: 15200,
      eval: 6600,
      pfDone: 6600,
      pfTarget: 6600,
      reuse: 8600,
      out: 340,
      reqs: 3,
      sessionIn: 25400,
      sessionOut: 600,
      cacheRead: 12800,
      queue: 1,
      processing: 2,
      slots: 2,
      busy: 1.6,
      specAccepted: 190,
      specDrafted: 340,
      specLifeAccepted: 1452,
      specLifeDrafted: 1805,
      ttft: 8100,
      host: "fwpc:51536",
      slotId: 1,
      nTokensMax: 15900,
    },
    used: 8400,
    evaluating: 6600,
    pending: 0,
    generating: 340,
  },
  {
    name: "near full",
    facts: {
      live: "decode",
      pp: 412,
      tg: 41,
      prompt: 240000,
      eval: 12000,
      pfDone: 12000,
      pfTarget: 12000,
      reuse: 228000,
      out: 6200,
      reqs: 41,
      sessionIn: 1200000,
      sessionOut: 41000,
      cacheRead: 998000,
      queue: 3,
      processing: 2,
      slots: 2,
      busy: 2,
      specAccepted: 900,
      specDrafted: 3100,
      specLifeAccepted: 9000,
      specLifeDrafted: 12000,
      ttft: 412000,
      host: "pc:51536",
      slotId: 1,
      nTokensMax: 262000,
    },
    used: 238000,
    evaluating: 12000,
    pending: 0,
    generating: 6200,
  },
  {
    name: "just compacted",
    facts: {
      live: "prefill",
      pp: 588,
      tg: 60,
      prompt: 42000,
      eval: 34000,
      pfDone: 34000,
      pfTarget: 42000,
      reuse: 0,
      out: 0,
      reqs: 42,
      sessionIn: 1240000,
      sessionOut: 47000,
      cacheRead: 1010000,
      queue: 0,
      processing: 1,
      slots: 1,
      busy: 1,
      specAccepted: 4,
      specDrafted: 9,
      specLifeAccepted: 9004,
      specLifeDrafted: 12009,
      host: "pc:51536",
      slotId: 0,
      nTokensMax: 262000,
    },
    used: null,
    evaluating: 34000,
    pending: 8000,
    generating: 0,
  },
  {
    name: "no metrics",
    facts: {
      live: "decode",
      pp: 658,
      tg: 59,
      prompt: 8400,
      eval: 1800,
      pfDone: 1800,
      pfTarget: 1800,
      reuse: 6600,
      out: 96,
      reqs: 4,
      sessionIn: 34000,
      sessionOut: 900,
      cacheRead: 21000,
      processing: 1,
      slots: 1,
      busy: 1,
      ttft: 900,
      host: "fwpc:51536",
      slotId: 0,
      nTokensMax: 9600,
    },
    used: 8400,
    evaluating: 0,
    pending: 0,
    generating: 96,
  },
  {
    name: "compacting",
    facts: {
      live: "compact",
      compacting: { reason: "threshold", tokensBefore: 198000, elapsed: 12400 },
      reqs: 7,
      sessionIn: 1200000,
      sessionOut: 41000,
      cacheRead: 998000,
      host: "pc:51536",
      nTokensMax: 262000,
    },
    used: 198000,
    evaluating: 0,
    pending: 0,
    generating: 0,
  },
];

const lineOf = (width: number, used: number | null, evaluating: number, pending: number, generating: number): string =>
  flatten(
    baseLine({
      width,
      cwd: CWD,
      branch: "master",
      model: MODEL,
      thinking: "high",
      bar: { used, evaluating, pending, generating, total: TOTAL },
    }),
  );

/**
 * GIVEN token-count boundaries around the k/M switch and the load thresholds,
 *
 * WHEN the format helpers run on them,
 *
 * THEN short/full/percent/load/fmtMs/cols/cut/flatten print the expected strings.
 */
test("formatters print boundary values", () => {
  assert.equal(short(0), "0");
  assert.equal(short(999), "999");
  assert.equal(short(1000), "1.0k");
  assert.equal(short(9994), "10.0k");
  assert.equal(short(10000), "10k");
  assert.equal(short(15200), "15k");
  assert.equal(short(999499), "999k");
  assert.equal(short(999500), "1.0M");
  assert.equal(full(undefined), "—");
  assert.equal(full(null), "—");
  assert.equal(full(Number.NaN), "—");
  assert.equal(full(Number.POSITIVE_INFINITY), "—");
  assert.equal(full(0), "0");
  assert.equal(full(12345), "12,345");
  assert.equal(percent(0, 100), "0.00%");
  assert.equal(percent(1, 1000), "0.10%");
  assert.equal(percent(123, 1000), "12.3%");
  assert.equal(percent(50, 100), "50.0%");
  assert.equal(percent(1, 1), "100%");
  assert.equal(percent(5, 0), "—");
  assert.equal(load(69, 100), "normal");
  assert.equal(load(70, 100), "normal");
  assert.equal(load(71, 100), "warn");
  assert.equal(load(90, 100), "warn");
  assert.equal(load(91, 100), "error");
  assert.equal(load(0, 0), "normal");
  assert.equal(fmtMs(42), "42ms");
  assert.equal(fmtMs(999), "999ms");
  assert.equal(fmtMs(1000), "1.0s");
  assert.equal(fmtMs(12400), "12.4s");
  assert.equal(cols("a█…"), 3);
  assert.equal(cut("hello", 3), "he…");
  assert.equal(cut("hi", 5), "hi");
  assert.equal(cut("hello", 0), "…");
  assert.equal(
    flatten([
      { text: "a", tone: "label" },
      { text: "b", tone: "none" },
    ]),
    "ab",
  );
});

/**
 * GIVEN the preview scenarios at every width from 20 to 280 columns and four band combinations each,
 *
 * WHEN baseLine and metricsLine compose the two lines,
 *
 * THEN the base line is exactly `width` columns, the metrics line never exceeds it, the bar keeps its minimum
 * cells, bands claim cells contiguously in order, AND band areas match their token shares within 1e-6.
 */
test("lines hold their invariants at every width", () => {
  const BANDS = ["held", "evaluating", "pending", "generating"] as const;
  const problems: string[] = [];
  for (const width of [20, 24, 28, 32, 40, 60, 80, 96, 120, 140, 160, 200, 240, 280]) {
    for (const s of SCENARIOS) {
      for (const [used, evaluating, pending, generating] of [
        [0, 0, 0, 0],
        [s.used, s.evaluating, s.pending, s.generating],
        [TOTAL, 0, 0, 0],
        [TOTAL + 9000, 9000, 9000, 9000],
      ] as const) {
        const line = lineOf(width, used, evaluating, pending, generating);
        const metrics = flatten(metricsLine(metricGroups(s.facts), width));
        const bar = line.match(/[█▒░]+/)?.[0] ?? "";
        const n = bar.length;
        const end = (v: number) => Math.min(1, ((used ?? 0) + v) / TOTAL);
        const claimed = (v: number) => Math.ceil(end(v) * n - 1e-9);
        const cells = barCells({ cells: n, used: used ?? 0, evaluating, pending, generating, total: TOTAL });
        const sum = (band: (typeof BANDS)[number]) => cells.reduce((a, c) => a + c[band], 0);
        const ranks = cells.map((c) => BANDS.findIndex((b) => c[b] > 0)).filter((r) => r >= 0);
        const tokens = { held: used, evaluating, pending, generating };
        const off =
          used === null || end(evaluating + pending + generating) >= 1
            ? 0
            : Math.max(...BANDS.map((b) => Math.abs(sum(b) - ((tokens[b] ?? 0) / TOTAL) * n)));
        const found = [
          cols(line) === width ? "" : `base ${cols(line)} != ${width}`,
          cols(metrics) <= width ? "" : `metrics ${cols(metrics)} > ${width}`,
          n >= (width >= 40 ? 10 : 1) ? "" : `bar ${n} too small at ${width}`,
          pending === 0 || generating === 0
            ? bar.replaceAll("░", "").length === claimed(evaluating + generating)
              ? ""
              : `filled ${bar.replaceAll("░", "").length} != ${claimed(evaluating + generating)}`
            : "",
          cells.filter((c) => BANDS.some((b) => c[b] > 0)).length === claimed(evaluating + pending + generating)
            ? ""
            : "cells claimed differ from the forecast",
          ranks.every((r, i) => i === 0 || ranks[i - 1] <= r) ? "" : "bands out of order",
          off <= 1e-6 ? "" : `band areas off by ${off.toFixed(3)}`,
        ].filter(Boolean);
        for (const problem of found) problems.push(`${width} ${s.name} used=${used}: ${problem}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

/**
 * GIVEN a fully populated Facts,
 *
 * WHEN the terminal narrows step by step,
 *
 * THEN whole groups drop from the right in priority order and the metrics line never exceeds the width.
 */
test("metric groups drop whole from the right as width shrinks", () => {
  const facts = SCENARIOS[0]?.facts ?? {};
  const probe: [string, string][] = [
    ["throughput", "pp"],
    ["this request", "fp"],
    ["session", "↑"],
    ["server", "bd"],
    ["speculation", "sc"],
    ["latency", "tt"],
    ["detail", "max"],
  ];
  let previous = probe.length;
  for (const width of [200, 180, 160, 140, 120, 100, 80, 60, 40, 20]) {
    const text = flatten(metricsLine(metricGroups(facts), width));
    assert.ok(cols(text) <= width, `width ${width}: ${cols(text)}`);
    const kept = probe.filter(([, label]) => text.includes(label)).length;
    assert.equal(
      kept,
      probe.findIndex(([, label]) => !text.includes(label)) === -1
        ? probe.length
        : probe.findIndex(([, label]) => !text.includes(label)),
    );
    assert.ok(kept <= previous, `width ${width} kept ${kept} after ${previous}`);
    previous = kept;
  }
});

/**
 * GIVEN facts with and without the optional fields,
 *
 * WHEN metricGroups runs,
 *
 * THEN the server, speculation and detail groups appear exactly when their fields are present, AND a compaction leads the line.
 */
test("metric groups are conditional on their fields", () => {
  const names = (f: Facts) => metricGroups(f).map((g) => g.name);
  assert.deepEqual(names({}), ["throughput", "this request", "session", "latency"]);
  assert.ok(names({ queue: 0 }).includes("server"));
  assert.ok(names({ processing: 0 }).includes("server"));
  assert.ok(names({ specDrafted: 0 }).includes("speculation"));
  assert.ok(names({ specLifeDrafted: 5 }).includes("speculation"));
  assert.ok(names({ host: "pc:1" }).includes("detail"));
  assert.deepEqual(names({ compacting: { reason: "manual", tokensBefore: 10, elapsed: 0 } })[0], "compaction");
  const session = metricGroups({}).find((g) => g.name === "session");
  assert.ok(session);
  assert.equal(flatten(session.cells[0] ?? []), "#0");
  assert.equal(flatten(session.cells[1] ?? []), "↑—");
});

/**
 * GIVEN band sizes where evaluating lands on held inside one cell,
 *
 * WHEN contextBar renders them at each load zone,
 *
 * THEN the shared cell is a shade with evaluating in front and held behind, AND the held tone follows the zone.
 */
test("context bar shades shared cells and zones the held tone", () => {
  const state = { cells: 20, used: 4400, evaluating: 200, pending: 600, generating: 0, total: 10000 };
  const segments = contextBar(state);
  assert.ok(segments.some((s) => s.text.includes("▒") && s.tone === "evaluating" && s.bg === "held"));
  assert.ok(segments.some((s) => s.tone === "pending" && s.text.includes("░")));
  assert.ok(segments.some((s) => s.tone === "free"));
  assert.ok(segments.some((s) => s.tone === "held"));
  assert.ok(contextBar(state, "warn").some((s) => s.tone === "warn"));
  assert.ok(contextBar(state, "error").some((s) => s.tone === "error"));
  const empty = contextBar({ cells: 4, used: 10, evaluating: 5, pending: 5, generating: 5, total: 0 });
  assert.ok(empty.every((s) => s.tone === "free"));
  assert.deepEqual(barCells({ cells: 4, used: 10, evaluating: 5, pending: 5, generating: 5, total: 0 }), [
    { held: 0, evaluating: 0, pending: 0, generating: 0 },
    { held: 0, evaluating: 0, pending: 0, generating: 0 },
    { held: 0, evaluating: 0, pending: 0, generating: 0 },
    { held: 0, evaluating: 0, pending: 0, generating: 0 },
  ]);
});

/**
 * GIVEN a fully populated Facts and the legend's own cell list,
 *
 * WHEN the legend renders at several widths,
 *
 * THEN every label the metrics line can emit is explained, AND every printed line fits the width.
 */
test("legend explains every metric label and fits its width", () => {
  const facts = SCENARIOS[0]?.facts ?? {};
  const labels = new Set(
    metricGroups(facts).flatMap((g) =>
      g.cells.flatMap((c) => c.filter((s) => s.tone === "label").map((s) => s.text.trim())),
    ),
  );
  const theme = { fg: (_token: string, s: string) => s };
  for (const width of [40, 78, 120, 200]) {
    const text = legend(theme, width);
    for (const line of text.split("\n")) assert.ok(cols(line) <= width, `width ${width}: ${line}`);
    const explained = new Set(
      text
        .split("\n")
        .map((l) => /^ {2}(\S+)\s{2}/.exec(l)?.[1])
        .filter(Boolean),
    );
    for (const label of labels) assert.ok(explained.has(label), `${label} unexplained at width ${width}`);
    assert.ok(explained.has("—"));
    assert.ok(explained.has("bright"));
  }
  assert.ok(legend(theme, 8).includes("throughput"));
});

/**
 * GIVEN a base line with no branch and no thinking label, and a terminal too narrow for any bar,
 *
 * WHEN baseLine composes them,
 *
 * THEN the path prints bare without parentheses, AND no bar glyphs appear at width 10.
 */
test("baseLine without branch or room for a bar", () => {
  const noBranch = flatten(
    baseLine({
      width: 80,
      cwd: "/x",
      branch: null,
      model: "m",
      thinking: null,
      bar: { used: 10, evaluating: 0, pending: 0, generating: 0, total: 100 },
    }),
  );
  assert.ok(noBranch.startsWith("/x"));
  assert.equal(noBranch.includes("("), false);
  const tiny = flatten(
    baseLine({
      width: 10,
      cwd: "/very/long/path/that/wont/fit",
      branch: "main",
      model: "some-model",
      thinking: "high",
      bar: { used: 10, evaluating: 1, pending: 1, generating: 1, total: 100 },
    }),
  );
  assert.ok(tiny.includes("▒"));
  const cramped = flatten(
    baseLine({
      width: 6,
      cwd: "/very/long/path/that/wont/fit",
      branch: "main",
      model: "some-model",
      thinking: "high",
      bar: { used: 10, evaluating: 1, pending: 1, generating: 1, total: 100 },
    }),
  );
  assert.equal(cramped.includes("█"), false);
  assert.equal(cramped.includes("▒"), false);
  assert.equal(cramped.includes("░"), false);
});
