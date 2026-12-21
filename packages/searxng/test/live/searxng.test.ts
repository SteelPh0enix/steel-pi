import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const piBin = resolve(packageRoot, "../../node_modules/.bin/pi");
const SEARCH_MARKER = "LIVE_SEARCH_MARKER_5E8B";

function liveModel(): string {
  const model = process.env.PI_LIVE_MODEL?.trim();
  if (!model) throw new Error("PI_LIVE_MODEL is required for live tests");
  return model;
}

async function runPi(prompt: string, searxngUrl: string): Promise<{ stdout: string; stderr: string }> {
  const args = [
    "--print",
    "--no-session",
    "--no-extensions",
    "--offline",
    "--extension",
    packageRoot,
    "--model",
    liveModel(),
    "--tools",
    "web_search",
    prompt,
  ];
  return execFileAsync(piBin, args, {
    env: { ...process.env, SEARXNG_URL: searxngUrl },
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function withFixtureSearxng<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/search") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          results: [
            {
              title: SEARCH_MARKER,
              url: "https://example.test/live",
              content: "Live search fixture result.",
              engines: ["fixture"],
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found");
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
    return await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

/**
 * GIVEN the live fixture SearXNG server, AND pi configured with a real model,
 *
 * WHEN pi runs a web_search prompt,
 *
 * THEN it exits zero and prints the result marker.
 */
test("web_search live flow returns the fixture marker", async () => {
  await withFixtureSearxng(async (baseUrl) => {
    const prompt = `Use the web_search tool to search for "live fixture marker". Reply with only the title of the first result.`;
    const { stdout } = await runPi(prompt, baseUrl);
    assert.match(stdout, new RegExp(SEARCH_MARKER));
  });
});
