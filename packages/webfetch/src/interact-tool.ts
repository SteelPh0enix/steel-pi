import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { AgentBrowser } from "./agent-browser.ts";
import { asError } from "./errors.ts";
import { createInteractHandlers } from "./interact.ts";
import { interactParameters } from "./params.ts";
import { firstText, renderCancelled, renderError } from "./render.ts";
import { clean, formatChars } from "./text.ts";
import type { FetchDetails } from "./types.ts";

/** Registers the web_interact tool on the pi extension API. */
export function registerInteractTool(pi: ExtensionAPI, browser: AgentBrowser): void {
  const handlers = createInteractHandlers(browser);

  pi.registerTool({
    name: "web_interact",
    label: "Web Interact",
    description: "Drive a rendered browser page: navigate, snapshot, click, fill, press, scroll, screenshot",
    promptSnippet:
      "Drive a headless Chromium page when clicking or typing is required (snapshot gives @refs for targets)",
    promptGuidelines: [
      "web_interact acts on one shared session: goto first, then snapshot -i to get @refs, then act on those refs.",
      "Take a fresh snapshot after navigation or any layout change; refs go stale otherwise.",
      "Prefer web_fetch for reading content; use web_interact only when interaction is required.",
    ],
    executionMode: "sequential",
    parameters: interactParameters,

    async execute(_toolCallId, params, signal, onUpdate) {
      const action = params.action;
      onUpdate?.({ content: [{ type: "text", text: `web_interact: ${action}...` }], details: { action } });

      try {
        return await handlers[action](params, signal);
      } catch (err) {
        if (signal?.aborted) {
          return {
            content: [{ type: "text" as const, text: "Interaction cancelled." }],
            details: { action, cancelled: true },
          };
        }
        throw asError(err);
      }
    },

    renderCall(args, theme) {
      const action = clean(String(args.action ?? ""), 20);
      const target = args.target
        ? theme.fg("muted", ` ${clean(String(args.target), 30)}`)
        : args.url
          ? theme.fg("muted", ` ${clean(String(args.url), 30)}`)
          : "";
      return new Text(theme.fg("toolTitle", theme.bold("web_interact ")) + theme.fg("accent", action) + target, 0, 0);
    },

    renderResult(result, { expanded }, theme, context) {
      const details = result.details as FetchDetails | undefined;
      if (details?.cancelled) return renderCancelled(theme);
      if (context.isError) return renderError(firstText(result.content), theme);
      const chars = details?.chars;
      let status = chars ? theme.fg("success", `${formatChars(chars)} read`) : theme.fg("success", "done");
      if (details?.truncated) status += theme.fg("warning", " (truncated)");
      if (!expanded) return new Text(status, 0, 0);
      const text = firstText(result.content) ?? "";
      return new Text(`${status}\n${theme.fg("dim", clean(text, 600))}`, 0, 0);
    },
  });
}
