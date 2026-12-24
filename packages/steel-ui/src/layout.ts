import { cols, cut, fmtMs, full, type Load, load, percent, short, ZONE } from "./format.ts";
import type { Cell, Group, Segment, Tone } from "./types.ts";

const GAP = "  ";
const SEP = "  │  ";
const GUTTER = "  ";

/** The whole alphabet of the context bar: three Block Elements glyphs, so nothing falls back to another font
 * mid-bar and no partial block leaves a gap next to a full one. ▰▱ and friends are missing from Berkeley Mono. */
const FULL = "█";
/** Where layers share a cell: the one on top in the foreground, the one under it in the background. */
const SHADE = "▒";
const TRACK = "░";

const clamp = (v: number, min = 0, max = 1): number => Math.min(max, Math.max(min, v));

type Style = { live?: boolean; tone?: Tone };

const lab = (t: string): Segment => ({ text: t, tone: "label" });

const str = (t: string, s: Style = {}): Segment => ({ text: t, tone: s.live ? "live" : (s.tone ?? "value") });

/** Right-align, but keep an unknown value short: `—`, not five spaces and a dash. */
const pad = (s: string, width: number): string => (s === "—" ? " —" : s.padStart(width));

const num = (v: number | undefined, width: number, s: Style = {}): Segment => {
  const body = v === undefined || !Number.isFinite(v) ? "—" : short(v);
  return str(body === "—" ? " —" : pad(body, width), s);
};

/** How much of one cell each band covers, 0 to 1. A band that covers none of it is 0 and never claims the cell. */
export type BarCell = { held: number; evaluating: number; pending: number; generating: number };

/** The band sizes handed to the context bar, in tokens. */
export type BarState = {
  cells: number;
  used: number;
  evaluating: number;
  pending: number;
  generating: number;
  total: number;
};

/** The band sizes handed to `baseLine`; `used` is null while no view exists. */
export type BarBands = { used: number | null; evaluating: number; pending: number; generating: number; total: number };

/** The bands in the order they sit in the bar: what is held, what is being evaluated, the prompt yet to evaluate
 * (which comes before what is produced), and what is being produced. */
const BANDS = ["held", "evaluating", "pending", "generating"] as const;

/** Where the bands end, in fractions of the bar. Over capacity held gives way and the rest keep the right edge,
 * so what is landing now is never squeezed out of sight by a context figure that has run past `n_ctx`. */
function barEnds(s: BarState): number[] {
  if (!(s.total > 0)) return [0, 0, 0, 0];
  const at = (v: number) => (s.used + Math.max(0, v)) / s.total;
  const ends: number[] = [];
  const shift = Math.max(0, at(s.evaluating + s.pending + s.generating) - 1);
  for (const v of [
    s.used / s.total,
    at(s.evaluating),
    at(s.evaluating + s.pending),
    at(s.evaluating + s.pending + s.generating),
  ]) {
    ends.push(clamp(Math.max(v - shift, ends[ends.length - 1] ?? 0)));
  }
  return ends;
}

/** Coverage of every cell, left to right — the bar without colours or glyphs, which is what the tests read. */
export function barCells(s: BarState): BarCell[] {
  const n = Math.max(1, Math.round(s.cells));
  const ends = barEnds(s);
  const reach = (i: number, from: number, to: number) =>
    Math.max(0, Math.min(to, (i + 1) / n) - Math.max(from, i / n)) * n;
  return Array.from({ length: n }, (_, i) => {
    const cell = { held: 0, evaluating: 0, pending: 0, generating: 0 } as BarCell;
    BANDS.forEach((band, b) => {
      cell[band] = reach(i, b === 0 ? 0 : ends[b - 1]!, ends[b]!);
    });
    return cell;
  });
}

/** Top down. `pending` is a forecast rather than a layer: it loses to every real band and is never a background. */
const PRECEDENCE = ["generating", "evaluating", "held", "pending"] as const;

/**
 * The context bar: what the context holds, what prefill is evaluating and generation producing right now, the
 * prompt this request has yet to evaluate, and the room left — one full block per cell, coloured by the band that
 * owns it. A band claims a cell by touching it, so one token held is a block and one block stands for thousands of
 * tokens. What is still to come is the quiet track in the colour it will turn into, so the green `█` of evaluating
 * visibly eats into the green `░` of pending. Where bands share a cell the topmost one is the foreground and the one
 * under it the background, drawn as a shade block so both show through.
 */
