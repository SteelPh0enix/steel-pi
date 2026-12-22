import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import webfetch from "../../src/index.ts";

interface AgentResult {
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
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
  executionMode?: string;
  parameters: unknown;
  execute: Execute;
  renderCall?: (args: Record<string, unknown>, theme: ThemeStub) => RenderComponent;
  renderResult?: (
    result: AgentResult,
    options: { expanded: boolean },
    theme: ThemeStub,
    context: { isError: boolean },
  ) => RenderComponent;
}

interface LogEntry {
  argv: string[];
  env: Record<string, string | null>;
}

const fixtureBin = fileURLToPath(new URL("../fixtures/fake-agent-browser.mjs", import.meta.url));
const baseDir = mkdtempSync(join(tmpdir(), "webfetch-unit-"));
const logFile = join(baseDir, "fake-agent-browser.log");
const readyFile = join(baseDir, "fake-agent-browser.ready");
writeFileSync(logFile, "");

const theme: ThemeStub = {
  fg: (color, text) => `{${color}:${text}}`,
  bold: (text) => `*${text}*`,
};

const envKeys = [
  "PI_WEBFETCH_BIN",
  "PI_WEBFETCH_BROWSER",
  "PI_WEBFETCH_PROFILE",
  "FAKE_AB_LOG",
  "FAKE_AB_READY_FILE",
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_URL",
  "AI_GATEWAY_MODEL",
  "AGENT_BROWSER_EXECUTABLE_PATH",
  "AGENT_BROWSER_USER_AGENT",
  "AGENT_BROWSER_IDLE_TIMEOUT_MS",
];
const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

process.env.PI_WEBFETCH_BIN = fixtureBin;
process.env.PI_WEBFETCH_BROWSER = fixtureBin;
process.env.FAKE_AB_LOG = logFile;
process.env.FAKE_AB_READY_FILE = readyFile;
process.env.AI_GATEWAY_API_KEY = "gateway-secret";
process.env.AI_GATEWAY_URL = "https://gateway.invalid";
process.env.AI_GATEWAY_MODEL = "gateway-model";
delete process.env.AGENT_BROWSER_EXECUTABLE_PATH;
delete process.env.AGENT_BROWSER_USER_AGENT;
delete process.env.AGENT_BROWSER_IDLE_TIMEOUT_MS;

after(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(baseDir, { recursive: true, force: true });
});

async function waitForReadyFile(): Promise<void> {
  if (existsSync(readyFile)) return;
  const watcher = watch(baseDir);
  try {
    while (!existsSync(readyFile)) {
      await once(watcher, "change");
    }
  } finally {
    watcher.close();
  }
}

async function abortWhenReady(controller: AbortController): Promise<void> {
  rmSync(readyFile, { force: true });
  const ready = waitForReadyFile();
  await ready;
  controller.abort();
}

function captureTools(): Map<string, CapturedTool> {
  const tools = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (tool: unknown) => {
      const captured = tool as CapturedTool;
      tools.set(captured.name, captured);
    },
  } as unknown as ExtensionAPI;
  webfetch(pi);
  return tools;
}

const tools = captureTools();
const fetchTool = tools.get("web_fetch");
const interactTool = tools.get("web_interact");
if (!fetchTool || !interactTool) throw new Error("webfetch did not register both tools");

function resetLog(): void {
  writeFileSync(logFile, "");
}

function readLog(): LogEntry[] {
  const text = readFileSync(logFile, "utf8").trim();
  if (!text) return [];
  return text.split("\n").map((line) => JSON.parse(line) as LogEntry);
}

function agentCalls(): LogEntry[] {
  return readLog().filter((entry) => entry.argv.includes("--session"));
}

async function withCase<T>(fn: (dirs: { dir: string; profile: string; cwd: string }) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(baseDir, "case-"));
  const profile = join(dir, "profile");
  const cwd = join(dir, "cwd");
  mkdirSync(cwd);
  const previousProfile = process.env.PI_WEBFETCH_PROFILE;
  process.env.PI_WEBFETCH_PROFILE = profile;
  try {
    return await fn({ dir, profile, cwd });
  } finally {
    if (previousProfile === undefined) delete process.env.PI_WEBFETCH_PROFILE;
    else process.env.PI_WEBFETCH_PROFILE = previousProfile;
    rmSync(dir, { recursive: true, force: true });
  }
}

