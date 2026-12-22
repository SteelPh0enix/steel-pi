import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAgentBrowser, type RunOptions, type RunResult, spawnCommand } from "../../src/agent-browser.ts";
import { asError } from "../../src/errors.ts";
import { needsRender, readFlags } from "../../src/fetch.ts";
import { createWebfetchExtension } from "../../src/index.ts";
import { clampChars, clean, clip, hostOf, MAX_CHARS_CAP, MAX_CHARS_DEFAULT, normalizeUrl } from "../../src/text.ts";

const baseDir = mkdtempSync(join(tmpdir(), "webfetch-module-"));
after(() => rmSync(baseDir, { recursive: true, force: true }));

interface CapturedResult {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
}

interface CapturedTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ) => Promise<CapturedResult>;
}

/**
 * GIVEN undefined, zero, negative, fractional, and oversized max_chars values,
 *
 * WHEN clampChars normalizes them,
 *
 * THEN it applies defaults, truncation, and the hard cap.
 */
test("clampChars handles boundary values", () => {
  assert.equal(clampChars(undefined), MAX_CHARS_DEFAULT);
  assert.equal(clampChars(0), MAX_CHARS_DEFAULT);
  assert.equal(clampChars(-5), MAX_CHARS_DEFAULT);
  assert.equal(clampChars(10.9), 10);
  assert.equal(clampChars(999_999), MAX_CHARS_CAP);
  assert.equal(clampChars(Number.NaN), MAX_CHARS_DEFAULT);
  assert.equal(clampChars(Number.POSITIVE_INFINITY), MAX_CHARS_CAP);
});

/**
 * GIVEN whitespace-heavy strings and small limits,
 *
 * WHEN clean normalizes and truncates them,
 *
 * THEN whitespace collapses and the limit adds an ellipsis when exceeded.
 */
test("clean collapses whitespace and truncates", () => {
  assert.equal(clean("  foo\n\tbar  ", 20), "foo bar");
  assert.equal(clean("abcdef", 4), "abc…");
  assert.equal(clean(undefined, 5), "");
  assert.equal(clean("abc", 3), "abc");
});

/**
 * GIVEN bodies shorter and longer than a clip limit,
 *
 * WHEN clip cuts the body,
 *
 * THEN it returns the body or the exact truncation announcement.
 */
test("clip announces truncation", () => {
  assert.deepEqual(clip("abc", 5, "HINT"), { text: "abc", truncated: false });
  assert.deepEqual(clip("abcdef", 4, "HINT"), {
    text: "abcd\n\n[… truncated at 4 of 6 chars; HINT]",
    truncated: true,
  });
});

/**
 * GIVEN challenge, empty, and normal bodies,
 *
 * WHEN needsRender inspects them,
 *
 * THEN it flags only empty bodies and known bot-wall text.
 */
test("needsRender detects bot walls and empty bodies", () => {
  assert.equal(needsRender(""), true);
  assert.equal(needsRender("   \n "), true);
  assert.equal(needsRender("Just a moment..."), true);
  assert.equal(needsRender("Cloudflare error code 1234567890ab"), true);
  assert.equal(needsRender("Verify you are human"), true);
  assert.equal(needsRender("Normal page text"), false);
});

/**
 * GIVEN format values with and without padded filters,
 *
 * WHEN readFlags builds CLI arguments,
 *
 * THEN it maps formats and trims non-empty filters.
 */
test("readFlags maps formats and filters", () => {
  assert.deepEqual(readFlags("text"), []);
  assert.deepEqual(readFlags("html"), ["--raw"]);
  assert.deepEqual(readFlags("outline"), ["--outline"]);
  assert.deepEqual(readFlags("html", "  section  "), ["--raw", "--filter", "section"]);
  assert.deepEqual(readFlags("text", "   "), []);
});

/**
 * GIVEN URLs with and without schemes or padding,
 *
 * WHEN normalizeUrl validates them,
 *
 * THEN it trims, adds https when missing, and rejects empty values.
 */
test("normalizeUrl trims and adds scheme", () => {
  assert.equal(normalizeUrl("  example.test/page  "), "https://example.test/page");
  assert.equal(normalizeUrl("http://example.test/page"), "http://example.test/page");
  assert.equal(normalizeUrl("HTTP://example.test/page"), "HTTP://example.test/page");
  assert.throws(() => normalizeUrl("   "), { message: "URL cannot be empty" });
});

/**
 * GIVEN a command that does not exist,
 *
 * WHEN spawnCommand runs it,
 *
 * THEN it rejects with the agent-browser install hint.
 */
