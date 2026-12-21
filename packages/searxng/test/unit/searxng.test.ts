import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import searxng, { createSearxngExtension } from "../../src/index.ts";
import type { SearxngClient } from "../../src/search.ts";
import type { SearchRequest, SearxResponse } from "../../src/types.ts";

interface AgentResult {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
}

interface RenderComponent {
  render(width: number): readonly string[];
}

interface ThemeStub {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type Execute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onUpdate: ((partial: AgentResult) => void) | undefined,
  ctx: { cwd: string },
) => Promise<AgentResult>;

interface CapturedTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: Execute;
  renderCall?: (args: Record<string, unknown>, theme: ThemeStub) => RenderComponent;
  renderResult?: (
    result: AgentResult,
    options: { expanded: boolean; isPartial: boolean },
    theme: ThemeStub,
    context: { isError: boolean },
  ) => RenderComponent;
}

const theme: ThemeStub = {
  fg: (color, text) => `{${color}:${text}}`,
  bold: (text) => `*${text}*`,
};

function captureTools(register: (pi: ExtensionAPI) => void): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (tool: unknown) => {
      const captured = tool as CapturedTool;
      tools.set(captured.name, captured);
    },
  } as unknown as ExtensionAPI;
  register(pi);
  return tools;
}

const defaultTool = captureTools(searxng).get("web_search");
if (!defaultTool) throw new Error("searxng did not register web_search");

function executeWith(client: SearxngClient): CapturedTool {
  const tool = captureTools((pi) => createSearxngExtension(pi, { client })).get("web_search");
  if (!tool) throw new Error("searxng did not register web_search");
  return tool;
}

function textOf(result: AgentResult): string {
  const block = result.content.find((item) => item.type === "text");
  if (!block || typeof block.text !== "string") throw new Error("result has no text block");
  return block.text;
}

function renderComponent(component: RenderComponent): string {
  return component
    .render(1000)
    .map((line) => line.trimEnd())
    .join("\n");
}

function renderCall(tool: CapturedTool, args: Record<string, unknown>): string {
  if (!tool.renderCall) throw new Error(`${tool.name} has no renderCall`);
  return renderComponent(tool.renderCall(args, theme));
}

function renderResult(
  tool: CapturedTool,
  result: AgentResult,
  options: { expanded?: boolean; isPartial?: boolean; isError?: boolean } = {},
): string {
  if (!tool.renderResult) throw new Error(`${tool.name} has no renderResult`);
  return renderComponent(
    tool.renderResult(result, { expanded: options.expanded ?? false, isPartial: options.isPartial ?? false }, theme, {
      isError: options.isError ?? false,
    }),
  );
}

/**
 * GIVEN the searxng extension loaded into a fake pi API,
 *
 * WHEN the registered web_search metadata and schema are inspected,
 *
 * THEN the metadata is preserved AND the schema exposes all search parameters.
 */
test("web_search tool metadata and schema are preserved", () => {
  assert.equal(defaultTool.name, "web_search");
  assert.equal(defaultTool.label, "Web Search");
  assert.equal(defaultTool.description, "Search the web via the self-hosted SearXNG instance");
  assert.equal(
    defaultTool.promptSnippet,
    "Search the web via self-hosted SearXNG; returns one page of up to 10 aggregated results",
  );
  assert.equal(defaultTool.promptGuidelines?.length, 3);
  const schema = defaultTool.parameters as {
    type?: string;
    required?: string[];
    properties?: Record<string, { description?: string; minimum?: number; maximum?: number }>;
  };
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.required, ["query"]);
  assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), [
    "categories",
    "language",
    "page",
    "query",
    "time_range",
  ]);
  assert.equal(schema.properties?.page?.minimum, 1);
  assert.equal(schema.properties?.page?.maximum, 10);
  assert.equal(schema.properties?.query?.description, "Search query");
});

/**
 * GIVEN an injected client that records requests and returns results,
 *
 * WHEN web_search executes with padded parameters and an update callback,
 *
 * THEN the client receives the normalized request, AND the tool returns
 *      formatted text with result details and partial updates.
 */
