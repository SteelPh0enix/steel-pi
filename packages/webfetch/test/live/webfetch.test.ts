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
const FETCH_MARKER = "LIVE_FETCH_MARKER_7F3A";
const INTERACT_MARKER = "LIVE_INTERACT_MARKER_9C2D";

const pageHtml = `<!doctype html>
<html>
  <body>
    <h1>${FETCH_MARKER}</h1>
    <p>Local live fixture page.</p>
  </body>
</html>`;

const interactHtml = `<!doctype html>
<html>
  <body>
    <h1>Interaction fixture</h1>
    <input id="name" aria-label="Name" />
    <button id="go" onclick="document.getElementById('result').textContent='${INTERACT_MARKER}'">Go</button>
    <p id="result">waiting</p>
  </body>
</html>`;

function liveModel(): string {
  const model = process.env.PI_LIVE_MODEL?.trim();
  if (!model) throw new Error("PI_LIVE_MODEL is required for live tests");
  return model;
}

async function runPi(prompt: string): Promise<{ stdout: string; stderr: string }> {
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
    "web_fetch,web_interact",
    prompt,
  ];
  return execFileAsync(piBin, args, {
    env: { ...process.env },
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function withFixtureServer<T>(fn: (urls: { page: string; interact: string }) => Promise<T>): Promise<T> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/page") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(pageHtml);
      return;
    }
    if (path === "/interact") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(interactHtml);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found");
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
    const base = `http://127.0.0.1:${address.port}`;
    return await fn({ page: `${base}/page`, interact: `${base}/interact` });
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

/**
 * GIVEN the live fixture server, AND pi configured with a real model,
 *
 * WHEN pi runs a web_fetch browser-mode prompt,
 *
 * THEN it exits zero and prints the page marker.
 */
test("web_fetch live browser fetch returns the fixture marker", async () => {
  await withFixtureServer(async ({ page }) => {
    const prompt = `Use the web_fetch tool with mode="browser" and format="text" to fetch ${page}. Reply with only the marker text on the page.`;
    const { stdout } = await runPi(prompt);
    assert.match(stdout, new RegExp(FETCH_MARKER));
  });
});

/**
 * GIVEN the live fixture server, AND pi configured with a real model,
 *
 * WHEN pi runs a web_interact goto/fill/click/text/close prompt,
 *
 * THEN it exits zero and prints the interaction marker.
 */
test("web_interact live flow returns the interaction marker", async () => {
  await withFixtureServer(async ({ interact }) => {
    const prompt = `Use only web_interact on ${interact}. Perform this sequence: goto ${interact}; snapshot with -i to get refs; fill the Name text input with "hello"; click the Go button; read the page with action "text"; close the browser. Reply with only the marker shown on the page after the click.`;
    const { stdout } = await runPi(prompt);
    assert.match(stdout, new RegExp(INTERACT_MARKER));
  });
});