test("spawnCommand reports ENOENT with install hint", async () => {
  await assert.rejects(
    spawnCommand("definitely-not-an-agent-browser-binary", [], {
      env: { ...process.env },
      timeoutMs: 1000,
    }),
    { message: "agent-browser not found. Install: npm install -g agent-browser (or set PI_WEBFETCH_BIN)" },
  );
});

/**
 * GIVEN a command that writes both streams and exits nonzero,
 *
 * WHEN spawnCommand waits for it,
 *
 * THEN it resolves with captured streams and the exit code.
 */
test("spawnCommand captures stdout stderr and exit code", async () => {
  const result = await spawnCommand("sh", ["-c", "printf out; printf err >&2; exit 7"], {
    env: { ...process.env },
    timeoutMs: 2000,
  });
  assert.deepEqual(result, { stdout: "out", stderr: "err", code: 7 });
});

/**
 * GIVEN a command that outlives its timeout,
 *
 * WHEN spawnCommand enforces the timeout,
 *
 * THEN it rejects with the timeout message.
 */
test("spawnCommand rejects and kills on timeout", async () => {
  await assert.rejects(spawnCommand("sh", ["-c", "sleep 0.2"], { env: { ...process.env }, timeoutMs: 20 }), {
    message: "Timed out after 0s",
  });
});

/**
 * GIVEN an abort signal that fires after spawning,
 *
 * WHEN spawnCommand observes the abort,
 *
 * THEN it rejects with the cancellation message.
 */
test("spawnCommand rejects on abort", async () => {
  const controller = new AbortController();
  const promise = spawnCommand("sh", ["-c", "sleep 0.2"], {
    env: { ...process.env },
    timeoutMs: 2000,
    signal: controller.signal,
  });
  queueMicrotask(() => controller.abort());
  await assert.rejects(promise, { message: "Cancelled" });
});

/**
 * GIVEN a fresh extension with an injected browser and injected runner,
 *
 * WHEN two fetches run,
 *
 * THEN argv, stripped env, derived UA, idle timeout, and single version probing hold.
 */
test("injected browser drives two fetches with memoized env", async () => {
  const calls: Array<{ command: string; args: string[]; options: RunOptions }> = [];
  const run = async (command: string, args: string[], options: RunOptions): Promise<RunResult> => {
    calls.push({ command, args, options });
    if (args[0] === "--version") return { stdout: "Chromium 140.0.1\n", stderr: "", code: 0 };
    if (args.includes("read")) {
      return {
        stdout: JSON.stringify({
          success: true,
          data: {
            content: "INJECTED_BODY",
            status: 203,
            url: "https://injected.test/page",
            finalUrl: "https://injected.test/page",
          },
        }),
        stderr: "",
        code: 0,
      };
    }
    return { stdout: JSON.stringify({ success: true }), stderr: "", code: 0 };
  };
  const profileDir = join(baseDir, "injected-profile");
  const browser = createAgentBrowser({
    env: {
      PI_WEBFETCH_BIN: "/opt/fake/agent-browser",
      PI_WEBFETCH_BROWSER: "/opt/fake/chrome",
      AI_GATEWAY_API_KEY: "secret",
      AI_GATEWAY_URL: "https://gateway.invalid",
      AI_GATEWAY_MODEL: "gateway-model",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "999",
      PATH: "",
    },
    run,
    profileDir,
  });
  const tools = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (tool: unknown) => {
      const captured = tool as CapturedTool;
      tools.set(captured.name, captured);
    },
  } as unknown as ExtensionAPI;
  createWebfetchExtension(pi, { browser });
  const fetchTool = tools.get("web_fetch");
  assert.ok(fetchTool);
  const execute = (url: string) =>
    fetchTool.execute("call", { url, mode: "http" }, undefined, undefined, { cwd: baseDir });

  const first = await execute("https://injected.test/page");
  const second = await execute("https://injected.test/page");
  assert.equal(first.content[0]?.text, "INJECTED_BODY");
  assert.equal(second.content[0]?.text, "INJECTED_BODY");
  assert.deepEqual(first.details, {
    action: "fetch",
    url: "https://injected.test/page",
    status: 203,
    rendered: false,
    chars: 13,
    truncated: false,
  });

  const versionCalls = calls.filter((call) => call.args[0] === "--version");
  assert.equal(versionCalls.length, 1);
  const agentCalls = calls.filter((call) => call.args[0] === "--session");
  assert.equal(agentCalls.length, 2);
  for (const call of agentCalls) {
    assert.equal(call.command, "/opt/fake/agent-browser");
    assert.deepEqual(call.args.slice(0, 4), ["--session", "pi-webfetch", "--profile", profileDir]);
    assert.equal(call.options.env.AI_GATEWAY_API_KEY, undefined);
    assert.equal(call.options.env.AI_GATEWAY_URL, undefined);
    assert.equal(call.options.env.AI_GATEWAY_MODEL, undefined);
    assert.equal(call.options.env.AGENT_BROWSER_EXECUTABLE_PATH, "/opt/fake/chrome");
    assert.match(
      String(call.options.env.AGENT_BROWSER_USER_AGENT),
      /Mozilla\/5\.0 .*Chrome\/140\.0\.0\.0 Safari\/537\.36/,
    );
    assert.equal(call.options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "999");
  }
});