function executeTool(
  tool: CapturedTool,
  params: Record<string, unknown>,
  options: { cwd?: string; signal?: AbortSignal; onUpdate?: (partial: AgentResult) => void } = {},
): Promise<AgentResult> {
  return tool.execute("test-call", params, options.signal, options.onUpdate, {
    cwd: options.cwd ?? process.cwd(),
  });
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

function renderResult(tool: CapturedTool, result: AgentResult, expanded: boolean, isError = false): string {
  if (!tool.renderResult) throw new Error(`${tool.name} has no renderResult`);
  return renderComponent(tool.renderResult(result, { expanded }, theme, { isError }));
}

function expectedFetchSchema() {
  return {
    type: "object",
    required: ["url"],
    properties: {
      url: { type: "string", description: "URL to fetch (https:// added when omitted)" },
      format: {
        anyOf: [
          { type: "string", const: "text" },
          { type: "string", const: "html" },
          { type: "string", const: "outline" },
        ],
        description: "text = readable text (default), html = raw response body, outline = heading outline",
      },
      mode: {
        anyOf: [
          { type: "string", const: "auto" },
          { type: "string", const: "http" },
          { type: "string", const: "browser" },
        ],
        description: "auto = HTTP then browser on bot-wall (default), http = never render, browser = always render",
      },
      filter: { type: "string", description: "Return only sections matching this text" },
      wait_for: { type: "string", description: "Rendered mode only: wait for this text to appear before reading" },
      max_chars: { type: "number", description: "Truncate output at N characters (default 20000)" },
      save_to: { type: "string", description: "Write the result to this path instead of returning it in full" },
    },
  };
}

function expectedInteractSchema() {
  return {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        anyOf: [
          { type: "string", const: "goto" },
          { type: "string", const: "snapshot" },
          { type: "string", const: "click" },
          { type: "string", const: "fill" },
          { type: "string", const: "press" },
          { type: "string", const: "scroll" },
          { type: "string", const: "text" },
          { type: "string", const: "screenshot" },
          { type: "string", const: "close" },
        ],
        description:
          "goto=navigate, snapshot=a11y tree with @refs, click/fill/press/scroll=act, text=read current page, screenshot=viewport image, close=release browser",
      },
      url: { type: "string", description: "URL for goto" },
      target: { type: "string", description: "Ref from snapshot (@e12) or CSS selector, for click/fill/screenshot" },
      value: { type: "string", description: "Text for fill, key name for press (e.g. Enter)" },
      direction: {
        anyOf: [
          { type: "string", const: "up" },
          { type: "string", const: "down" },
          { type: "string", const: "left" },
          { type: "string", const: "right" },
        ],
        description: "Scroll direction (default down)",
      },
      pixels: { type: "number", description: "Scroll amount in pixels (default 600)" },
      urls: { type: "boolean", description: "snapshot: include link hrefs" },
      full_page: { type: "boolean", description: "screenshot: capture the whole page" },
      max_chars: { type: "number", description: "Truncate returned text at N characters (default 20000)" },
    },
  };
}

function assertFetchMetadata(tool: CapturedTool): void {
  assert.deepEqual(
    {
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      promptGuidelines: tool.promptGuidelines,
      executionMode: tool.executionMode,
      parameters: JSON.parse(JSON.stringify(tool.parameters)) as unknown,
    },
    {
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
      parameters: expectedFetchSchema(),
    },
  );
}

function assertInteractMetadata(tool: CapturedTool): void {
  assert.deepEqual(
    {
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptSnippet: tool.promptSnippet,
      promptGuidelines: tool.promptGuidelines,
      executionMode: tool.executionMode,
      parameters: JSON.parse(JSON.stringify(tool.parameters)) as unknown,
    },
    {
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
      parameters: expectedInteractSchema(),
    },
  );
}

/**
 * GIVEN the webfetch extension loaded into a fake pi API,
 *
 * WHEN its tools are inspected,
 *
 * THEN web_fetch and web_interact keep their exact metadata and parameter schemas.
 */
test("web_fetch tool metadata and schema are preserved", () => {
  assertFetchMetadata(fetchTool);
  assertInteractMetadata(interactTool);
});

/**
 * GIVEN a local fixture CLI and disabled browser detection,
 *
 * WHEN web_fetch fetches a normalized URL over HTTP in auto mode,
 *
 * THEN it emits progress, returns the HTTP body, and leaves the browser unused.
 */
test("web_fetch fetches a normalized URL over HTTP", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const updates: AgentResult[] = [];
    const result = await executeTool(
      fetchTool,
      { url: "  example.test/page  " },
      { cwd, onUpdate: (partial) => updates.push(partial) },
    );

    assert.deepEqual(updates, [
      {
        content: [{ type: "text", text: "Fetching example.test (auto/text)..." }],
        details: { action: "fetch", url: "https://example.test/page" },
      },
    ]);
    assert.equal(textOf(result), "HTTP_PAGE_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "https://example.test/page",
      status: 200,
      rendered: false,
      chars: 16,
      truncated: false,
    });
    const calls = agentCalls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv.slice(-3), ["read", "https://example.test/page", "--json"]);
    assert.equal(calls[0].argv.includes("open"), false);
  });
});

/**
 * GIVEN an HTTP response that redirects to another URL,
 *
 * WHEN web_fetch returns the page,
 *
 * THEN the result reports the final URL.
 */
test("web_fetch reports the final URL after redirect", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/redirect", mode: "http" }, { cwd });
    assert.equal(textOf(result), "REDIRECT_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/new",
      status: 200,
      rendered: false,
      chars: 15,
      truncated: false,
    });
  });
});

/**
 * GIVEN a page whose HTTP body is a bot challenge,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it opens the page in the browser and returns the rendered body.
 */
test("web_fetch falls back to rendered path on bot wall", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(fetchTool, { url: "http://example.test/bot-wall" }, { cwd });

    assert.equal(textOf(result), "RENDERED_BOT_WALL_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/bot-wall",
      status: 200,
      rendered: true,
      chars: 24,
      truncated: false,
    });
    const calls = agentCalls();
    assert.deepEqual(
      calls.map((entry) => entry.argv.slice(4)),
      [
        ["read", "http://example.test/bot-wall", "--json"],
        ["open", "http://example.test/bot-wall"],
        ["read", "--json"],
      ],
    );
  });
});

/**
 * GIVEN a page whose HTTP body is empty,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it opens the page in the browser and returns the rendered body.
 */
test("web_fetch falls back to rendered path on empty body", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/empty" }, { cwd });
    assert.equal(textOf(result), "RENDERED_EMPTY_MARKER");
    assert.equal(result.details?.rendered, true);
  });
});

/**
 * GIVEN a page whose HTTP read fails but whose rendered read succeeds,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it recovers through the browser and reports the rendered body.
 */
test("web_fetch recovers from HTTP error through rendered path", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/error" }, { cwd });
    assert.equal(textOf(result), "RENDERED_ERROR_RECOVERY");
    assert.equal(result.details?.rendered, true);
  });
});

