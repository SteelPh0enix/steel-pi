import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  defaultReadText,
  defaultRunCommand,
  expandApiKey,
  expandConfigValue,
  readProviders,
} from "../../src/config.ts";
import { createDebug } from "../../src/debug.ts";
import { createEngineContext, createJsonClient, PROBE_TIMEOUT_MS, serverRoot } from "../../src/http.ts";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(
  calls: FetchCall[],
  reply: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return reply(url, init);
  }) as typeof fetch;
}

/**
 * GIVEN debug logging disabled and enabled through LOCAL_LLM_COMPAT_DEBUG,
 *
 * WHEN the created loggers receive messages,
 *
 * THEN the disabled logger writes nothing and the enabled logger prefixes each message with a newline.
 */
test("createDebug gates writes on LOCAL_LLM_COMPAT_DEBUG", () => {
  const off: string[] = [];
  const on: string[] = [];
  createDebug({}, (text) => off.push(text))("hello");
  createDebug({ LOCAL_LLM_COMPAT_DEBUG: "1" }, (text) => on.push(text))("hello");
  assert.deepEqual(off, []);
  assert.deepEqual(on, ["local-llm-compat: hello\n"]);
});

/**
 * GIVEN valid and invalid base URLs with paths, queries, fragments, and trailing slashes,
 *
 * WHEN serverRoot normalizes each input,
 *
 * THEN HTTP(S) roots lose query, hash, trailing slash, and /v1, while invalid inputs return undefined.
 */
test("serverRoot normalizes HTTP roots and rejects invalid inputs", () => {
  assert.equal(serverRoot("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080");
  assert.equal(serverRoot("https://example.test/api/v1/?x=1#frag"), "https://example.test/api");
  assert.equal(serverRoot("http://example.test/"), "http://example.test");
  assert.equal(serverRoot("https://example.test"), "https://example.test");
  assert.equal(serverRoot("ftp://example.test/v1"), undefined);
  assert.equal(serverRoot("not a url"), undefined);
  assert.equal(serverRoot(""), undefined);
  assert.equal(PROBE_TIMEOUT_MS, 2000);
});

/**
 * GIVEN a JSON client with headers and a successful fetch transport,
 *
 * WHEN get fetches with and without a caller signal,
 *
 * THEN it returns parsed JSON and passes headers plus a timeout-linked signal to fetch.
 */
test("createJsonClient sends headers and links optional caller signals", async () => {
  const calls: FetchCall[] = [];
  const client = createJsonClient({
    fetch: fakeFetch(calls, () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    headers: { authorization: "Bearer token" },
    timeoutMs: 100,
    debug: () => {},
  });
  const controller = new AbortController();
  assert.deepEqual(await client.get("http://fixture/v1/models", controller.signal), { ok: true });
  assert.deepEqual(await client.get("http://fixture/other"), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "http://fixture/v1/models");
  assert.deepEqual(calls[0].init?.headers, { authorization: "Bearer token" });
  assert.ok(calls[0].init?.signal instanceof AbortSignal);
  assert.ok(calls[1].init?.signal instanceof AbortSignal);
});

/**
 * GIVEN a JSON client whose transport returns non-OK or invalid JSON responses,
 *
 * WHEN get fetches those URLs,
 *
 * THEN non-OK yields undefined without logging and invalid JSON yields undefined with a debug log.
 */
test("createJsonClient handles non-OK and invalid JSON responses", async () => {
  const messages: string[] = [];
  const failingJson = createJsonClient({
    fetch: fakeFetch([], () => new Response("not json", { status: 200 })),
    timeoutMs: 100,
    debug: (message) => messages.push(message),
  });
  const notOk = createJsonClient({
    fetch: fakeFetch([], () => new Response("missing", { status: 404 })),
    timeoutMs: 100,
    debug: (message) => messages.push(message),
  });
  assert.equal(await failingJson.get("http://fixture/broken"), undefined);
  assert.equal(await notOk.get("http://fixture/missing"), undefined);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^http:\/\/fixture\/broken: SyntaxError/);
});

/**
 * GIVEN fetches that reject with an Error and a string, AND another fetch that aborts on timeout,
 *
 * WHEN the JSON client fetches those URLs,
 *
 * THEN every failure resolves to undefined and is logged with its URL and error text.
 */
test("createJsonClient logs rejections and timeouts as undefined", async () => {
  const messages: string[] = [];
  const rejectError = createJsonClient({
    fetch: fakeFetch([], () => Promise.reject(new Error("boom"))),
    timeoutMs: 100,
    debug: (message) => messages.push(message),
  });
  const rejectString = createJsonClient({
    fetch: fakeFetch([], () => Promise.reject("plain failure")),
    timeoutMs: 100,
    debug: (message) => messages.push(message),
  });
  const slow = createJsonClient({
    fetch: fakeFetch([], async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error("missing abort signal");
      await once(signal, "abort");
      throw signal.reason;
    }),
    timeoutMs: 5,
    debug: (message) => messages.push(message),
  });
  assert.equal(await rejectError.get("http://fixture/error"), undefined);
  assert.equal(await rejectString.get("http://fixture/string"), undefined);
  assert.equal(await slow.get("http://fixture/slow"), undefined);
  assert.equal(messages.length, 3);
  assert.match(messages[0], /http:\/\/fixture\/error: Error: boom/);
  assert.match(messages[1], /http:\/\/fixture\/string: plain failure/);
  assert.match(messages[2], /http:\/\/fixture\/slow: TimeoutError/);
});

