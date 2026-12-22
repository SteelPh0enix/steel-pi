import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clean } from "./text.ts";
import type { CliData, CliJson } from "./types.ts";

const SESSION = "pi-webfetch";
const BROWSERS = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
const STRIP_ENV = ["AI_GATEWAY_API_KEY", "AI_GATEWAY_URL", "AI_GATEWAY_MODEL"];
/** Timeout for a plain HTTP agent-browser read. */
export const HTTP_TIMEOUT_MS = 20_000;
/** Timeout for browser commands that drive Chromium. */
export const BROWSER_TIMEOUT_MS = 90_000;
/** Timeout for closing the browser session. */
export const CLOSE_TIMEOUT_MS = 30_000;
/** Default scroll distance used by web_interact. */
export const DEFAULT_SCROLL_PX = 600;
/** Timeout for the browser --version probe. */
export const VERSION_TIMEOUT_MS = 5000;

/** Options passed to a command runner. */
export interface RunOptions {
  /** Environment variables for the child process. */
  env: NodeJS.ProcessEnv;
  /** Timeout in milliseconds before the child is killed. */
  timeoutMs: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Captured output and exit code from a command. */
export interface RunResult {
  /** Text written to stdout. */
  stdout: string;
  /** Text written to stderr. */
  stderr: string;
  /** Process exit code. */
  code: number;
}

/** Runs an agent-browser command and resolves with its captured output. */
export type AgentBrowserRun = (command: string, args: string[], options: RunOptions) => Promise<RunResult>;

/** Per-call options for AgentBrowser methods. */
export interface CallOptions {
  /** Timeout in milliseconds for the CLI call. */
  timeoutMs: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Thin interface around agent-browser CLI calls. */
export interface AgentBrowser {
  /** Runs a CLI command and rejects on a nonzero exit code. */
  callCli(args: string[], options: CallOptions): Promise<RunResult>;
  /** Runs a CLI command with --json and returns its data payload. */
  callJson(args: string[], options: CallOptions): Promise<CliData>;
}

/** Construction options for createAgentBrowser. */
export interface AgentBrowserOptions {
  /** Environment used for child processes and configuration lookups. */
  env?: NodeJS.ProcessEnv;
  /** Command runner override for tests. */
  run?: AgentBrowserRun;
  /** Profile directory override. */
  profileDir?: string;
}

/** Spawns a command and resolves with stdout, stderr, and exit code. */
export function spawnCommand(command: string, args: string[], options: RunOptions): Promise<RunResult> {
  const script = /\.mjs$/i.test(command);
  const executable = script ? process.execPath : command;
  const argv = script ? [command, ...args] : args;
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(executable, argv, { stdio: ["ignore", "pipe", "pipe"], env: options.env });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(
      () => fail(new Error(`Timed out after ${Math.round(options.timeoutMs / 1000)}s`)),
      options.timeoutMs,
    );
    const onAbort = () => fail(new Error("Cancelled"));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    function fail(error: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      rejectRun(error);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        fail(new Error(`agent-browser not found. Install: npm install -g agent-browser (or set PI_WEBFETCH_BIN)`));
        return;
      }
      fail(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolveRun({ stdout, stderr, code: code ?? 0 });
    });
  });
}

function parseJson(stdout: string): CliJson | undefined {
  try {
    return JSON.parse(stdout) as CliJson;
  } catch {
    return undefined;
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function platformToken(): string {
  if (process.platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  return process.arch === "arm64" ? "X11; Linux aarch64" : "X11; Linux x86_64";
}

function nonHeadlessUserAgent(version: string): string {
  return `Mozilla/5.0 (${platformToken()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`;
}

/** Creates an AgentBrowser that caches the child environment and browser version per instance. */
export function createAgentBrowser(options: AgentBrowserOptions = {}): AgentBrowser {
  const env = options.env ?? process.env;
  const runCommand = options.run ?? spawnCommand;
  let browserVersion: Promise<string | undefined> | undefined;
  let childEnvPromise: Promise<NodeJS.ProcessEnv> | undefined;

  function profileDir(): string {
    const dir =
      options.profileDir?.trim() ||
      env.PI_WEBFETCH_PROFILE?.trim() ||
      join(homedir(), ".pi/agent/data/webfetch-profile");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function cliBin(): string {
    const override = env.PI_WEBFETCH_BIN?.trim();
    if (override) return override;
    const home = homedir();
    const candidates = [
      join(home, ".npm-global/bin/agent-browser"),
      "/usr/local/bin/agent-browser",
      "/run/current-system/sw/bin/agent-browser",
    ];
    return candidates.find((path) => existsSync(path)) ?? "agent-browser";
  }

  function detectBrowser(): string | undefined {
    const override = env.PI_WEBFETCH_BROWSER?.trim();
    if (override) return override;
    const configured = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
    if (configured) return configured;
    for (const dir of (env.PATH ?? "").split(":")) {
      for (const name of BROWSERS) {
        const path = join(dir, name);
        if (dir && existsSync(path)) return realpath(path);
      }
    }
    return undefined;
  }

  function chromeMajor(browser: string): Promise<string | undefined> {
    browserVersion ??= runCommand(browser, ["--version"], { env: { ...env }, timeoutMs: VERSION_TIMEOUT_MS })
      .then(({ stdout }) => /(?:Chrome|Chromium)[/\s]+(\d+)/.exec(stdout)?.[1])
      .catch(() => undefined);
    return browserVersion;
  }

  function childEnv(): Promise<NodeJS.ProcessEnv> {
    childEnvPromise ??= (async () => {
      const child: NodeJS.ProcessEnv = { ...env };
      for (const key of STRIP_ENV) delete child[key];
      const browser = detectBrowser();
      if (browser) child.AGENT_BROWSER_EXECUTABLE_PATH = browser;
      if (!child.AGENT_BROWSER_USER_AGENT && browser) {
        const version = await chromeMajor(browser);
        if (version) {
          child.AGENT_BROWSER_USER_AGENT = nonHeadlessUserAgent(version);
        }
      }
      if (!child.AGENT_BROWSER_IDLE_TIMEOUT_MS) child.AGENT_BROWSER_IDLE_TIMEOUT_MS = "120000";
      return child;
    })();
    return childEnvPromise;
  }

  async function callCli(args: string[], callOptions: CallOptions): Promise<RunResult> {
    const child = await childEnv();
    const result = await runCommand(cliBin(), ["--session", SESSION, "--profile", profileDir(), ...args], {
      env: child,
      timeoutMs: callOptions.timeoutMs,
      signal: callOptions.signal,
    });
    if (result.code !== 0) {
      const payload = parseJson(result.stdout);
      const message = payload?.error ?? `${result.stderr}\n${result.stdout}`.trim();
      throw new Error(clean(message, 600) || `agent-browser exited ${result.code}`);
    }
    return result;
  }

  async function callJson(args: string[], callOptions: CallOptions): Promise<CliData> {
    const { stdout } = await callCli([...args, "--json"], callOptions);
    const payload = parseJson(stdout);
    if (!payload) throw new Error(`Unexpected agent-browser output: ${clean(stdout, 200)}`);
    if (payload.success === false) {
      throw new Error(clean(payload.error ?? "agent-browser reported a failure", 400));
    }
    return payload.data ?? {};
  }

  return { callCli, callJson };
}