/**
 * GIVEN a page whose HTTP and browser paths both fail,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it throws an error naming both failures.
 */
test("web_fetch reports both errors when HTTP and render fail", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(fetchTool, { url: "http://example.test/both-error" }, { cwd }), {
      message: "HTTP_ERROR_MARKER (browser render failed: RENDER_FAILED)",
    });
  });
});

/**
 * GIVEN an HTTP bot wall and a failing browser render,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it throws the browser render error.
 */
test("web_fetch reports render failure after bot-wall fallback", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    await assert.rejects(() => executeTool(fetchTool, { url: "http://example.test/error-render-fail" }, { cwd }), {
      message: "RENDER_FAILED",
    });
    assert.equal(
      agentCalls().some((entry) => entry.argv.includes("open")),
      true,
    );
  });
});

/**
 * GIVEN a page that fails to open in browser mode,
 *
 * WHEN web_fetch runs browser mode,
 *
 * THEN it surfaces the open error without reading the page.
 */
test("web_fetch browser mode surfaces open failure", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    await assert.rejects(
      () => executeTool(fetchTool, { url: "http://example.test/open-fail", mode: "browser" }, { cwd }),
      { message: "OPEN_FAILED" },
    );
    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [["open", "http://example.test/open-fail"]],
    );
  });
});

/**
 * GIVEN a browser wait that never finds its text,
 *
 * WHEN web_fetch runs browser mode with wait_for,
 *
 * THEN it surfaces the wait error without reading the page.
 */
test("web_fetch browser mode surfaces wait failure", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    await assert.rejects(
      () => executeTool(fetchTool, { url: "http://example.test/page", mode: "browser", wait_for: "NEVER" }, { cwd }),
      { message: "WAIT_MISSING_MARKER" },
    );
    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [
        ["open", "http://example.test/page"],
        ["wait", "--text", "NEVER"],
      ],
    );
  });
});

/**
 * GIVEN a page that needs the browser path,
 *
 * WHEN web_fetch runs browser mode with wait_for,
 *
 * THEN it waits for the trimmed text before reading the active tab.
 */
test("web_fetch browser mode waits for trimmed text", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/page", mode: "browser", wait_for: "  READY  " },
      { cwd },
    );

    assert.equal(textOf(result), "RENDERED_PAGE_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/page",
      status: 200,
      rendered: true,
      chars: 20,
      truncated: false,
    });
    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [
        ["open", "http://example.test/page"],
        ["wait", "--text", "READY"],
        ["read", "--json"],
      ],
    );
  });
});

/**
 * GIVEN a fetch with html format and a padded filter,
 *
 * WHEN web_fetch executes over HTTP,
 *
 * THEN it passes --raw and the trimmed filter to agent-browser.
 */
test("web_fetch passes html raw flag and trimmed filter", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/page", mode: "http", format: "html", filter: "  section  " },
      { cwd },
    );

    assert.equal(textOf(result), "RAW:HTTP_PAGE_MARKER FILTER(section)");
    assert.deepEqual(agentCalls()[0].argv.slice(4), [
      "read",
      "http://example.test/page",
      "--raw",
      "--filter",
      "section",
      "--json",
    ]);
  });
});

/**
 * GIVEN a fetch with outline format,
 *
 * WHEN web_fetch executes over HTTP,
 *
 * THEN it passes --outline to agent-browser.
 */
test("web_fetch passes outline flag", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/page", mode: "http", format: "outline" },
      { cwd },
    );

    assert.equal(textOf(result), "OUTLINE:HTTP_PAGE_MARKER");
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["read", "http://example.test/page", "--outline", "--json"]);
  });
});

/**
 * GIVEN a bot-wall page and a non-text format,
 *
 * WHEN web_fetch runs auto mode,
 *
 * THEN it does not fall back to the browser because only text is checked.
 */
test("web_fetch does not fall back for html bot wall", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/bot-wall", mode: "auto", format: "html" },
      { cwd },
    );

    assert.equal(textOf(result), "RAW:Just a moment... checking your browser");
    assert.equal(result.details?.rendered, false);
    assert.equal(
      agentCalls().some((entry) => entry.argv.includes("open")),
      false,
    );
  });
});

/**
 * GIVEN an empty URL, AND a valid save target,
 *
 * WHEN web_fetch validates the URL,
 *
 * THEN it rejects before invoking agent-browser.
 */
test("web_fetch rejects an empty URL", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    await assert.rejects(() => executeTool(fetchTool, { url: "   " }, { cwd }), {
      message: "URL cannot be empty",
    });
    assert.equal(agentCalls().length, 0);
  });
});

/**
 * GIVEN a page containing excessive blank lines,
 *
 * WHEN web_fetch returns it,
 *
 * THEN repeated newlines collapse before clipping.
 */
test("web_fetch normalizes repeated newlines", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/newlines", mode: "http" }, { cwd });
    assert.equal(textOf(result), "a\n\nb");
    assert.equal(result.details?.chars, 4);
  });
});

/**
 * GIVEN a long body and a fractional small max_chars,
 *
 * WHEN web_fetch clips the body,
 *
 * THEN it truncates at the truncated integer and appends the truncation marker.
 */
test("web_fetch truncates at fractional max_chars with marker", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/long", mode: "http", max_chars: 10.9 },
      { cwd },
    );
    assert.equal(textOf(result), "0123456789\n\n[… truncated at 10 of 100 chars; re-run with filter=… or save_to=…]");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/long",
      status: 200,
      rendered: false,
      chars: 100,
      truncated: true,
    });
  });
});

/**
 * GIVEN zero and negative max_chars values,
 *
 * WHEN web_fetch reads a short page,
 *
 * THEN it falls back to the 20 000-character default without truncation.
 */