test("web_search executes with a normalized request and formats results", async () => {
  const requests: SearchRequest[] = [];
  const updates: AgentResult[] = [];
  const client: SearxngClient = {
    async search(request, signal) {
      assert.equal(signal, undefined);
      requests.push(request);
      return {
        payload: {
          results: [
            {
              title: "Pi docs",
              url: "https://pi.dev",
              content: "Agent harness",
              engines: ["google"],
              publishedDate: "2026-12-21T00:00:00Z",
            },
            { title: "Pi docs", url: "https://pi.dev/" },
          ],
          unresponsive_engines: [["bing", "timeout"]],
        },
        url: new URL("http://searx.test/search?q=pi"),
      };
    },
  };
  const result = await executeWith(client).execute(
    "test-call",
    { query: "  pi  ", page: 2, categories: " news ", language: " en ", time_range: "week" },
    undefined,
    (partial) => updates.push(partial),
    { cwd: process.cwd() },
  );
  assert.deepEqual(requests, [{ query: "pi", page: 2, categories: "news", language: "en", timeRange: "week" }]);
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0]?.content, [{ type: "text", text: 'Searching SearXNG for "pi" (page 2)...' }]);
  assert.deepEqual(updates[0]?.details, { query: "pi", page: 2, returned: 0 });
  assert.deepEqual(result.details, {
    query: "pi",
    page: 2,
    returned: 1,
    possiblyMore: false,
    url: "http://searx.test/search?q=pi",
  });
  assert.match(textOf(result), /^1\. Pi docs\n {3}https:\/\/pi\.dev\n {3}Agent harness\n/);
  assert.match(textOf(result), /Unresponsive engines: bing \(timeout\)$/);
});

/**
 * GIVEN a client returning malformed result and engine-error fields,
 *
 * WHEN web_search executes without an update callback,
 *
 * THEN it treats both as empty and returns the empty-page text.
 */
test("web_search treats malformed payload fields as empty", async () => {
  const client: SearxngClient = {
    search: async () => ({
      payload: { results: "nope", unresponsive_engines: "nope" } as unknown as SearxResponse,
      url: new URL("http://searx.test/search?q=none"),
    }),
  };
  const result = await executeWith(client).execute("test-call", { query: "none" }, undefined, undefined, {
    cwd: process.cwd(),
  });
  assert.equal(textOf(result), 'No results for "none" on page 1.');
  assert.deepEqual(result.details, {
    query: "none",
    page: 1,
    returned: 0,
    possiblyMore: false,
    url: "http://searx.test/search?q=none",
  });
});

/**
 * GIVEN a whitespace-only query,
 *
 * WHEN web_search executes,
 *
 * THEN it rejects before calling the client.
 */
test("web_search rejects an empty query", async () => {
  const client: SearxngClient = {
    search: async () => {
      throw new Error("should not search");
    },
  };
  await assert.rejects(
    executeWith(client).execute("test-call", { query: "   " }, undefined, undefined, { cwd: process.cwd() }),
    /Query cannot be empty/,
  );
});

/**
 * GIVEN a caller signal that is already aborted and a client rejecting with AbortError,
 *
 * WHEN web_search executes,
 *
 * THEN it returns the cancelled result with cancelled details.
 */
test("web_search returns cancelled result when the caller aborts", async () => {
  const controller = new AbortController();
  controller.abort();
  const client: SearxngClient = {
    async search(_request, signal) {
      assert.equal(signal, controller.signal);
      throw new DOMException("aborted", "AbortError");
    },
  };
  const result = await executeWith(client).execute("test-call", { query: "cancel" }, controller.signal, undefined, {
    cwd: process.cwd(),
  });
  assert.equal(textOf(result), "Search cancelled.");
  assert.deepEqual(result.details, { query: "cancel", page: 1, returned: 0, cancelled: true });
});

/**
 * GIVEN clients rejecting with an Error and with a plain string,
 *
 * WHEN web_search executes,
 *
 * THEN both failures are rethrown as Errors with their messages.
 */