/**
 * GIVEN an engine context backed by a counting JSON client,
 *
 * WHEN getJson requests the same URL twice and a different URL once,
 *
 * THEN the repeated URL uses the cached promise and only distinct URLs call the client.
 */
test("createEngineContext memoizes requests per URL", async () => {
  const calls: string[] = [];
  const debug = (message: string) => {
    assert.equal(typeof message, "string");
  };
  const ctx = createEngineContext(
    "http://fixture",
    {
      get: async <T>(url: string): Promise<T | undefined> => {
        calls.push(url);
        return { url } as T;
      },
    },
    debug,
  );
  const first = await ctx.getJson<{ url: string }>("http://fixture/v1/models");
  const second = await ctx.getJson<{ url: string }>("http://fixture/v1/models");
  await ctx.getJson<{ url: string }>("http://fixture/other");
  assert.equal(ctx.root, "http://fixture");
  assert.equal(ctx.debug, debug);
  assert.deepEqual(first, { url: "http://fixture/v1/models" });
  assert.equal(first, second);
  assert.deepEqual(calls, ["http://fixture/v1/models", "http://fixture/other"]);
});

/**
 * GIVEN a temporary file containing UTF-8 text,
 *
 * WHEN defaultReadText reads it,
 *
 * THEN it resolves with the exact file contents.
 */