/**
 * GIVEN explicit UA, executable override, and a PATH browser,
 *
 * WHEN a fresh browser instance builds its child env,
 *
 * THEN explicit values win and no version probe is needed.
 */
test("browser env honors explicit overrides and PATH detection", async () => {
  const binDir = join(baseDir, "bin");
  mkdirSync(binDir);
  const chromium = join(binDir, "chromium");
  writeFileSync(chromium, "fake");
  const calls: Array<{ args: string[]; options: RunOptions }> = [];
  const browser = createAgentBrowser({
    env: {
      PI_WEBFETCH_BIN: "/opt/fake/agent-browser",
      PI_WEBFETCH_BROWSER: "/browser/override",
      AGENT_BROWSER_EXECUTABLE_PATH: "/browser/env",
      AGENT_BROWSER_USER_AGENT: "CustomUA",
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "555",
      PATH: binDir,
    },
    run: async (_command, args, options) => {
      calls.push({ args, options });
      return {
        stdout: JSON.stringify({
          success: true,
          data: { content: "ok", status: 200, url: "https://x.test", finalUrl: "https://x.test" },
        }),
        stderr: "",
        code: 0,
      };
    },
    profileDir: join(baseDir, "override-profile"),
  });
  await browser.callJson(["read", "https://x.test"], { timeoutMs: 1000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.options.env.AGENT_BROWSER_EXECUTABLE_PATH, "/browser/override");
  assert.equal(calls[0]?.options.env.AGENT_BROWSER_USER_AGENT, "CustomUA");
  assert.equal(calls[0]?.options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "555");

  const pathCalls: Array<{ args: string[]; options: RunOptions }> = [];
  const pathBrowser = createAgentBrowser({
    env: { PI_WEBFETCH_BIN: "/opt/fake/agent-browser", PATH: binDir },
    run: async (_command, args, options) => {
      pathCalls.push({ args, options });
      if (args[0] === "--version") return { stdout: "Chromium 141.2.0\n", stderr: "", code: 0 };
      return {
        stdout: JSON.stringify({
          success: true,
          data: { content: "ok", status: 200, url: "https://x.test", finalUrl: "https://x.test" },
        }),
        stderr: "",
        code: 0,
      };
    },
    profileDir: join(baseDir, "path-profile"),
  });
  await pathBrowser.callJson(["read", "https://x.test"], { timeoutMs: 1000 });
  const readCall = pathCalls.find((call) => call.args[0] === "--session");
  assert.equal(readCall?.options.env.AGENT_BROWSER_EXECUTABLE_PATH, chromium);
  assert.match(String(readCall?.options.env.AGENT_BROWSER_USER_AGENT), /Chrome\/141\.0\.0\.0/);
  assert.equal(readCall?.options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "120000");
});

/**
 * GIVEN a browser whose version probe fails,
 *
 * WHEN a command runs,
 *
 * THEN the child environment omits the derived user agent and the command still succeeds.
 */
test("browser env tolerates a failed version probe", async () => {
  const calls: Array<{ args: string[]; options: RunOptions }> = [];
  const browser = createAgentBrowser({
    env: {
      PI_WEBFETCH_BIN: "/opt/fake/agent-browser",
      PI_WEBFETCH_BROWSER: "/opt/fake/chrome",
      PATH: "",
    },
    run: async (_command, args, options) => {
      calls.push({ args, options });
      if (args[0] === "--version") throw new Error("probe failed");
      return {
        stdout: JSON.stringify({
          success: true,
          data: { content: "ok", status: 200, url: "https://x.test", finalUrl: "https://x.test" },
        }),
        stderr: "",
        code: 0,
      };
    },
    profileDir: join(baseDir, "failed-version-profile"),
  });
  const data = await browser.callJson(["read", "https://x.test"], { timeoutMs: 1000 });
  assert.equal(data.content, "ok");
  const readCall = calls.find((call) => call.args[0] === "--session");
  assert.equal(readCall?.options.env.AGENT_BROWSER_USER_AGENT, undefined);
  assert.equal(readCall?.options.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "120000");
});

/**
 * GIVEN valid, malformed, AND overlong malformed URLs,
 *
 * WHEN hostOf derives the host,
 *
 * THEN it returns the URL host or a 40-character prefix.
 */
test("hostOf extracts hosts and shortens invalid URLs", () => {
  assert.equal(hostOf("https://example.test/path?q=1"), "example.test");
  assert.equal(hostOf("not a url"), "not a url");
  assert.equal(hostOf("x".repeat(50)), "x".repeat(40));
});

/**
 * GIVEN an Error instance AND a non-Error thrown value,
 *
 * WHEN asError wraps them,
 *
 * THEN it preserves the Error AND stringifies the other value.
 */
test("asError wraps non-Error values", () => {
  const error = new Error("boom");
  assert.equal(asError(error), error);
  assert.equal(asError(42).message, "42");
});

/**
 * GIVEN an existing file that is not executable,
 *
 * WHEN spawnCommand runs it,
 *
 * THEN it rejects with the underlying spawn error instead of the install hint.
 */
test("spawnCommand surfaces non-ENOENT spawn errors", async () => {
  const file = join(baseDir, "not-executable.txt");
  writeFileSync(file, "not executable\n");
  await assert.rejects(
    spawnCommand(file, [], { env: { ...process.env }, timeoutMs: 1000 }),
    (error: unknown) =>
      error instanceof Error && !error.message.includes("agent-browser not found. Install:"),
  );
});

/**
 * GIVEN no PI_WEBFETCH_BIN override AND a configured browser executable,
 *
 * WHEN a browser command runs,
 *
 * THEN the default CLI candidates resolve AND the configured browser drives the user agent.
 */
test("browser env uses a configured executable and default CLI", async () => {
  const calls: Array<{ command: string; args: string[]; options: RunOptions }> = [];
  const browser = createAgentBrowser({
    env: { AGENT_BROWSER_EXECUTABLE_PATH: "/configured/chrome", PATH: "" },
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      if (args[0] === "--version") return { stdout: "Chromium 142.0.0.0\n", stderr: "", code: 0 };
      return { stdout: JSON.stringify({ success: true, data: { content: "configured" } }), stderr: "", code: 0 };
    },
    profileDir: join(baseDir, "configured-profile"),
  });
  const data = await browser.callJson(["read", "https://x.test"], { timeoutMs: 1000 });
  const readCall = calls.find((call) => call.args[0] === "--session");
  assert.equal(data.content, "configured");
  assert.match(String(readCall?.command), /agent-browser$/);
  assert.equal(readCall?.options.env.AGENT_BROWSER_EXECUTABLE_PATH, "/configured/chrome");
  assert.match(String(readCall?.options.env.AGENT_BROWSER_USER_AGENT), /Chrome\/142\.0\.0\.0/);
});

