import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { AgentBrowser } from "./agent-browser.ts";
import { asError, errMessage } from "./errors.ts";
import { fetchPage } from "./fetch.ts";
import { fetchParameters } from "./params.ts";
import { firstText, renderCancelled, renderError } from "./render.ts";
import {
  clean,
  cleanNewlines,
  formatChars,
  hostOf,
  normalizeUrl,
  PREVIEW_CHARS,
  readResult,
  readResultFromBody,
} from "./text.ts";
import type { CliData, FetchDetails } from "./types.ts";

interface DeliveryContext {
  data: CliData;
  url: string;
  rendered: boolean;
  maxChars?: number;
  saveTo?: string;
  cwd: string;
}

function writeFileSyncSafe(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function deliverSavedResult(
  { data, url, rendered, maxChars, cwd }: DeliveryContext,
  finalUrl: string,
  saveTarget: string,
): AgentToolResult<FetchDetails> {
  const body = cleanNewlines(data.content ?? "");
  const path = isAbsolute(saveTarget) ? saveTarget : resolve(cwd, saveTarget);
  try {
    writeFileSyncSafe(path, body);
  } catch (err) {
    const reason = `could not save to ${path}: ${errMessage(err)}`;
    const result = readResultFromBody(
      body,
      maxChars,
      { action: "fetch", url, finalUrl, status: data.status, rendered, error: reason },
      "re-run with filter=…, or a writable save_to=",
    );
    return {
      ...result,
      content: [
        { type: "text" as const, text: `${reason}. The body follows instead.\n\n${firstText(result.content) ?? ""}` },
      ],
    };
  }
  const preview = body.slice(0, PREVIEW_CHARS);
  return {
    content: [
      {
        type: "text",
        text: `Saved ${body.length} chars to ${path}\n\n${preview}${body.length > preview.length ? "\n…" : ""}`,
      },
    ],
    details: { action: "fetch", url, finalUrl, status: data.status, rendered, chars: body.length, savedTo: path },
  };
}

function deliverResult(context: DeliveryContext): AgentToolResult<FetchDetails> {
  const { data, url, rendered, maxChars, saveTo } = context;
  const finalUrl = data.finalUrl || data.url || url;
  const saveTarget = saveTo?.trim();
  if (saveTarget) return deliverSavedResult(context, finalUrl, saveTarget);
  return readResult(
    data.content ?? "",
    maxChars,
    { action: "fetch", url: finalUrl, status: data.status, rendered },
    "re-run with filter=… or save_to=…",
  );
}

/** Registers the web_fetch tool on the pi extension API. */
export function registerFetchTool(pi: ExtensionAPI, browser: AgentBrowser): void {
  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch a URL locally with a real browser: readable text, raw source, or heading outline",
    promptSnippet:
      "Fetch a URL (readable text / raw html / outline), rendering with headless Chromium when the site is behind a JS bot-wall (Anubis, Cloudflare)",
    promptGuidelines: [
      "Use web_fetch to read page content; web_search returns snippets only.",
      "Default mode=auto is enough: it tries the fast HTTP path and re-fetches through the browser when the site serves a bot challenge.",
      "Use format=html for the full source, format=outline for a cheap heading map of a long page, filter=… to pull only matching sections.",
      "Use save_to=… when the page must be inspected in chunks; then read the saved file with the read tool.",
      "If a page needs clicks or typing, switch to web_interact.",
    ],
    executionMode: "sequential",
    parameters: fetchParameters,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const url = normalizeUrl(params.url);
      const format = params.format ?? "text";
      const mode = params.mode ?? "auto";
      onUpdate?.({
        content: [{ type: "text", text: `Fetching ${hostOf(url)} (${mode}/${format})...` }],
        details: { action: "fetch", url },
      });

      let data: CliData;
      let rendered = false;
      try {
        const fetched = await fetchPage(browser, {
          mode,
          url,
          format,
          filter: params.filter,
          waitFor: params.wait_for,
          signal,
        });
        data = fetched.data;
        rendered = fetched.rendered;
      } catch (err) {
        if (signal?.aborted) {
          return {
            content: [{ type: "text" as const, text: "Fetch cancelled." }],
            details: { action: "fetch", url, cancelled: true },
          };
        }
        throw asError(err);
      }

      return deliverResult({ data, url, rendered, maxChars: params.max_chars, saveTo: params.save_to, cwd: ctx.cwd });
    },

    renderCall(args, theme) {
      const url = clean(String(args.url ?? ""), 60);
      const format = args.format && args.format !== "text" ? theme.fg("muted", ` ${args.format}`) : "";
      const mode = args.mode && args.mode !== "auto" ? theme.fg("dim", ` ${args.mode}`) : "";
      return new Text(theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("accent", url) + format + mode, 0, 0);
    },

    renderResult(result, { expanded }, theme, context) {
      const details = result.details as FetchDetails | undefined;
      if (details?.cancelled) return renderCancelled(theme);
      if (details?.error || context.isError) {
        return renderError(details?.error ?? firstText(result.content), theme);
      }
      const chars = details?.chars ?? 0;
      let status = theme.fg("success", `${formatChars(chars)}`);
      status += theme.fg("dim", ` ${details?.rendered ? "rendered" : "http"}`);
      if (details?.status) status += theme.fg("dim", ` ${details.status}`);
      if (details?.savedTo) status += theme.fg("dim", ` → ${details.savedTo}`);
      else if (details?.truncated) status += theme.fg("warning", " (truncated)");
      if (!expanded) return new Text(status, 0, 0);
      const text = firstText(result.content) ?? "";
      return new Text(`${status}\n${theme.fg("dim", clean(text, 800))}`, 0, 0);
    },
  });
}
