import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSearxngClient, type SearxngClient } from "./search.ts";
import { registerSearchTool } from "./search-tool.ts";

/** Registers web_search on pi, optionally using an injected SearXNG client. */
export function createSearxngExtension(pi: ExtensionAPI, deps: { client?: SearxngClient } = {}): void {
  registerSearchTool(pi, deps.client ?? createSearxngClient());
}

/** Default pi extension entry point. */
export default function searxng(pi: ExtensionAPI): void {
  createSearxngExtension(pi);
}