test("web_fetch treats non-positive max_chars as default", async () => {
  await withCase(async ({ cwd }) => {
    for (const maxChars of [0, -5]) {
      const result = await executeTool(
        fetchTool,
        { url: "http://example.test/long", mode: "http", max_chars: maxChars },
        { cwd },
      );
      assert.equal(textOf(result), "0123456789".repeat(10));
      assert.equal(result.details?.truncated, false);
    }
  });
});

/**
 * GIVEN a body larger than the cap, AND max_chars above the cap,
 *
 * WHEN web_fetch clips the body,
 *
 * THEN it caps the output at 200 000 characters.
 */
test("web_fetch caps max_chars at 200000", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/huge", mode: "http", max_chars: 999_999 },
      { cwd },
    );
    assert.equal(
      textOf(result),
      `${"x".repeat(200_000)}\n\n[… truncated at 200000 of 200005 chars; re-run with filter=… or save_to=…]`,
    );
    assert.equal(result.details?.truncated, true);
    assert.equal(result.details?.chars, 200_005);
  });
});

/**
 * GIVEN a body larger than the default limit,
 *
 * WHEN web_fetch clips without max_chars,
 *
 * THEN it truncates at 20 000 characters.
 */
test("web_fetch truncates huge body at default limit", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/huge", mode: "http" }, { cwd });
    const body = textOf(result);
    assert.equal(
      body,
      `${"x".repeat(20_000)}\n\n[… truncated at 20000 of 200005 chars; re-run with filter=… or save_to=…]`,
    );
    assert.equal(result.details?.truncated, true);
  });
});

/**
 * GIVEN a relative save_to path under a new directory,
 *
 * WHEN web_fetch saves the body,
 *
 * THEN it creates the directory, writes the body, and returns a path-aware result.
 */
test("web_fetch save_to writes relative path and creates directories", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/long", mode: "http", save_to: "nested/out.txt" },
      { cwd },
    );
    const saved = join(cwd, "nested/out.txt");
    assert.equal(readFileSync(saved, "utf8"), "0123456789".repeat(10));
    assert.equal(textOf(result), `Saved 100 chars to ${saved}\n\n${"0123456789".repeat(10)}`);
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/long",
      finalUrl: "http://example.test/long",
      status: 200,
      rendered: false,
      chars: 100,
      savedTo: saved,
    });
    assert.equal(existsSync(saved), true);
  });
});

/**
 * GIVEN a body longer than the preview size,
 *
 * WHEN web_fetch saves it,
 *
 * THEN the returned preview is clipped to 800 characters with an ellipsis.
 */
test("web_fetch save_to returns ellipsized preview", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/preview", mode: "http", save_to: "preview.txt" },
      { cwd },
    );
    const saved = join(cwd, "preview.txt");
    assert.equal(textOf(result), `Saved 900 chars to ${saved}\n\n${"p".repeat(800)}\n…`);
    assert.equal(readFileSync(saved, "utf8"), "p".repeat(900));
  });
});

/**
 * GIVEN a save path whose parent is a regular file,
 *
 * WHEN web_fetch tries to save the body,
 *
 * THEN it returns the fetched body with the save failure reason in details.
 */
test("web_fetch returns body when save_to fails", async () => {
  await withCase(async ({ cwd }) => {
    writeFileSync(join(cwd, "blocked"), "not a directory");
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/long", mode: "http", save_to: "blocked/out.txt" },
      { cwd },
    );
    const saved = join(cwd, "blocked/out.txt");
    const body = "0123456789".repeat(10);
    const message = textOf(result);
    assert.match(
      message,
      new RegExp(
        `^could not save to ${saved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: .+\\. The body follows instead\\.\\n\\n${body}$`,
      ),
    );
    assert.equal(result.details?.chars, 100);
    assert.equal(result.details?.truncated, false);
    assert.match(String(result.details?.error), /^could not save to /);
    assert.equal(existsSync(saved), false);
  });
});

/**
 * GIVEN a whitespace-only save_to argument,
 *
 * WHEN web_fetch fetches a page,
 *
 * THEN it returns the body normally instead of saving.
 */
test("web_fetch ignores blank save_to", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(
      fetchTool,
      { url: "http://example.test/page", mode: "http", save_to: "   " },
      { cwd },
    );
    assert.equal(textOf(result), "HTTP_PAGE_MARKER");
    assert.equal(result.details?.savedTo, undefined);
  });
});

/**
 * GIVEN a CLI that exits nonzero with a JSON error payload,
 *
 * WHEN web_fetch runs the HTTP path,
 *
 * THEN it rejects with the payload error message.
 */
test("web_fetch parses JSON CLI errors", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(fetchTool, { url: "http://example.test/error", mode: "http" }, { cwd }), {
      message: "HTTP_ERROR_MARKER",
    });
  });
});

/**
 * GIVEN a CLI that exits nonzero with stderr text,
 *
 * WHEN web_fetch runs the HTTP path,
 *
 * THEN it rejects with the cleaned stderr text.
 */
test("web_fetch parses stderr CLI errors", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(
      () => executeTool(fetchTool, { url: "http://example.test/stderr-error", mode: "http" }, { cwd }),
      { message: "FAKE_STDERR_ERROR" },
    );
  });
});

/**
 * GIVEN a CLI that exits zero with a success:false JSON payload,
 *
 * WHEN web_fetch runs the HTTP path,
 *
 * THEN callJson rejects with the payload error message.
 */
test("web_fetch parses callJson failure payloads", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(
      () => executeTool(fetchTool, { url: "http://example.test/json-failure", mode: "http" }, { cwd }),
      { message: "JSON_FAILURE_MARKER" },
    );
  });
});

