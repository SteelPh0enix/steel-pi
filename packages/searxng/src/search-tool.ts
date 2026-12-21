import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { asError } from "./errors.ts";
import { searchParameters } from "./params.ts";
import { clampPage, normalizeRequest, type SearchResponse, type SearxngClient } from "./search.ts";
import { clean, collectResults, formatResults } from "./text.ts";
import type { SearchDetails, SearchRequest } from "./types.ts";

const QUERY_LABEL_LIMIT = 50;
const ERROR_LABEL_LIMIT = 200;
const EXPANDED_PREVIEW_LIMIT = 600;

function cancelledResult(request: SearchRequest): AgentToolResult<SearchDetails> {
  return {
    content: [{ type: "text" as const, text: "Search cancelled." }],
    details: { query: request.query, page: request.page, returned: 0, cancelled: true },
  };
}

function buildResult(request: SearchRequest, response: SearchResponse): AgentToolResult<SearchDetails> {
  const { payload, url } = response;
  const results = collectResults(Array.isArray(payload.results) ? payload.results : []);
  const engineErrors = Array.isArray(payload.unresponsive_engines) ? payload.unresponsive_engines : [];
  const formatted = formatResults({ query: request.query, page: request.page, results, engineErrors });
  return {
    content: [{ type: "text" as const, text: formatted.text }],
    details: {
      query: request.query,
      page: request.page,
      returned: results.length,
      possiblyMore: formatted.possiblyMore,
      url: url.toString(),
    },
  };
}

function statusText(details: SearchDetails | undefined, theme: Theme): string {
  const count = details?.returned ?? 0;
  let status = theme.fg("success", `${count} ${count === 1 ? "result" : "results"}`);
  if (details) status += theme.fg("dim", ` (page ${details.page}${details.possiblyMore ? "+" : ""})`);
  return status;
}

/** Registers the web_search tool on the pi extension API. */
export function registerSearchTool(pi: ExtensionAPI, client: SearxngClient): void {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web via the self-hosted SearXNG instance",
    promptSnippet: "Search the web via self-hosted SearXNG; returns one page of up to 10 aggregated results",
    promptGuidelines: [
      "Use web_search when current web information would help answer the user's request.",
      "web_search returns one page of up to 10 results per call; page through with the page parameter instead of rephrasing the query.",
      "web_search gives snippets only; fetch page bodies with web_fetch (never bash and curl).",
    ],
    parameters: searchParameters,

    async execute(_toolCallId, params, signal, onUpdate) {
      const request = normalizeRequest(params);
      onUpdate?.({
        content: [{ type: "text", text: `Searching SearXNG for "${request.query}" (page ${request.page})...` }],
        details: { query: request.query, page: request.page, returned: 0 },
      });
      let response: SearchResponse;
      try {
        response = await client.search(request, signal);
      } catch (err) {
        if (signal?.aborted) return cancelledResult(request);
        throw asError(err);
      }
      return buildResult(request, response);
    },

    renderCall(args, theme) {
      const query = clean(args.query, QUERY_LABEL_LIMIT);
      const page = clampPage(args.page);
      const pageSuffix = page > 1 ? theme.fg("muted", ` p${page}`) : "";
      return new Text(
        theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("accent", `"${query}"`) + pageSuffix,
        0,
        0,
      );
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      if (isPartial) return new Text(theme.fg("accent", "Searching..."), 0, 0);
      const details = result.details as SearchDetails | undefined;
      if (details?.cancelled) return new Text(theme.fg("muted", "Cancelled"), 0, 0);
      const text = result.content.find((item) => item.type === "text")?.text ?? "";
      if (context.isError) {
        const message = clean(text || "Unknown error", ERROR_LABEL_LIMIT);
        return new Text(theme.fg("error", `Error: ${message}`), 0, 0);
      }
      const status = statusText(details, theme);
      if (!expanded) return new Text(status, 0, 0);
      return new Text(`${status}\n${theme.fg("dim", clean(text, EXPANDED_PREVIEW_LIMIT))}`, 0, 0);
    },
  });
}
