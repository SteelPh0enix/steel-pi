import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDebug } from "./debug.ts";
import { mountFooter } from "./footer.ts";
import { full, percent } from "./format.ts";
import { legend } from "./legend.ts";
import { createFooterState, isInteractive, type SteelUiDeps } from "./state.ts";

/** Options for creating the steel-ui extension; the same seams as the state factory's deps. */
export type SteelUiExtensionOptions = SteelUiDeps;

/** Creates the steel-ui extension and wires it to pi's events and the `/steel-ui` command. */
export function createSteelUiExtension(pi: ExtensionAPI, options: SteelUiExtensionOptions = {}): void {
  const env = options.env ?? process.env;
  const debug = options.debug ?? createDebug(env, (text) => process.stderr.write(text));
  const state = createFooterState({ ...options, debug });

  // A server whose engine settles gets the footer decision remade: mounted while supported or unknown, handed
  // back to pi once it settles as none of the three engines.
  const onSettled = (): void => {
    const ctx = state.ctxSafe();
    if (ctx) mountFooter(state, ctx);
    else state.paint(false);
  };

  pi.on("session_start", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.resetAll();
    state.trackModel(ctx, onSettled);
    mountFooter(state, ctx);
  });

  // A new model is a different machine: nothing measured on the old one may leak into these cells.
  pi.on("model_select", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.resetAll();
    state.trackModel(ctx, onSettled);
    mountFooter(state, ctx);
    state.paint(false);
  });

  pi.on("before_provider_request", (event, ctx) => state.startRequest(event.payload as Record<string, unknown>, ctx));

  pi.on("provider_stream_event", (event, ctx) => {
    if (isInteractive(ctx)) state.observeStream(event.data);
  });

  pi.on("agent_end", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.stopPolling();
    state.finishRequest();
    state.paint(false);
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.beginCompaction({ reason: event.reason, tokensBefore: event.preparation.tokensBefore });
  });

  // A successful compaction rebuilds the context, so `endCompaction` drops the request that led to it; a failed or
  // aborted one changed nothing and only has to stop the indicator.
  pi.on("session_compact", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.endCompaction(true);
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.endCompaction(false);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (!isInteractive(ctx)) return;
    state.shutdown();
    ctx.ui.setFooter(undefined);
  });

  pi.registerCommand("steel-ui", {
    description:
      "supported-engine footer: /steel-ui prints its state, /steel-ui info explains every indicator, /steel-ui reset zeroes the counters",
    getArgumentCompletions: (prefix) => {
      const args = ["info", "reset"].filter((a) => a.startsWith(prefix));
      return args.length > 0 ? args.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "reset") {
        state.resetAll();
        ctx.ui.notify("steel-ui: request counter and speed history cleared", "info");
      } else if (arg === "info") {
        // pi wraps its status text in dim, which would leave the whole list faint; every run of the legend is
        // coloured by hand, so the status styling is dropped before the first line.
        ctx.ui.notify(`\x1b[0m${legend(ctx.ui.theme, state.width() || 78)}`, "info");
      } else {
        const v = state.view();
        ctx.ui.notify(
          v === undefined
            ? "steel-ui: not on a supported engine (llama.cpp, Gufo, Crucible), pi's footer is back"
            : `steel-ui: ${v.facts.reqs} requests, ${v.facts.pp === undefined ? "—" : Math.round(v.facts.pp)} pp, ${v.facts.tg === undefined ? "—" : Math.round(v.facts.tg)} tg t/s, engine ${state.engineOfModel() ?? "detecting"}, host ${v.facts.host}, bar ${percent(v.used ?? 0, v.total)} of ${full(v.total)}`,
          "info",
        );
      }
      state.paint(false);
    },
  });
}

/** Default pi extension entry point. */
export default function steelUi(pi: ExtensionAPI): void {
  createSteelUiExtension(pi);
}
