#!/usr/bin/env node

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const loggedEnvKeys = [
  "PI_WEBFETCH_BIN",
  "PI_WEBFETCH_BROWSER",
  "PI_WEBFETCH_PROFILE",
  "AGENT_BROWSER_EXECUTABLE_PATH",
  "AGENT_BROWSER_USER_AGENT",
  "AGENT_BROWSER_IDLE_TIMEOUT_MS",
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_URL",
  "AI_GATEWAY_MODEL",
];

function logInvocation() {
  if (!process.env.FAKE_AB_LOG) return;
  const env = {};
  for (const key of loggedEnvKeys) env[key] = process.env[key] ?? null;
  appendFileSync(process.env.FAKE_AB_LOG, `${JSON.stringify({ argv, env })}\n`);
}

function outputJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function failJson(error) {
  outputJson({ success: false, error });
  process.exitCode = 1;
}

function failStderr(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs() {
  let profile = "";
  let index = 0;
  while (index < argv.length) {
    if (argv[index] === "--session") {
      index += 2;
      continue;
    }
    if (argv[index] === "--profile") {
      profile = argv[index + 1] ?? "";
      index += 2;
      continue;
    }
    break;
  }
  let rest = argv.slice(index);
  const json = rest.at(-1) === "--json";
  if (json) rest = rest.slice(0, -1);
  return { profile, json, command: rest[0], args: rest.slice(1) };
}

function statePath(profile) {
  return join(profile, "fake-agent-browser-state.json");
}

function readState(profile) {
  if (!profile) return {};
  const path = statePath(profile);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

function writeState(profile, state) {
  if (!profile) return;
  mkdirSync(profile, { recursive: true });
  writeFileSync(statePath(profile), JSON.stringify(state));
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url.slice(0, 40);
  }
}

function responseFor(url, rendered, state, flags) {
  const path = pathnameOf(url);
  if (path === "/bare") return { status: 200 };
  if (path === "/url-only") return { content: "URL_ONLY_MARKER", status: 200, url };
  let content;
  switch (path) {
    case "/bot-wall":
      content = rendered ? "RENDERED_BOT_WALL_MARKER" : "Just a moment... checking your browser";
      break;
    case "/empty":
      content = rendered ? "RENDERED_EMPTY_MARKER" : "";
      break;
    case "/error":
      content = "RENDERED_ERROR_RECOVERY";
      break;
    case "/long":
      content = "0123456789".repeat(10);
      break;
    case "/huge":
      content = "x".repeat(200005);
      break;
    case "/preview":
      content = "p".repeat(900);
      break;
    case "/newlines":
      content = "a\n\n\n\nb";
      break;
    case "/redirect":
      content = "REDIRECT_MARKER";
      break;
    case "/error-render-fail":
      content = "Just a moment... checking your browser";
      break;
    case "/interact":
      content = rendered
        ? `INTERACT_MARKER filled=${state.filled ?? ""} clicked=${state.clicked ? "yes" : "no"}`
        : "HTTP_INTERACT_MARKER";
      break;
    default:
      content = rendered ? "RENDERED_PAGE_MARKER" : "HTTP_PAGE_MARKER";
      break;
  }
  if (flags.has("--raw")) content = `RAW:${content}`;
  if (flags.has("--outline")) content = `OUTLINE:${content}`;
  if (flags.filter !== undefined) content = `${content} FILTER(${flags.filter})`;
  const data = { content, status: 200, url, finalUrl: url };
  if (path === "/redirect") data.finalUrl = "http://example.test/new";
  return data;
}

function parseReadArgs(args) {
  let url;
  let filter;
  const flags = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--filter") {
      filter = args[index + 1];
      index += 1;
    } else if (arg === "--raw" || arg === "--outline") {
      flags.add(arg);
    } else if (arg) {
      url = arg;
    }
  }
  return { url, flags: { has: (flag) => flags.has(flag), filter } };
}

