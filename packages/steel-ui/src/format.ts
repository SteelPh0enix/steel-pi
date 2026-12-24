import type { Segment, Tone } from "./types.ts";

// The boundary is where `k` would round up to a million, so the field never reads `1000k` one column short of `1.0M`.
/** Short token count: `999`, `1.0k`, `42k`, `1.2M`. */
export const short = (n: number): string =>
  n >= 999_500
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 10_000
      ? `${Math.round(n / 1000)}k`
      : n >= 1000
        ? `${(n / 1000).toFixed(1)}k`
        : String(Math.round(n));

/** Full token count with separators, or `—` when there is no number to print. */
export const full = (n: number | null | undefined): string =>
  n === undefined || n === null || !Number.isFinite(n) ? "—" : Math.round(n).toLocaleString("en-US");

/** Three significant digits in a field that never changes width: `0.02%` `1.22%` `12.3%` `100%`. */
export const percent = (used: number, total: number): string => {
  if (!(total > 0)) return "—";
  const p = (used / total) * 100;
  return p >= 100 ? "100%" : p >= 10 ? `${p.toFixed(1)}%` : `${p.toFixed(2)}%`;
};

/** pi's own compaction thresholds, shared by the percent text and the bar's held layer. */
export type Load = "normal" | "warn" | "error";

/** Load zone of a used/total pair: `warn` past 70%, `error` past 90%. */
export const load = (used: number, total: number): Load => {
  const p = total > 0 ? (used / total) * 100 : 0;
  return p > 90 ? "error" : p > 70 ? "warn" : "normal";
};

/** Held-band and percent tones per load zone. */
export const ZONE: Record<Load, { held: Tone; percent: Tone }> = {
  normal: { held: "held", percent: "percent" },
  warn: { held: "warn", percent: "warn" },
  error: { held: "error", percent: "error" },
};

/** Short duration: `42ms`, `1.2s`. */
export const fmtMs = (ms: number): string => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Plain text of a composed line, for padding and tests. */
export const flatten = (segments: Segment[]): string => segments.reduce((s, x) => s + x.text, "");

/**
 * Column count and truncation of plain text. Codepoints rather than pi's `visibleWidth`, because only this
 * package's own strings reach it — the colours are applied afterwards — and the two strings that can hold wide
 * characters (a path and a model id) are the ones being cut here, where losing a column or two beats pulling in
 * a dependency.
 */
export const cols = (s: string): number => [...s].length;

/** Cut `s` to at most `w` columns, ending in `…` when cut. */
export const cut = (s: string, w: number): string =>
  cols(s) <= w ? s : `${[...s].slice(0, Math.max(0, w - 1)).join("")}…`;