export function contextBar(s: BarState, l: Load = "normal"): Segment[] {
  const toneOf = (layer: (typeof BANDS)[number] | "pending"): Tone => (layer === "held" ? ZONE[l].held : layer);
  const out: Segment[] = [];
  const put = (glyph: string, tone: Tone, bg?: Tone) => {
    const last = out[out.length - 1];
    if (last && last.tone === tone && last.bg === bg) last.text += glyph;
    else out.push(bg === undefined ? { text: glyph, tone } : { text: glyph, tone, bg });
  };
  for (const cell of barCells(s)) {
    const stack = PRECEDENCE.filter((layer) => cell[layer] > 0);
    const real = stack.filter((layer) => layer !== "pending");
    if (real.length === 0) put(TRACK, stack.length > 0 ? "pending" : "free");
    else put(real.length > 1 ? SHADE : FULL, toneOf(real[0]!), real.length > 1 ? toneOf(real[1]!) : undefined);
  }
  return out;
}

/** Everything the metrics line can show; absent fields render as `—`, absent groups are left out. */
export type Facts = {
  /** The phase running right now; its cells are drawn bright. */
  live?: "prefill" | "decode" | "idle" | "done" | "compact";
  /** Set while pi is compacting: the reason, the context being rewritten, and how long it has been at it. */
  compacting?: { reason: string; tokensBefore: number; elapsed: number };
  /** Prompt tokens evaluated per second. */
  pp?: number;
  /** Tokens generated per second. */
  tg?: number;
  /** The whole prompt: reused and evaluated tokens together. */
  prompt?: number;
  /** Of the prompt, the tokens that had to be computed now. */
  eval?: number;
  /** Prefill progress: of the tokens this request has to evaluate, how many are evaluated already. */
  pfDone?: number;
  /** Prefill progress denominator: the tokens this request has to evaluate. */
  pfTarget?: number;
  /** Of the prompt, the tokens taken from the KV cache. */
  reuse?: number;
  /** Tokens this request generated. */
  out?: number;
  /** Requests the server has served since pi got on this model. */
  reqs?: number;
  /** Tokens in, pi's own session total. */
  sessionIn?: number;
  /** Tokens out, pi's own session total. */
  sessionOut?: number;
  /** Tokens read from the prompt cache, pi's own session total. */
  cacheRead?: number;
  /** Requests deferred by the server's queue (needs metrics). */
  queue?: number;
  /** Requests processing (needs metrics). */
  processing?: number;
  /** Number of slots on the instance. */
  slots?: number;
  /** Busy slots per decode (needs metrics). */
  busy?: number;
  /** Speculative tokens accepted, this request. */
  specAccepted?: number;
  /** Speculative tokens drafted, this request. */
  specDrafted?: number;
  /** Speculative tokens accepted over the instance's lifetime (needs metrics). */
  specLifeAccepted?: number;
  /** Speculative tokens drafted over the instance's lifetime (needs metrics). */
  specLifeDrafted?: number;
  /** Milliseconds to the first content token. */
  ttft?: number;
  /** The machine serving this model, host:port. */
  host?: string;
  /** The watched slot's index. */
  slotId?: number;
  /** The largest context the instance has held (needs metrics). */
  nTokensMax?: number;
};

const rate = (accepted?: number, drafted?: number): string =>
  drafted ? `${Math.round(((accepted ?? 0) / drafted) * 100)}%` : "—";
const pair = (a?: number, b?: number): string => (a === undefined || b === undefined ? "—" : `${a}/${b}`);
const quiet = (s: string): Segment => str(s, { tone: "dim" });

/** Prefill progress in the same three significant digits as the percent of the context bar; `—` when nothing has to be evaluated. */
const progress = (done: number | undefined, target: number): Segment => {
  if (done === undefined || !(target > 0)) return str(pad("—", 7));
  return str(percent(done, target).padStart(7));
};

/**
 * The metric cells, most important group first: what the machine is doing, what this request is made of, what the
 * session has cost, what else is on the server, speculation, latency, and the gory detail.
 */
