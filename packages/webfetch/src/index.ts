import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AgentBrowser, createAgentBrowser } from "./agent-browser.ts";
import { registerFetchTool } from "./fetch-tool.ts";
import { registerInteractTool } from "./interact-tool.ts";

/** Registers web_fetch and web_interact on pi, optionally using an injected browser. */
export function createWebfetchExtension(pi: ExtensionAPI, deps: { browser?: AgentBrowser } = {}): void {
  const browser = deps.browser ?? createAgentBrowser();
  registerFetchTool(pi, browser);
  registerInteractTool(pi, browser);
}

/** Default pi extension entry point. */
export default function webfetch(pi: ExtensionAPI): void {
  createWebfetchExtension(pi);
}