test("defaultReadText reads file contents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "local-llm-read-"));
  const file = join(dir, "models.json");
  try {
    writeFileSync(file, "file contents\n");
    assert.equal(await defaultReadText(file), "file contents\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * GIVEN a shell command printing surrounding whitespace,
 *
 * WHEN defaultRunCommand runs it,
 *
 * THEN stdout is returned without trimming.
 */
test("defaultRunCommand returns untrimmed stdout", () => {
  assert.equal(defaultRunCommand("printf '  ok  '"), "  ok  ");
});

/**
 * GIVEN literal, environment, malformed reference, and command API key values,
 *
 * WHEN expandConfigValue resolves them,
 *
 * THEN literals and invalid references stay intact, environment values resolve, and commands trim or fail empty.
 */
test("expandConfigValue expands literals, environment references, and commands", () => {
  const env = { PRESENT: "secret", EMPTY: "" };
  const run = (command: string) => ` ${command} output\n`;
  const wrapped = "$" + "{PRESENT}";
  const unclosed = "$" + "{UNCLOSED";
  assert.equal(expandConfigValue("literal", env, run), "literal");
  assert.equal(expandConfigValue("$PRESENT", env, run), "secret");
  assert.equal(expandConfigValue(wrapped, env, run), "secret");
  assert.equal(expandConfigValue("$MISSING", env, run), "");
  assert.equal(expandConfigValue("$EMPTY", env, run), "");
  assert.equal(expandConfigValue(unclosed, env, run), unclosed);
  assert.equal(expandConfigValue("$1BAD", env, run), "$1BAD");
  assert.equal(expandConfigValue("$", env, run), "$");
  assert.equal(expandConfigValue("!echo hi", env, run), "echo hi output");
  assert.equal(
    expandConfigValue("!false", env, () => {
      throw new Error("command failed");
    }),
    "",
  );
});

/**
 * GIVEN providers with missing, empty, literal, environment, and command API keys,
 *
 * WHEN expandApiKey resolves them,
 *
 * THEN empty results become undefined and non-empty results stay strings.
 */
test("expandApiKey maps empty expansions to undefined", () => {
  const env = { TOKEN: "abc" };
  const run = (command: string) => `${command}-key`;
  assert.equal(expandApiKey({}, env, run), undefined);
  assert.equal(expandApiKey({ apiKey: "" }, env, run), undefined);
  assert.equal(expandApiKey({ apiKey: "$MISSING" }, env, run), undefined);
  assert.equal(expandApiKey({ apiKey: "none" }, env, run), "none");
  assert.equal(expandApiKey({ apiKey: "$TOKEN" }, env, run), "abc");
  assert.equal(expandApiKey({ apiKey: "!echo" }, env, run), "echo-key");
});

/**
 * GIVEN a missing models.json and an unreadable models.json reader,
 *
 * WHEN readProviders loads providers,
 *
 * THEN it returns an empty map and logs the failure.
 */
test("readProviders returns empty on read failure", async () => {
  const messages: string[] = [];
  const missing = await readProviders(join(tmpdir(), "does-not-exist-local-llm"), defaultReadText, (message) =>
    messages.push(message),
  );
  assert.equal(missing.size, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^models\.json unreadable: /);
});

/**
 * GIVEN an empty models.json payload,
 *
 * WHEN readProviders loads providers,
 *
 * THEN it returns an empty map without logging.
 */
test("readProviders returns empty for empty text", async () => {
  const messages: string[] = [];
  const providers = await readProviders(
    "/agent",
    async () => "",
    (message) => messages.push(message),
  );
  assert.equal(providers.size, 0);
  assert.deepEqual(messages, []);
});

/**
 * GIVEN a BOM-prefixed models.json with provider entries,
 *
 * WHEN readProviders loads providers,
 *
 * THEN the BOM is stripped and the provider map is returned by name.
 */
test("readProviders parses providers with a UTF-8 BOM", async () => {
  const providers = await readProviders(
    "/agent",
    async () => '\uFEFF{"providers":{"local":{"baseUrl":"http://x/v1","models":[{"id":"m"}]}}}',
    () => {},
  );
  assert.equal(providers.size, 1);
  assert.equal(providers.get("local")?.baseUrl, "http://x/v1");
  assert.equal(providers.get("local")?.models?.[0]?.id, "m");
});

/**
 * GIVEN a models.json object with no providers property,
 *
 * WHEN readProviders loads providers,
 *
 * THEN it returns an empty map.
 */
test("readProviders tolerates missing providers property", async () => {
  const providers = await readProviders(
    "/agent",
    async () => "{}",
    () => {},
  );
  assert.equal(providers.size, 0);
});

/**
 * GIVEN malformed JSON and a JSON null payload,
 *
 * WHEN readProviders loads providers,
 *
 * THEN both failures return an empty map and log the unreadable file.
 */
test("readProviders logs malformed and null JSON", async () => {
  const messages: string[] = [];
  const malformed = await readProviders(
    "/agent",
    async () => "{",
    (message) => messages.push(message),
  );
  const nullJson = await readProviders(
    "/agent",
    async () => "null",
    (message) => messages.push(message),
  );
  assert.equal(malformed.size, 0);
  assert.equal(nullJson.size, 0);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /^models\.json unreadable: SyntaxError/);
  assert.match(messages[1], /^models\.json unreadable: TypeError/);
});