test("web_search rethrows client failures", async () => {
  const errorClient: SearxngClient = {
    search: async () => {
      throw new Error("boom");
    },
  };
  await assert.rejects(
    executeWith(errorClient).execute("test-call", { query: "fail" }, undefined, undefined, { cwd: process.cwd() }),
    /boom/,
  );
  const stringClient: SearxngClient = {
    search: () => Promise.reject("plain failure"),
  };
  await assert.rejects(
    executeWith(stringClient).execute("test-call", { query: "fail" }, undefined, undefined, { cwd: process.cwd() }),
    /plain failure/,
  );
});

/**
 * GIVEN renderCall arguments with defaults, padded text, AND out-of-range pages,
 *
 * WHEN web_search renderCall formats them,
 *
 * THEN the query is cleaned and quoted with the clamped page suffix.
 */
test("web_search renderCall shows quoted query and page suffix", () => {
  assert.equal(renderCall(defaultTool, { query: "rust" }), '{toolTitle:*web_search *}{accent:"rust"}');
  assert.equal(
    renderCall(defaultTool, { query: "  rust\nsearch  ", page: 2 }),
    '{toolTitle:*web_search *}{accent:"rust search"}{muted: p2}',
  );
  const longQuery = "q".repeat(60);
  assert.equal(
    renderCall(defaultTool, { query: longQuery, page: 12 }),
    `{toolTitle:*web_search *}{accent:"${"q".repeat(49)}…"}{muted: p10}`,
  );
});

/**
 * GIVEN partial, cancelled, and erroneous results,
 *
 * WHEN web_search renderResult formats them,
 *
 * THEN it renders the matching status and cleaned error text.
 */
test("web_search renderResult formats partial, cancelled, and error states", () => {
  assert.equal(renderResult(defaultTool, { content: [] }, { isPartial: true }), "{accent:Searching...}");
  assert.equal(
    renderResult(defaultTool, {
      content: [],
      details: { query: "q", page: 1, returned: 0, cancelled: true },
    }),
    "{muted:Cancelled}",
  );
  assert.equal(
    renderResult(defaultTool, { content: [{ type: "text", text: "boom" }] }, { isError: true }),
    "{error:Error: boom}",
  );
  assert.equal(renderResult(defaultTool, { content: [] }, { isError: true }), "{error:Error: Unknown error}");
  assert.equal(
    renderResult(defaultTool, { content: [{ type: "text", text: `exploded ${"x".repeat(300)}` }] }, { isError: true }),
    `{error:Error: exploded ${"x".repeat(190)}…}`,
  );
});

/**
 * GIVEN successful results in collapsed and expanded views, AND missing details,
 *
 * WHEN web_search renderResult formats them,
 *
 * THEN it renders counts, page suffixes, AND truncated previews.
 */
test("web_search renderResult formats status and expanded previews", () => {
  const oneResult: AgentResult = {
    content: [{ type: "text", text: "  1. First\n  lots\tspace  " }],
    details: { query: "q", page: 2, returned: 1, possiblyMore: true },
  };
  assert.equal(renderResult(defaultTool, oneResult), "{success:1 result}{dim: (page 2+)}");
  assert.equal(
    renderResult(defaultTool, oneResult, { expanded: true }),
    "{success:1 result}{dim: (page 2+)}\n{dim:1. First lots space}",
  );
  const manyResults: AgentResult = {
    content: [{ type: "text", text: "results" }],
    details: { query: "q", page: 1, returned: 3 },
  };
  assert.equal(renderResult(defaultTool, manyResults), "{success:3 results}{dim: (page 1)}");
  assert.equal(renderResult(defaultTool, { content: [] }, { expanded: true }), "{success:0 results}\n{dim:}");
  const longResult: AgentResult = {
    content: [{ type: "text", text: "x".repeat(700) }],
    details: { query: "q", page: 1, returned: 11 },
  };
  assert.equal(
    renderResult(defaultTool, longResult, { expanded: true }),
    `{success:11 results}{dim: (page 1)}\n{dim:${"x".repeat(599)}…}`,
  );
});
