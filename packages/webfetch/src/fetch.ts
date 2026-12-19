import { type AgentBrowser, BROWSER_TIMEOUT_MS, HTTP_TIMEOUT_MS } from "./agent-browser.ts";
import { errMessage } from "./errors.ts";
import type { FetchMode, Format } from "./params.ts";
import type { CliData, FetchRequest } from "./types.ts";

const BOT_WALL =
  /making sure you're not a bot|oh noes!|just a moment|checking your browser|verify you are human|attention required|enable javascript|pardon our interruption|error code [0-9a-f]{12,}/i;
const FORMAT_FLAGS: Record<Format, string[]> = {
  text: [],
  html: ["--raw"],
  outline: ["--outline"],
};

/** Fetch parameters with a resolved fetch mode. */
export interface FetchPageParams extends FetchRequest {
  /** Fetch path to use: HTTP, rendered browser, or automatic fallback. */
  mode: FetchMode;
}

/** Result of a fetch path. */
export interface FetchResult {
  /** CLI data returned by the final read. */
  data: CliData;
  /** Whether the final read used the rendered browser path. */
  rendered: boolean;
}

/** Builds the read command flags for a format and optional filter. */
export function readFlags(format: Format, filter?: string): string[] {
  const flags = [...FORMAT_FLAGS[format]];
  return filter?.trim() ? [...flags, "--filter", filter.trim()] : flags;
}

/** Reports whether HTTP content is empty or matches a known bot-wall phrase. */
export function needsRender(content: string): boolean {
  return content.trim().length === 0 || BOT_WALL.test(content);
}

async function fetchHttp(browser: AgentBrowser, req: FetchRequest): Promise<FetchResult> {
  const data = await browser.callJson(["read", req.url, ...readFlags(req.format, req.filter)], {
    timeoutMs: HTTP_TIMEOUT_MS,
    signal: req.signal,
  });
  return { data, rendered: false };
}

async function fetchRendered(browser: AgentBrowser, req: FetchRequest): Promise<FetchResult> {
  await browser.callCli(["open", req.url], { timeoutMs: BROWSER_TIMEOUT_MS, signal: req.signal });
  if (req.waitFor?.trim()) {
    await browser.callCli(["wait", "--text", req.waitFor.trim()], {
      timeoutMs: BROWSER_TIMEOUT_MS,
      signal: req.signal,
    });
  }
  const data = await browser.callJson(["read", ...readFlags(req.format, req.filter)], {
    timeoutMs: BROWSER_TIMEOUT_MS,
    signal: req.signal,
  });
  return { data, rendered: true };
}

async function fetchAuto(browser: AgentBrowser, req: FetchRequest): Promise<FetchResult> {
  let httpError: unknown;
  try {
    const viaHttp = await fetchHttp(browser, req);
    if (req.format !== "text" || !needsRender(viaHttp.data.content ?? "")) return viaHttp;
  } catch (err) {
    httpError = err;
  }
  try {
    return await fetchRendered(browser, req);
  } catch (renderError) {
    if (!httpError) throw renderError;
    throw new Error(`${errMessage(httpError)} (browser render failed: ${errMessage(renderError)})`);
  }
}

const FETCHERS: Record<FetchMode, (browser: AgentBrowser, req: FetchRequest) => Promise<FetchResult>> = {
  http: fetchHttp,
  browser: fetchRendered,
  auto: fetchAuto,
};

/** Fetches a page using http, browser, or auto mode. */
export function fetchPage(browser: AgentBrowser, params: FetchPageParams): Promise<FetchResult> {
  return FETCHERS[params.mode](browser, params);
}