/**
 * GIVEN no browser overrides AND no PATH entries with a browser,
 *
 * WHEN a browser command runs,
 *
 * THEN the child env omits the executable and user agent and keeps the idle timeout.
 */
test("browser env omits browser fields when no browser is found", async () => {
  const calls: RunOptions[] = [];
  const browser = createAgentBrowser({
    env: { PI_WEBFETCH_BIN: "/opt/fake/agent-browser" },
    run: async (_command, _args, options) => {
      calls.push(options);
      return { stdout: JSON.stringify({ success: true, data: { content: "ok" } }), stderr: "", code: 0 };
    },
    profileDir: join(baseDir, "no-browser-profile"),
  });
  const data = await browser.callJson(["read", "https://x.test"], { timeoutMs: 1000 });
  assert.equal(data.content, "ok");
  assert.equal(calls[0]?.env.AGENT_BROWSER_EXECUTABLE_PATH, undefined);
  assert.equal(calls[0]?.env.AGENT_BROWSER_USER_AGENT, undefined);
  assert.equal(calls[0]?.env.AGENT_BROWSER_IDLE_TIMEOUT_MS, "120000");
});

/**
 * GIVEN a successful CLI response without a data payload,
 *
 * WHEN callJson decodes it,
 *
 * THEN it returns an empty object.
 */
test("callJson defaults missing payload data to an empty object", async () => {
  const browser = createAgentBrowser({
    env: { PI_WEBFETCH_BIN: "/opt/fake/agent-browser", PATH: "" },
    run: async () => ({ stdout: JSON.stringify({ success: true }), stderr: "", code: 0 }),
    profileDir: join(baseDir, "empty-data-profile"),
  });
  assert.deepEqual(await browser.callJson(["read"], { timeoutMs: 1000 }), {});
});
