import { asError, errMessage } from "./errors.ts";
import { MAX_PAGE, type SearchParams } from "./params.ts";
import { clean } from "./text.ts";
import type { SearchRequest, SearxResponse } from "./types.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:7777";
const TIMEOUT_MS = 20_000;
const ERROR_BODY_LIMIT = 200;

/** Options for the SearXNG HTTP client. */
export interface SearxngOptions {
  /** Environment holding SEARXNG_URL; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Fetch implementation; defaults to global fetch. */
  fetch?: typeof fetch;
  /** Per-request timeout in milliseconds; defaults to 20 seconds. */
  timeoutMs?: number;
}

/** Parsed response plus the request URL that produced it. */
export interface SearchResponse {
  /** Parsed SearXNG JSON payload. */
  payload: SearxResponse;
  /** Request URL. */
  url: URL;
}

/** Search backend used by the searxng extension. */
export interface SearxngClient {
  /** Runs one search request and maps transport errors to readable messages. */
  search(request: SearchRequest, signal?: AbortSignal): Promise<SearchResponse>;
}

/** Returns the trimmed SearXNG base URL, validated to be http or https. */
export function resolveBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.SEARXNG_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (!isHttpUrl(raw)) throw new Error(`Invalid SEARXNG_URL "${raw}" (expected http:// or https://)`);
  return raw;
}

function isHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** Clamps a requested page to the 1..MAX_PAGE range, defaulting to 1. */
export function clampPage(page: number | undefined): number {
  return Math.min(MAX_PAGE, Math.max(1, Math.trunc(page ?? 1)));
}

/** Validates a query and applies defaults and bounds to web_search parameters. */
export function normalizeRequest(params: SearchParams): SearchRequest {
  const query = params.query.trim();
  if (!query) throw new Error("Query cannot be empty");
  return {
    query,
    page: clampPage(params.page),
    categories: params.categories?.trim() || "general",
    language: params.language?.trim() || undefined,
    timeRange: params.time_range,
  };
}

/** Builds the SearXNG JSON search URL for a normalized request. */
export function buildSearchUrl(base: string, request: SearchRequest): URL {
  const url = new URL("search", `${base}/`);
  url.searchParams.set("q", request.query);
  url.searchParams.set("format", "json");
  url.searchParams.set("pageno", String(request.page));
  url.searchParams.set("categories", request.categories);
  if (request.language) url.searchParams.set("language", request.language);
  if (request.timeRange) url.searchParams.set("time_range", request.timeRange);
  return url;
}

/** Links a caller signal with a timeout and returns the signal plus cleanup. */
export function linkSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  let timer: NodeJS.Timeout | undefined;
  if (signal?.aborted) {
    controller.abort();
  } else {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function httpErrorMessage(response: Response, body: string, base: string): string {
  if (response.status === 403) {
    return `SearXNG refused the request (403): add "json" to search.formats on ${base}`;
  }
  return `SearXNG HTTP ${response.status} from ${base}: ${clean(body, ERROR_BODY_LIMIT) || response.statusText}`;
}

function requestError(err: unknown, base: string, timeoutMs: number): Error {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return new Error(`SearXNG request timed out after ${timeoutMs / 1000}s: ${base}`);
  }
  return new Error(`Could not reach SearXNG at ${base}: ${errMessage(err)}. Set SEARXNG_URL to the instance URL.`);
}

function parsePayload(text: string, base: string): SearxResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`SearXNG returned a non-JSON response from ${base} (is search.formats set?)`);
  }
  return parsed as SearxResponse;
}

/** Creates the default SearXNG client. */
export function createSearxngClient(options: SearxngOptions = {}): SearxngClient {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  return {
    async search(request, signal) {
      const base = resolveBaseUrl(env);
      const url = buildSearchUrl(base, request);
      const linked = linkSignals(signal, timeoutMs);
      let response: Response;
      let text: string;
      try {
        response = await fetchImpl(url, { signal: linked.signal, headers: { Accept: "application/json" } });
        text = await response.text();
      } catch (err) {
        if (signal?.aborted) throw asError(err);
        throw requestError(err, base, timeoutMs);
      } finally {
        linked.cleanup();
      }
      if (!response.ok) throw new Error(httpErrorMessage(response, text, base));
      return { payload: parsePayload(text, base), url };
    },
  };
}
