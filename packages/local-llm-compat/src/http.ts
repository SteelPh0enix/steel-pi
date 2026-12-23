import type { EngineContext } from "./types.ts";

/** Default timeout for each probe request in milliseconds. */
export const PROBE_TIMEOUT_MS = 2000;

/** Options for the JSON GET client used during probes and refreshes. */
export interface JsonClientOptions {
  /** Fetch implementation. */
  fetch: typeof fetch;
  /** Headers sent with every request. */
  headers?: Record<string, string>;
  /** Per-request timeout in milliseconds. */
  timeoutMs: number;
  /** Debug logger for failed requests. */
  debug: (message: string) => void;
}

/** Minimal JSON GET client used by engine adapters. */
export interface JsonClient {
  /** Fetches and parses JSON, returning undefined on any non-OK or failed request. */
  get<T>(url: string, signal?: AbortSignal): Promise<T | undefined>;
}

/** Normalizes a configured base URL into the server root used for probes. */
export function serverRoot(baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  url.search = "";
  url.hash = "";
  const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${url.origin}${path}`;
}

/** Creates a JSON GET client with a per-request timeout and failure logging. */
export function createJsonClient(options: JsonClientOptions): JsonClient {
  const { fetch, headers, timeoutMs, debug } = options;
  return {
    async get<T>(url: string, signal?: AbortSignal): Promise<T | undefined> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const response = await fetch(url, { signal: combined, headers });
        if (!response.ok) return undefined;
        return JSON.parse(await response.text()) as T;
      } catch (error) {
        debug(`${url}: ${String(error)}`);
        return undefined;
      }
    },
  };
}

/** Creates a memoized engine probe context for one server root. */
export function createEngineContext(root: string, client: JsonClient, debug: (message: string) => void): EngineContext {
  const cache = new Map<string, Promise<unknown>>();
  return {
    root,
    debug,
    getJson<T>(url: string, signal?: AbortSignal): Promise<T | undefined> {
      const cached = cache.get(url);
      if (cached) return cached as Promise<T | undefined>;
      const pending = client.get<T>(url, signal);
      cache.set(url, pending);
      return pending;
    },
  };
}