export function metricGroups(f: Facts): Group[] {
  const groups: Group[] = [
    {
      name: "throughput",
      cells: [
        [
          lab("pp"),
          num(f.pp, 5, { live: f.live === "prefill" }),
          lab(" tg"),
          num(f.tg, 4, { live: f.live === "decode" }),
          lab(" t/s"),
        ],
      ],
    },
    {
      name: "this request",
      cells: [
        [lab("fp"), num(f.prompt, 6)],
        [lab("ev"), num(f.eval, 6, { live: f.live === "prefill" })],
        [lab("pf"), progress(f.pfDone, f.pfTarget ?? 0)],
        [lab("re"), num(f.reuse, 6)],
        [lab("out"), num(f.out, 5, { live: f.live === "decode" })],
      ],
    },
    {
      name: "session",
      cells: [
        [lab("#"), quiet(String(f.reqs ?? 0))],
        [lab("↑"), quiet(f.sessionIn === undefined ? "—" : short(f.sessionIn))],
        [lab("↓"), quiet(f.sessionOut === undefined ? "—" : short(f.sessionOut))],
        [lab("R"), quiet(f.cacheRead === undefined ? "—" : short(f.cacheRead))],
      ],
    },
  ];
  if (f.queue !== undefined || f.processing !== undefined || f.busy !== undefined) {
    groups.push({
      name: "server",
      cells: [
        [lab("q"), { text: String(f.queue ?? "—").padStart(2), tone: f.queue ? "warn" : "dim" }],
        [lab("fl"), quiet(pad(pair(f.processing, Math.max(f.slots ?? 1, 1)), 5))],
        [lab("bd"), quiet(pad(f.busy === undefined ? "—" : f.busy.toFixed(2), 5))],
      ],
    });
  }
  if (f.specDrafted !== undefined || f.specLifeDrafted !== undefined) {
    groups.push({
      name: "speculation",
      cells: [
        [
          lab("sc"),
          str(pad(rate(f.specAccepted, f.specDrafted), 4)),
          quiet(" "),
          quiet(pad(pair(f.specAccepted, f.specDrafted), 9)),
        ],
        [lab("st"), quiet(pad(rate(f.specLifeAccepted, f.specLifeDrafted), 4))],
      ],
    });
  }
  groups.push({ name: "latency", cells: [[lab("tt"), str(pad(f.ttft === undefined ? "—" : fmtMs(f.ttft), 7))]] });
  if (f.host !== undefined) {
    groups.push({
      name: "detail",
      cells: [
        [lab("@"), quiet(f.host)],
        [lab("#"), quiet(pad(pair(f.slotId, f.slots), 4))],
        [lab("max"), num(f.nTokensMax, 6)],
      ],
    });
  }
  // A compaction has no timings of its own - its summarizer bypasses the request pipeline - so it leads the line
  // with the only progress there is: the reason, the context being rewritten, and the elapsed time.
  if (f.compacting)
    groups.unshift({
      name: "compaction",
      cells: [
        [
          { text: "compact", tone: "warn" },
          { text: ` ${f.compacting.reason}`, tone: "dim" },
          { text: " before ", tone: "label" },
          { text: short(f.compacting.tokensBefore), tone: "value" },
          { text: `  ${fmtMs(f.compacting.elapsed)}`, tone: "live" },
        ],
      ],
    });
  return groups.filter((g) => g.cells.length > 0);
}

const cellWidth = (cell: Cell): number => cell.reduce((w, s) => w + s.text.length, 0);
const groupWidth = (g: Group): number => g.cells.reduce((w, c) => w + cellWidth(c), GAP.length * (g.cells.length - 1));

/** Whole groups in priority order until the width runs out, so cells keep their columns and never dance. */
export function metricsLine(groups: Group[], width: number): Segment[] {
  const kept: Group[] = [];
  let taken = 0;
  for (const g of groups) {
    const cost = groupWidth(g) + (kept.length ? SEP.length : 0);
    if (taken + cost > width) break;
    taken += cost;
    kept.push(g);
  }
  const out: Segment[] = [];
  kept.forEach((g, i) => {
    if (i > 0) out.push({ text: SEP, tone: "separator" });
    g.cells.forEach((cell, j) => {
      if (j > 0) out.push({ text: GAP, tone: "none" });
      out.push(...cell);
    });
  });
  return out;
}

