import { MAX_PAGE } from "./params.ts";
import type { FormattedResults, SearchPage, SearxResult } from "./types.ts";

const PAGE_SIZE = 10;
const TITLE_LIMIT = 120;
const SNIPPET_LIMIT = 400;
const ENGINE_LIMIT = 60;

/** Collapses whitespace and truncates text to a character limit. */
export function clean(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function resultKey(result: SearxResult): string {
  try {
    const url = new URL(result.url ?? "");
    return `${url.host}${url.pathname.replace(/\/+$/, "")}${url.search}`.toLowerCase();
  } catch {
    return `title:${result.title ?? ""}`;
  }
}

/** Filters empty entries, drops duplicate URLs, and caps results at one page. */
export function collectResults(results: SearxResult[]): SearxResult[] {
  const seen = new Set<string>();
  const out: SearxResult[] = [];
  for (const result of results) {
    if (!result?.url && !result?.title) continue;
    const key = resultKey(result);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(result);
    if (out.length >= PAGE_SIZE) break;
  }
  return out;
}

function resultMeta(result: SearxResult): string {
  const engines =
    Array.isArray(result.engines) && result.engines.length > 0
      ? result.engines.join(", ")
      : clean(result.engine, ENGINE_LIMIT);
  const date = typeof result.publishedDate === "string" ? result.publishedDate.slice(0, 10) : "";
  return [engines && `via ${engines}`, date && `published ${date}`].filter(Boolean).join(" | ");
}

function formatResult(result: SearxResult, index: number): string[] {
  const title = clean(result.title, TITLE_LIMIT) || clean(result.url, TITLE_LIMIT) || "Untitled result";
  const lines = [`${index + 1}. ${title}`];
  if (result.url) lines.push(`   ${result.url}`);
  const snippet = clean(result.content, SNIPPET_LIMIT);
  if (snippet) lines.push(`   ${snippet}`);
  const meta = resultMeta(result);
  if (meta) lines.push(`   (${meta})`);
  lines.push("");
  return lines;
}

function formatEngineErrors(errors: Array<[string, string]>): string {
  return `Unresponsive engines: ${errors.map(([engine, error]) => `${engine} (${error})`).join(", ")}`;
}

/** Formats collected results and engine failures into tool text and pagination state. */
export function formatResults(page: SearchPage): FormattedResults {
  const lines: string[] = [];
  if (page.results.length === 0) {
    lines.push(`No results for "${page.query}" on page ${page.page}.`);
  } else {
    for (const [index, result] of page.results.entries()) {
      lines.push(...formatResult(result, index));
    }
  }
  const possiblyMore = page.results.length >= PAGE_SIZE && page.page < MAX_PAGE;
  if (possiblyMore) {
    lines.push(
      `Page ${page.page} is full (${PAGE_SIZE} shown). Call web_search again with page=${page.page + 1} for the next page.`,
    );
  }
  if (page.engineErrors.length > 0) lines.push(formatEngineErrors(page.engineErrors));
  return { text: lines.join("\n").trim(), possiblyMore };
}
