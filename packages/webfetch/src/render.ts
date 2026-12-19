import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { clean } from "./text.ts";
import type { FetchDetails } from "./types.ts";

/** Returns the first text block from a tool result. */
export function firstText(content: AgentToolResult<FetchDetails>["content"]): string | undefined {
  return content.find((item) => item.type === "text")?.text;
}

/** Renders the cancelled tool result text. */
export function renderCancelled(theme: Theme): Text {
  return new Text(theme.fg("muted", "Cancelled"), 0, 0);
}

/** Renders a cleaned error tool result text. */
export function renderError(message: string | undefined, theme: Theme): Text {
  return new Text(theme.fg("error", `Error: ${clean(message ?? "Unknown error", 200)}`), 0, 0);
}