/** Everything the bottom line is composed from. */
export type BaseLineInput = {
  /** Terminal width in columns. */
  width: number;
  /** Working directory, `~`-shortened. */
  cwd: string;
  /** Git branch, when known. */
  branch?: string | null;
  /** Model id, or undefined for `no-model`. */
  model?: string;
  /** Thinking level label, when reasoning is on. */
  thinking?: string | null;
  /** The context-bar band sizes. */
  bar: BarBands;
};

/**
 * The bottom line: path and branch on the left, model and thinking on the right, and between them the tokens held,
 * their percent and the context bar, which takes every column the others leave. Identity gives way before the bar
 * does: the thinking level first, then the ends of both names, then the percent, then the model, and last of all the
 * path — the one field whose length says nothing. Below about 16 columns the two numbers alone need more room than
 * the terminal has, and no arrangement of them fits; every width above that comes out exactly `width` wide.
 */
export function baseLine(i: BaseLineInput): Segment[] {
  const minBar = 10;
  const leftRaw = i.branch ? `${i.cwd} (${i.branch})` : i.cwd;
  const model = i.model ?? "no-model";
  const rightFull = i.thinking ? `${model} • ${i.thinking}` : model;
  const rightShort = i.thinking ? model : rightFull;
  const usedTxt = full(i.bar.used);
  const totalTxt = full(i.bar.total);
  const known = typeof i.bar.used === "number";
  const pctTxt = i.bar.used === null ? "" : percent(i.bar.used, i.bar.total);
  const l = load(i.bar.used ?? 0, i.bar.total);

  let leftW = Math.min(cols(leftRaw), Math.max(8, Math.floor(i.width * 0.3)));
  let rightRaw = rightFull;
  let rightW = Math.min(cols(rightFull), Math.max(8, Math.floor(i.width * 0.22)));
  let showPercent = known;
  let showRight = true;

  // Room the bar has left: every fixed block carries a gutter, and putting the bar between them costs one more.
  const avail = () => {
    const blocks = [
      leftW,
      usedTxt.length + (showPercent ? 1 + pctTxt.length : 0),
      totalTxt.length,
      showRight ? rightW : 0,
    ];
    return i.width - blocks.reduce((a, b) => a + b, 0) - GUTTER.length * blocks.filter((b) => b > 0).length;
  };

  for (let guard = 0; guard < 12 && avail() < minBar; guard++) {
    if (showRight && rightRaw !== rightShort && rightW >= cols(rightShort)) {
      rightRaw = rightShort;
      rightW = cols(rightShort);
    } else if (leftW > 8) leftW = Math.max(8, leftW - 6);
    else if (showRight && rightW > 8) rightW = Math.max(8, rightW - 6);
    else if (showPercent) showPercent = false;
    else if (showRight) {
      showRight = false;
      rightW = 0;
    } else if (leftW > 0)
      leftW = 0; // last of all: the path gives what nothing else can
    else break;
  }

  // A bar of one cell is still a bar; below that the line closes over and reads as path, numbers, model. What is
  // left over (never more than a few columns, and only under ~20 of them) `colorize` fills, so the line is `width`.
  const cells = avail();
  const fixed: Segment[][] = [
    leftW > 0 ? [{ text: cut(leftRaw, leftW), tone: "ident" }] : [],
    showPercent
      ? [
          { text: usedTxt, tone: "number" },
          { text: " ", tone: "none" },
          { text: pctTxt, tone: ZONE[l].percent },
        ]
      : [{ text: usedTxt, tone: "number" }],
    cells >= 1
      ? contextBar(
          {
            cells,
            used: i.bar.used ?? 0,
            evaluating: i.bar.evaluating,
            pending: i.bar.pending,
            generating: i.bar.generating,
            total: i.bar.total,
          },
          l,
        )
      : [],
    [{ text: totalTxt, tone: "number" }],
    showRight ? [{ text: cut(rightRaw, rightW), tone: "model" }] : [],
  ];
  const out: Segment[] = [];
  fixed
    .filter((b) => b.length > 0)
    .forEach((block, n) => {
      if (n > 0) out.push({ text: GUTTER, tone: "none" });
      out.push(...block);
    });
  return out;
}