/**
 * GIVEN a CLI that exits zero with non-JSON output,
 *
 * WHEN web_fetch runs the HTTP path,
 *
 * THEN callJson rejects with the unexpected-output message.
 */
test("web_fetch reports unexpected CLI output", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(fetchTool, { url: "http://example.test/garbage", mode: "http" }, { cwd }), {
      message: "Unexpected agent-browser output: not json",
    });
  });
});

/**
 * GIVEN a CLI that exits nonzero without stdout or stderr,
 *
 * WHEN web_fetch runs the HTTP path,
 *
 * THEN it reports the exit code fallback.
 */
test("web_fetch reports silent CLI exit", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(
      () => executeTool(fetchTool, { url: "http://example.test/silent-error", mode: "http" }, { cwd }),
      { message: "agent-browser exited 1" },
    );
  });
});

/**
 * GIVEN gateway variables in the environment,
 *
 * WHEN web_fetch invokes agent-browser,
 *
 * THEN child env strips gateway variables and carries the derived UA and idle timeout.
 */
test("web_fetch strips gateway env and sets browser UA and idle timeout", async () => {
  await withCase(async ({ cwd, profile }) => {
    resetLog();
    await executeTool(fetchTool, { url: "http://example.test/page", mode: "http" }, { cwd });
    const call = agentCalls()[0];
    assert.deepEqual(call.argv.slice(0, 4), ["--session", "pi-webfetch", "--profile", profile]);
    assert.equal(call.env.AI_GATEWAY_API_KEY, null);
    assert.equal(call.env.AI_GATEWAY_URL, null);
    assert.equal(call.env.AI_GATEWAY_MODEL, null);
    assert.equal(call.env.AGENT_BROWSER_EXECUTABLE_PATH, fixtureBin);
    assert.equal(
      call.env.AGENT_BROWSER_USER_AGENT,
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    );
    assert.equal(call.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "120000");
  });
});

/**
 * GIVEN a slow HTTP page,
 *
 * WHEN web_fetch is aborted while waiting,
 *
 * THEN it returns a cancelled result instead of throwing.
 */
test("web_fetch returns cancelled result on abort", async () => {
  await withCase(async ({ cwd }) => {
    const controller = new AbortController();
    const resultPromise = executeTool(
      fetchTool,
      { url: "http://example.test/slow", mode: "http" },
      { cwd, signal: controller.signal },
    );
    await abortWhenReady(controller);
    const result = await resultPromise;
    assert.deepEqual(result, {
      content: [{ type: "text", text: "Fetch cancelled." }],
      details: { action: "fetch", url: "http://example.test/slow", cancelled: true },
    });
  });
});

/**
 * GIVEN a bounded snapshot request with link hrefs,
 *
 * WHEN web_interact requests snapshot with urls,
 *
 * THEN it returns raw snapshot text and passes -u to the CLI.
 */
test("web_interact snapshot returns raw stdout with urls flag", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "snapshot", urls: true }, { cwd });
    assert.equal(textOf(result), "SNAPSHOT_MARKER URLS");
    assert.deepEqual(result.details, {
      action: "snapshot",
      rendered: true,
      chars: 20,
      truncated: false,
    });
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["snapshot", "-i", "-u"]);
  });
});

/**
 * GIVEN a snapshot longer than max_chars,
 *
 * WHEN web_interact returns the snapshot,
 *
 * THEN readResult clips it and marks it truncated.
 */
test("web_interact snapshot respects max_chars", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(interactTool, { action: "snapshot", max_chars: 5 }, { cwd });
    assert.equal(textOf(result), "SNAPS\n\n[… truncated at 5 of 15 chars; ask again with a larger max_chars]");
    assert.equal(result.details?.truncated, true);
  });
});

/**
 * GIVEN a page URL,
 *
 * WHEN web_interact runs goto,
 *
 * THEN it normalizes the URL, opens it, and reads the active tab.
 */
test("web_interact goto opens normalized URL and reads page", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const updates: AgentResult[] = [];
    const result = await executeTool(
      interactTool,
      { action: "goto", url: "example.test/interact" },
      { cwd, onUpdate: (partial) => updates.push(partial) },
    );

    assert.deepEqual(updates, [
      {
        content: [{ type: "text", text: "web_interact: goto..." }],
        details: { action: "goto" },
      },
    ]);
    assert.equal(textOf(result), "INTERACT_MARKER filled= clicked=no");
    assert.deepEqual(result.details, {
      action: "goto",
      url: "https://example.test/interact",
      rendered: true,
      chars: 34,
      truncated: false,
    });
    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [
        ["open", "https://example.test/interact"],
        ["read", "--json"],
      ],
    );
  });
});

/**
 * GIVEN no goto URL,
 *
 * WHEN web_interact runs goto,
 *
 * THEN it rejects with the missing-url message.
 */
test("web_interact goto requires url", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(interactTool, { action: "goto" }, { cwd }), {
      message: "url is required for goto",
    });
  });
});

/**
 * GIVEN padded click target text,
 *
 * WHEN web_interact clicks it,
 *
 * THEN it trims the target and returns the click acknowledgement.
 */
test("web_interact click trims target and returns ack", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "click", target: "  @e12  " }, { cwd });
    assert.equal(textOf(result), "clicked @e12");
    assert.deepEqual(result.details, { action: "click", rendered: true });
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["click", "@e12"]);
  });
});

/**
 * GIVEN a click without a target,
 *
 * WHEN web_interact runs click,
 *
 * THEN it rejects with the target-required message.
 */
test("web_interact click requires target", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(interactTool, { action: "click", target: "  " }, { cwd }), {
      message: "target (a @ref from snapshot or a CSS selector) is required for click",
    });
  });
});

