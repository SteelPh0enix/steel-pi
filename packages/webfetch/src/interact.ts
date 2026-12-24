import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { type AgentBrowser, BROWSER_TIMEOUT_MS, CLOSE_TIMEOUT_MS, DEFAULT_SCROLL_PX } from "./agent-browser.ts";
import type { InteractAction, InteractParams } from "./params.ts";
import { normalizeUrl, readResult } from "./text.ts";
import type { FetchDetails } from "./types.ts";

/** Runs one web_interact action and returns its tool result. */
export type InteractHandler = (params: InteractParams, signal?: AbortSignal) => Promise<AgentToolResult<FetchDetails>>;

function ack(text: string, action: string) {
  return { content: [{ type: "text" as const, text }], details: { action, rendered: true } };
}

function requireTarget(target: string | undefined, action: string): string {
  const trimmed = target?.trim();
  if (!trimmed) throw new Error(`target (a @ref from snapshot or a CSS selector) is required for ${action}`);
  return trimmed;
}

async function doGoto(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  if (!params.url?.trim()) throw new Error("url is required for goto");
  await browser.callCli(["open", normalizeUrl(params.url)], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  const data = await browser.callJson(["read"], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return readResult(data.content ?? "", params.max_chars, {
    action: "goto",
    url: data.finalUrl ?? params.url,
    rendered: true,
  });
}

async function doSnapshot(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const args = ["snapshot", "-i", ...(params.urls ? ["-u"] : [])];
  const { stdout } = await browser.callCli(args, { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return readResult(stdout, params.max_chars, { action: "snapshot", rendered: true });
}

async function doClick(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const target = requireTarget(params.target, "click");
  await browser.callCli(["click", target], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return ack(`clicked ${target}`, "click");
}

async function doFill(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const target = requireTarget(params.target, "fill");
  if (!params.value) throw new Error("value is required for fill");
  await browser.callCli(["fill", target, params.value], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return ack(`filled ${target}`, "fill");
}

async function doPress(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const key = params.value?.trim();
  if (!key) throw new Error("value (key name) is required for press");
  await browser.callCli(["press", key], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return ack(`pressed ${key}`, "press");
}

async function doScroll(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const direction = params.direction ?? "down";
  const pixels = params.pixels !== undefined && params.pixels > 0 ? Math.trunc(params.pixels) : DEFAULT_SCROLL_PX;
  await browser.callCli(["scroll", direction, String(pixels)], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return ack(`scrolled ${direction} ${pixels}px`, "scroll");
}

async function doScreenshot(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const file = join(tmpdir(), `pi-webfetch-${Date.now()}.png`);
  try {
    await browser.callCli(
      [
        "screenshot",
        ...(params.full_page ? ["--full"] : []),
        ...(params.target?.trim() ? [params.target.trim()] : []),
        file,
      ],
      { timeoutMs: BROWSER_TIMEOUT_MS, signal },
    );
    const data = readFileSync(file).toString("base64");
    return {
      content: [
        { type: "text", text: `Screenshot of the rendered page (${Math.round(data.length / 1024)} KB base64 PNG)` },
        { type: "image", data, mimeType: "image/png" },
      ],
      details: { action: "screenshot", rendered: true },
    };
  } finally {
    rmSync(file, { force: true });
  }
}

async function doClose(
  browser: AgentBrowser,
  _params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  await browser.callCli(["close"], { timeoutMs: CLOSE_TIMEOUT_MS, signal });
  return ack("browser released", "close");
}

async function doText(
  browser: AgentBrowser,
  params: InteractParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<FetchDetails>> {
  const data = await browser.callJson(["read"], { timeoutMs: BROWSER_TIMEOUT_MS, signal });
  return readResult(data.content ?? "", params.max_chars, {
    action: "text",
    url: data.finalUrl,
    rendered: true,
  });
}

/** Builds the web_interact action handlers for a browser instance. */
export function createInteractHandlers(browser: AgentBrowser): Record<InteractAction, InteractHandler> {
  return {
    goto: (params, signal) => doGoto(browser, params, signal),
    snapshot: (params, signal) => doSnapshot(browser, params, signal),
    click: (params, signal) => doClick(browser, params, signal),
    fill: (params, signal) => doFill(browser, params, signal),
    press: (params, signal) => doPress(browser, params, signal),
    scroll: (params, signal) => doScroll(browser, params, signal),
    text: (params, signal) => doText(browser, params, signal),
    screenshot: (params, signal) => doScreenshot(browser, params, signal),
    close: (params, signal) => doClose(browser, params, signal),
  };
}