async function handleRead(args, profile) {
  const parsed = parseReadArgs(args);
  const state = readState(profile);
  const rendered = parsed.url === undefined;
  const url = rendered ? (state.currentUrl ?? "about:blank") : parsed.url;
  const path = pathnameOf(url);
  if (path === "/slow" || path === "/slow-open") {
    if (process.env.FAKE_AB_READY_FILE) writeFileSync(process.env.FAKE_AB_READY_FILE, "");
    await sleep(10_000);
  }
  if (rendered && path === "/error-render-fail") {
    failStderr("RENDER_FAILED");
    return;
  }
  if (!rendered) {
    if (path === "/error" || path === "/both-error") {
      failJson("HTTP_ERROR_MARKER");
      return;
    }
    if (path === "/stderr-error") {
      failStderr("FAKE_STDERR_ERROR");
      return;
    }
    if (path === "/silent-error") {
      process.exitCode = 1;
      return;
    }
    if (path === "/json-failure") {
      outputJson({ success: false, error: "JSON_FAILURE_MARKER" });
      return;
    }
    if (path === "/garbage") {
      process.stdout.write("not json\n");
      return;
    }
  }
  outputJson({ success: true, data: responseFor(url, rendered, state, parsed.flags) });
}

async function handleOpen(args, profile) {
  const url = args[0];
  if (!url) {
    failStderr("OPEN_REQUIRES_URL");
    return;
  }
  const path = pathnameOf(url);
  if (path === "/both-error") {
    failStderr("RENDER_FAILED");
    return;
  }
  if (path === "/open-fail") {
    failStderr("OPEN_FAILED");
    return;
  }
  writeState(profile, { currentUrl: url, filled: "", clicked: false });
  outputJson({ success: true, data: { url, finalUrl: url } });
}

async function handleWait(args) {
  const textIndex = args.indexOf("--text");
  const text = textIndex >= 0 ? args[textIndex + 1] : "";
  if (text.includes("NEVER")) {
    failStderr("WAIT_MISSING_MARKER");
    return;
  }
  outputJson({ success: true });
}

async function handleClick(args, profile) {
  const target = args[0];
  if (target.startsWith("#fail")) {
    failJson("CLICK_FAILED");
    return;
  }
  const state = readState(profile);
  writeState(profile, { ...state, clicked: true });
  outputJson({ success: true });
}

async function handleFill(args, profile) {
  const [target, value] = args;
  if (target.startsWith("#fail")) {
    failJson("FILL_FAILED");
    return;
  }
  const state = readState(profile);
  writeState(profile, { ...state, filled: value });
  outputJson({ success: true });
}

async function handlePress(args) {
  if (args[0] === "Fail") {
    failJson("PRESS_FAILED");
    return;
  }
  outputJson({ success: true });
}

async function handleScreenshot(args) {
  if (args.includes("#fail")) {
    failJson("SCREENSHOT_FAILED");
    return;
  }
  const file = args.at(-1);
  if (!file) {
    failStderr("SCREENSHOT_REQUIRES_FILE");
    return;
  }
  const png = Buffer.alloc(1024);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(file, png);
  outputJson({ success: true });
}

async function handleClose(_args, profile) {
  if (profile && existsSync(statePath(profile))) rmSync(statePath(profile), { force: true });
  outputJson({ success: true });
}

async function main() {
  logInvocation();
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write("Chromium 123.0.1.2\n");
    return;
  }
  const { profile, command, args } = parseArgs();
  switch (command) {
    case "read":
      await handleRead(args, profile);
      break;
    case "open":
      await handleOpen(args, profile);
      break;
    case "wait":
      await handleWait(args);
      break;
    case "snapshot":
      process.stdout.write(`SNAPSHOT_MARKER${args.includes("-u") ? " URLS" : ""}\n`);
      break;
    case "click":
      await handleClick(args, profile);
      break;
    case "fill":
      await handleFill(args, profile);
      break;
    case "press":
      await handlePress(args);
      break;
    case "scroll":
      outputJson({ success: true });
      break;
    case "screenshot":
      await handleScreenshot(args);
      break;
    case "close":
      await handleClose(args, profile);
      break;
    default:
      failStderr(`unknown command: ${command ?? ""}`);
      break;
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