/**
 * GIVEN a click target rejected by the CLI,
 *
 * WHEN web_interact runs click,
 *
 * THEN it surfaces the CLI error.
 */
test("web_interact click surfaces CLI error", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(interactTool, { action: "click", target: "#fail" }, { cwd }), {
      message: "CLICK_FAILED",
    });
  });
});

/**
 * GIVEN a padded fill target and a value,
 *
 * WHEN web_interact fills it,
 *
 * THEN it trims the target and returns the fill acknowledgement.
 */
test("web_interact fill trims target and returns ack", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "fill", target: "  @e7  ", value: "hello" }, { cwd });
    assert.equal(textOf(result), "filled @e7");
    assert.deepEqual(result.details, { action: "fill", rendered: true });
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["fill", "@e7", "hello"]);
  });
});

/**
 * GIVEN fill requests missing target or value,
 *
 * WHEN web_interact runs fill,
 *
 * THEN each invalid request is rejected with its specific message.
 */
test("web_interact fill validates target and value", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(interactTool, { action: "fill", value: "x" }, { cwd }), {
      message: "target (a @ref from snapshot or a CSS selector) is required for fill",
    });
    await assert.rejects(() => executeTool(interactTool, { action: "fill", target: "@e1" }, { cwd }), {
      message: "value is required for fill",
    });
    await assert.rejects(() => executeTool(interactTool, { action: "fill", target: "@e1", value: "" }, { cwd }), {
      message: "value is required for fill",
    });
  });
});

/**
 * GIVEN a goto, fill, and click on the interact fixture page,
 *
 * WHEN web_interact reads the active page with text,
 *
 * THEN the returned body reflects the filled value and clicked state.
 */
test("web_interact fill and click are visible through text", async () => {
  await withCase(async ({ cwd }) => {
    await executeTool(interactTool, { action: "goto", url: "http://example.test/interact" }, { cwd });
    await executeTool(interactTool, { action: "fill", target: "@e1", value: "hello" }, { cwd });
    await executeTool(interactTool, { action: "click", target: "@e2" }, { cwd });
    const result = await executeTool(interactTool, { action: "text" }, { cwd });
    assert.equal(textOf(result), "INTERACT_MARKER filled=hello clicked=yes");
    assert.deepEqual(result.details, {
      action: "text",
      url: "http://example.test/interact",
      rendered: true,
      chars: 40,
      truncated: false,
    });
  });
});

/**
 * GIVEN a padded key name,
 *
 * WHEN web_interact presses it,
 *
 * THEN it trims the key and returns the press acknowledgement.
 */
test("web_interact press trims key and returns ack", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "press", value: "  Enter  " }, { cwd });
    assert.equal(textOf(result), "pressed Enter");
    assert.deepEqual(result.details, { action: "press", rendered: true });
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["press", "Enter"]);
  });
});

/**
 * GIVEN press requests missing or blank key names,
 *
 * WHEN web_interact runs press,
 *
 * THEN it rejects with the key-required message.
 */
test("web_interact press requires key", async () => {
  await withCase(async ({ cwd }) => {
    await assert.rejects(() => executeTool(interactTool, { action: "press" }, { cwd }), {
      message: "value (key name) is required for press",
    });
    await assert.rejects(() => executeTool(interactTool, { action: "press", value: "  " }, { cwd }), {
      message: "value (key name) is required for press",
    });
  });
});

/**
 * GIVEN scroll requests with default and explicit arguments,
 *
 * WHEN web_interact scrolls,
 *
 * THEN it applies defaults and truncates positive pixel values.
 */
test("web_interact scroll applies defaults and truncates pixels", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const defaultScroll = await executeTool(interactTool, { action: "scroll" }, { cwd });
    assert.equal(textOf(defaultScroll), "scrolled down 600px");
    assert.deepEqual(defaultScroll.details, { action: "scroll", rendered: true });

    const customScroll = await executeTool(interactTool, { action: "scroll", direction: "up", pixels: 123.9 }, { cwd });
    assert.equal(textOf(customScroll), "scrolled up 123px");

    const zeroScroll = await executeTool(interactTool, { action: "scroll", pixels: 0 }, { cwd });
    assert.equal(textOf(zeroScroll), "scrolled down 600px");

    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [
        ["scroll", "down", "600"],
        ["scroll", "up", "123"],
        ["scroll", "down", "600"],
      ],
    );
  });
});

/**
 * GIVEN a screenshot request with full-page and target options,
 *
 * WHEN web_interact captures it,
 *
 * THEN it returns a base64 PNG image and removes the temporary file.
 */
test("web_interact screenshot returns image and cleans temp file", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("pi-webfetch-")));
    const result = await executeTool(
      interactTool,
      { action: "screenshot", full_page: true, target: "  @e1  " },
      { cwd },
    );
    const image = result.content.find((item) => item.type === "image");
    assert.ok(image);
    assert.equal(image.mimeType, "image/png");
    assert.equal(Buffer.from(image.data ?? "", "base64").length, 1024);
    assert.equal(textOf(result), "Screenshot of the rendered page (1 KB base64 PNG)");
    assert.deepEqual(result.details, { action: "screenshot", rendered: true });
    const afterFiles = readdirSync(tmpdir()).filter((name) => name.startsWith("pi-webfetch-") && !before.has(name));
    assert.deepEqual(afterFiles, []);
    const screenshotCall = agentCalls()[0].argv.slice(4);
    assert.deepEqual(screenshotCall.slice(0, 3), ["screenshot", "--full", "@e1"]);
    assert.match(String(screenshotCall[3]), /pi-webfetch-\d+\.png$/);
  });
});

