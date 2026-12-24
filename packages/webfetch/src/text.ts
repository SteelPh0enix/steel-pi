import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { FetchDetails } from "./types.ts";

/** Default output limit for fetched and snapshot text. */
export const MAX_CHARS_DEFAULT = 20_000;
/** Maximum output limit accepted for fetched and snapshot text. */
export const MAX_CHARS_CAP = 200_000;
/** Character count shown in save_to previews. */
export const PREVIEW_CHARS = 800;
/** Default hint appended to truncated results. */
export const READ_AGAIN = "ask again with a larger max_chars";

/** Collapses whitespace and truncates text to a character limit. */
export function clean(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** Normalizes max_chars to a positive integer within the default and cap range. */
export function clampChars(value: number | undefined): number {
  return value !== undefined && value > 0 ? Math.min(MAX_CHARS_CAP, Math.trunc(value)) : MAX_CHARS_DEFAULT;
}

/** Result of clipping a body to a character limit. */
export interface ClipResult {
  /** Clipped body text. */
  text: string;
  /** Whether the body exceeded the limit. */
  truncated: boolean;
}

/** Clips a body to a limit and reports whether truncation occurred. */
export function clip(body: string, limit: number, hint: string): ClipResult {
  if (body.length <= limit) return { text: body, truncated: false };
  return {
    text: `${body.slice(0, limit)}\n\n[… truncated at ${limit} of ${body.length} chars; ${hint}]`,
    truncated: true,
  };
}

/** Builds a tool result from raw CLI output after normalizing newlines. */
export function readResult(
  raw: string,
  maxChars: number | undefined,
  base: FetchDetails,
  hint = READ_AGAIN,
): AgentToolResult<FetchDetails> {
  return readResultFromBody(cleanNewlines(raw), maxChars, base, hint);
}

/** Builds a tool result from a body that is already normalized. */
export function readResultFromBody(
  body: string,
  maxChars: number | undefined,
  base: FetchDetails,
  hint = READ_AGAIN,
): AgentToolResult<FetchDetails> {
  const read = clip(body, clampChars(maxChars), hint);
  return {
    content: [{ type: "text" as const, text: read.text }],
    details: { ...base, chars: body.length, truncated: read.truncated },
  };
}

/** Returns the host from a URL, or a shortened input when parsing fails. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 40);
  }
}

/** Trims a URL and adds https:// when no scheme is present. */
export function normalizeUrl(value: string): string {
  const url = value.trim();
  if (!url) throw new Error("URL cannot be empty");
  if (!/^https?:\/\//i.test(url)) return `https://${url}`;
  return url;
}

/** Collapses runs of three or more newlines and trims surrounding whitespace. */
export function cleanNewlines(value: string): string {
  return value.replace(/\n{3,}/g, "\n\n").trim();
}

/** Formats a character count with a k suffix at one thousand and above. */
export function formatChars(chars: number): string {
  return chars >= 1000 ? `${(chars / 1000).toFixed(1)}k chars` : `${chars} chars`;
}