/**
 * GIVEN a screenshot target rejected by the CLI,
 *
 * WHEN web_interact captures it,
 *
 * THEN it surfaces the error and leaves no temporary PNG behind.
 */
test("web_interact screenshot failure cleans temp file", async () => {
  await withCase(async ({ cwd }) => {
    const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("pi-webfetch-")));
    await assert.rejects(() => executeTool(interactTool, { action: "screenshot", target: "#fail" }, { cwd }), {
      message: "SCREENSHOT_FAILED",
    });
    const afterFiles = readdirSync(tmpdir()).filter((name) => name.startsWith("pi-webfetch-") && !before.has(name));
    assert.deepEqual(afterFiles, []);
  });
});

/**
 * GIVEN a browser session,
 *
 * WHEN web_interact closes it,
 *
 * THEN it returns the release acknowledgement.
 */
test("web_interact close returns ack", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "close" }, { cwd });
    assert.equal(textOf(result), "browser released");
    assert.deepEqual(result.details, { action: "close", rendered: true });
    assert.deepEqual(agentCalls()[0].argv.slice(4), ["close"]);
  });
});

/**
 * GIVEN a slow page navigation,
 *
 * WHEN web_interact is aborted while reading it,
 *
 * THEN it returns a cancelled result with the requested action.
 */
test("web_interact returns cancelled result on abort", async () => {
  await withCase(async ({ cwd }) => {
    const updates: AgentResult[] = [];
    const controller = new AbortController();
    const resultPromise = executeTool(
      interactTool,
      { action: "goto", url: "http://example.test/slow" },
      { cwd, signal: controller.signal, onUpdate: (partial) => updates.push(partial) },
    );
    await abortWhenReady(controller);
    const result = await resultPromise;
    assert.equal(updates.length, 1);
    assert.deepEqual(result, {
      content: [{ type: "text", text: "Interaction cancelled." }],
      details: { action: "goto", cancelled: true },
    });
  });
});

/**
 * GIVEN renderCall arguments for web_fetch,
 *
 * WHEN default and highlighted options are rendered,
 *
 * THEN the URL is cleaned and only non-default options are shown.
 */
test("web_fetch renderCall shows URL and non-default options", () => {
  assert.equal(
    renderCall(fetchTool, { url: "example.test/page" }),
    "{toolTitle:*web_fetch *}{accent:example.test/page}",
  );
  assert.equal(
    renderCall(fetchTool, { url: "example.test/page", format: "html", mode: "browser" }),
    "{toolTitle:*web_fetch *}{accent:example.test/page}{muted: html}{dim: browser}",
  );
});

/**
 * GIVEN fetch results that are cancelled or erroneous,
 *
 * WHEN renderResult formats them,
 *
 * THEN it renders the cancelled or cleaned error text with theme tokens.
 */
test("web_fetch renderResult handles cancelled and error states", () => {
  assert.equal(
    renderResult(fetchTool, { content: [], details: { action: "fetch", cancelled: true } }, false),
    "{muted:Cancelled}",
  );
  assert.equal(
    renderResult(
      fetchTool,
      { content: [{ type: "text", text: "ignored" }], details: { action: "fetch", error: "bad news" } },
      false,
    ),
    "{error:Error: bad news}",
  );
  assert.equal(
    renderResult(
      fetchTool,
      { content: [{ type: "text", text: `exploded ${"x".repeat(300)}` }], details: { action: "fetch" } },
      false,
      true,
    ),
    `{error:Error: exploded ${"x".repeat(190)}…}`,
  );
});

/**
 * GIVEN successful fetch results in collapsed and expanded views,
 *
 * WHEN renderResult formats them,
 *
 * THEN it renders status, save/truncation markers, and preview text.
 */
test("web_fetch renderResult formats success and expanded preview", () => {
  const savedResult: AgentResult = {
    content: [{ type: "text", text: "preview body" }],
    details: {
      action: "fetch",
      url: "http://example.test/page",
      finalUrl: "http://example.test/page",
      status: 200,
      rendered: true,
      chars: 1200,
      savedTo: "/tmp/out.txt",
    },
  };
  assert.equal(
    renderResult(fetchTool, savedResult, false),
    "{success:1.2k chars}{dim: rendered}{dim: 200}{dim: → /tmp/out.txt}",
  );
  assert.equal(
    renderResult(fetchTool, savedResult, true),
    "{success:1.2k chars}{dim: rendered}{dim: 200}{dim: → /tmp/out.txt}\n{dim:preview body}",
  );
  const truncatedResult: AgentResult = {
    content: [{ type: "text", text: "  lots\nof\tspace  " }],
    details: { action: "fetch", chars: 4, rendered: false, truncated: true },
  };
  assert.equal(
    renderResult(fetchTool, truncatedResult, true),
    "{success:4 chars}{dim: http}{warning: (truncated)}\n{dim:lots of space}",
  );
});

/**
 * GIVEN renderCall arguments for web_interact,
 *
 * WHEN target and url variants are rendered,
 *
 * THEN the action is shown with a cleaned target or url hint.
 */
test("web_interact renderCall shows action and target or url", () => {
  assert.equal(
    renderCall(interactTool, { action: "goto", url: "http://example.test/page" }),
    "{toolTitle:*web_interact *}{accent:goto}{muted: http://example.test/page}",
  );
  assert.equal(
    renderCall(interactTool, { action: "click", target: "@e12" }),
    "{toolTitle:*web_interact *}{accent:click}{muted: @e12}",
  );
  assert.equal(renderCall(interactTool, {}), "{toolTitle:*web_interact *}{accent:}");
});

/**
 * GIVEN interact results covering cancelled, error, done, read, and expanded views,
 *
 * WHEN renderResult formats them,
 *
 * THEN it renders the matching status, warning, and preview strings.
 */
test("web_interact renderResult formats all result states", () => {
  assert.equal(
    renderResult(interactTool, { content: [], details: { action: "goto", cancelled: true } }, false),
    "{muted:Cancelled}",
  );
  assert.equal(
    renderResult(interactTool, { content: [{ type: "text", text: "boom" }], details: { action: "goto" } }, false, true),
    "{error:Error: boom}",
  );
  assert.equal(
    renderResult(interactTool, { content: [], details: { action: "click", rendered: true } }, false),
    "{success:done}",
  );
  const readResult: AgentResult = {
    content: [{ type: "text", text: "  page\nbody  " }],
    details: { action: "snapshot", rendered: true, chars: 2400, truncated: true },
  };
  assert.equal(renderResult(interactTool, readResult, false), "{success:2.4k chars read}{warning: (truncated)}");
  assert.equal(
    renderResult(interactTool, readResult, true),
    "{success:2.4k chars read}{warning: (truncated)}\n{dim:page body}",
  );
});

/**
 * GIVEN an HTTP payload with a URL but no final URL,
 *
 * WHEN web_fetch fetches the page,
 *
 * THEN details fall back to the payload URL.
 */
test("web_fetch falls back to payload URL when final URL is absent", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(fetchTool, { url: "http://example.test/url-only", mode: "http" }, { cwd });
    assert.equal(textOf(result), "URL_ONLY_MARKER");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/url-only",
      status: 200,
      rendered: false,
      chars: 15,
      truncated: false,
    });
  });
});

/**
 * GIVEN an HTTP payload with no content or URL fields,
 *
 * WHEN web_fetch runs in auto mode,
 *
 * THEN it treats the body as empty, renders through the browser, and reports the requested URL.
 */
test("web_fetch falls back when payload fields are missing", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(fetchTool, { url: "http://example.test/bare" }, { cwd });
    assert.equal(textOf(result), "");
    assert.deepEqual(result.details, {
      action: "fetch",
      url: "http://example.test/bare",
      status: 200,
      rendered: true,
      chars: 0,
      truncated: false,
    });
    assert.deepEqual(
      agentCalls().map((entry) => entry.argv.slice(4)),
      [
        ["read", "http://example.test/bare", "--json"],
        ["open", "http://example.test/bare"],
        ["read", "--json"],
      ],
    );
  });
});

/**
 * GIVEN a rendered page payload with no content or final URL,
 *
 * WHEN web_interact runs goto,
 *
 * THEN it returns an empty body and falls back to the requested URL.
 */
test("web_interact goto falls back when rendered fields are missing", async () => {
  await withCase(async ({ cwd }) => {
    const result = await executeTool(interactTool, { action: "goto", url: "http://example.test/bare" }, { cwd });
    assert.equal(textOf(result), "");
    assert.deepEqual(result.details, {
      action: "goto",
      url: "http://example.test/bare",
      rendered: true,
      chars: 0,
      truncated: false,
    });
  });
});

/**
 * GIVEN a rendered page payload with no content or final URL,
 *
 * WHEN web_interact reads it with text,
 *
 * THEN it returns an empty body with no URL detail.
 */
test("web_interact text falls back when rendered content is missing", async () => {
  await withCase(async ({ cwd }) => {
    await executeTool(interactTool, { action: "goto", url: "http://example.test/bare" }, { cwd });
    const result = await executeTool(interactTool, { action: "text" }, { cwd });
    assert.equal(textOf(result), "");
    assert.deepEqual(result.details, {
      action: "text",
      url: undefined,
      rendered: true,
      chars: 0,
      truncated: false,
    });
  });
});

/**
 * GIVEN a screenshot request without a target,
 *
 * WHEN web_interact captures it,
 *
 * THEN it omits the target and passes only the command and PNG path.
 */
test("web_interact screenshot omits absent target", async () => {
  await withCase(async ({ cwd }) => {
    resetLog();
    const result = await executeTool(interactTool, { action: "screenshot" }, { cwd });
    const image = result.content.find((item) => item.type === "image");
    assert.ok(image);
    const call = agentCalls()[0].argv.slice(4);
    assert.equal(call.length, 2);
    assert.equal(call[0], "screenshot");
    assert.match(String(call[1]), /pi-webfetch-\d+\.png$/);
  });
});

/**
 * GIVEN renderCall arguments without a URL,
 *
 * WHEN web_fetch renderCall formats them,
 *
 * THEN it renders an empty URL segment.
 */
test("web_fetch renderCall tolerates a missing URL", () => {
  assert.equal(renderCall(fetchTool, {}), "{toolTitle:*web_fetch *}{accent:}");
});

/**
 * GIVEN a fetch result without details or content,
 *
 * WHEN renderResult formats it in expanded mode,
 *
 * THEN it renders zero chars, the HTTP label, and an empty preview.
 */
test("web_fetch renderResult tolerates missing details and content", () => {
  assert.equal(renderResult(fetchTool, { content: [] }, true), "{success:0 chars}{dim: http}\n{dim:}");
});

/**
 * GIVEN an error result without text content or error details,
 *
 * WHEN renderResult formats it,
 *
 * THEN it renders the unknown-error fallback.
 */
test("web_fetch renderResult reports unknown errors without text", () => {
  assert.equal(renderResult(fetchTool, { content: [] }, false, true), "{error:Error: Unknown error}");
});

/**
 * GIVEN an expanded web_interact result without details or content,
 *
 * WHEN renderResult formats it,
 *
 * THEN it renders done and an empty preview.
 */
test("web_interact renderResult tolerates empty expanded results", () => {
  assert.equal(renderResult(interactTool, { content: [] }, true), "{success:done}\n{dim:}");
});
