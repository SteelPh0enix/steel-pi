import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { asError, errMessage } from "../../src/errors.ts";
import {
  buildSearchUrl,
  clampPage,
  createSearxngClient,
  linkSignals,
  normalizeRequest,
  resolveBaseUrl,
  type SearxngClient,
} from "../../src/search.ts";
import { clean, collectResults, formatResults } from "../../src/text.ts";
import type { SearchRequest, SearxResult } from "../../src/types.ts";

function request(overrides: Partial<SearchRequest> = {}): SearchRequest {
  return { query: "test", page: 1, categories: "general", ...overrides };
}

/**
 * GIVEN environments with an unset or whitespace SEARXNG_URL, AND values with
 *       trailing slashes,
 *
 * WHEN resolveBaseUrl is called,
 *
 * THEN it returns the default URL, AND the trimmed configured URLs.
 */
test("resolveBaseUrl defaults and trims trailing slashes", () => {
  assert.equal(resolveBaseUrl({}), "http://127.0.0.1:7777");
  assert.equal(resolveBaseUrl({ SEARXNG_URL: "   " }), "http://127.0.0.1:7777");
  assert.equal(resolveBaseUrl({ SEARXNG_URL: "  https://search.test/base///  " }), "https://search.test/base");
});

/**
 * GIVEN SEARXNG_URL values with a non-http scheme, a malformed URL, AND
 *       trailing slashes,
 *
 * WHEN resolveBaseUrl is called,
 *
 * THEN it rejects the invalid values, AND keeps a valid uppercase scheme.
 */
test("resolveBaseUrl rejects invalid URLs", () => {
  assert.throws(() => resolveBaseUrl({ SEARXNG_URL: "ftp://search.test" }), /Invalid SEARXNG_URL/);
  assert.throws(() => resolveBaseUrl({ SEARXNG_URL: "http://" }), /Invalid SEARXNG_URL/);
  assert.throws(() => resolveBaseUrl({ SEARXNG_URL: "http:search.test" }), /Invalid SEARXNG_URL/);
  assert.throws(() => resolveBaseUrl({ SEARXNG_URL: "http://[" }), /Invalid SEARXNG_URL/);
  assert.equal(resolveBaseUrl({ SEARXNG_URL: "HTTP://search.test/" }), "HTTP://search.test");
});

/**
 * GIVEN undefined, zero, negative, fractional, and oversized page values,
 *
 * WHEN clampPage is called,
 *
 * THEN it returns the page clamped to the 1 through 10 range.
 */
test("clampPage applies defaults and bounds", () => {
  assert.equal(clampPage(undefined), 1);
  assert.equal(clampPage(0), 1);
  assert.equal(clampPage(-4), 1);
  assert.equal(clampPage(2.9), 2);
  assert.equal(clampPage(99), 10);
});

/**
 * GIVEN web_search parameters with padding, defaults, AND optional fields,
 *
 * WHEN normalizeRequest is called,
 *
 * THEN the query and options are trimmed, AND defaults and bounds are applied.
 */
test("normalizeRequest trims values and applies defaults", () => {
  assert.deepEqual(normalizeRequest({ query: "  rust  " }), {
    query: "rust",
    page: 1,
    categories: "general",
    language: undefined,
    timeRange: undefined,
  });
  assert.deepEqual(
    normalizeRequest({ query: " rust ", page: 3, categories: " news, it ", language: " pl ", time_range: "week" }),
    { query: "rust", page: 3, categories: "news, it", language: "pl", timeRange: "week" },
  );
  assert.deepEqual(normalizeRequest({ query: "q", categories: "  ", language: "  " }), {
    query: "q",
    page: 1,
    categories: "general",
    language: undefined,
    timeRange: undefined,
  });
});

/**
 * GIVEN a whitespace-only search query,
 *
 * WHEN normalizeRequest is called,
 *
 * THEN it rejects the empty query.
 */
test("normalizeRequest rejects blank queries", () => {
  assert.throws(() => normalizeRequest({ query: "   " }), /Query cannot be empty/);
});

/**
 * GIVEN a normalized request with all optional fields,
 *
 * WHEN buildSearchUrl is called,
 *
 * THEN the resulting URL carries the query, page, category, language, AND time
 *      range parameters.
 */
test("buildSearchUrl includes request parameters", () => {
  const url = buildSearchUrl("http://search.test:7777", {
    query: "pi agent",
    page: 2,
    categories: "news,it",
    language: "pl",
    timeRange: "month",
  });
  assert.equal(url.pathname, "/search");
  assert.equal(url.searchParams.get("q"), "pi agent");
  assert.equal(url.searchParams.get("format"), "json");
  assert.equal(url.searchParams.get("pageno"), "2");
  assert.equal(url.searchParams.get("categories"), "news,it");
  assert.equal(url.searchParams.get("language"), "pl");
  assert.equal(url.searchParams.get("time_range"), "month");
});

/**
 * GIVEN a normalized request without language or time range,
 *
 * WHEN buildSearchUrl is called,
 *
 * THEN the optional parameters are omitted.
 */
test("buildSearchUrl omits unset optional parameters", () => {
  const url = buildSearchUrl("https://search.test", request());
  assert.equal(url.searchParams.has("language"), false);
  assert.equal(url.searchParams.has("time_range"), false);
});

/**
 * GIVEN a caller abort controller and a long timeout,
 *
 * WHEN the caller aborts and the linked signal is cleaned up,
 *
 * THEN the linked signal aborts with it.
 */
test("linkSignals follows caller aborts and cleans up", () => {
  const caller = new AbortController();
  const linked = linkSignals(caller.signal, 60_000);
  assert.equal(linked.signal.aborted, false);
  caller.abort();
  assert.equal(linked.signal.aborted, true);
  linked.cleanup();
});

/**
 * GIVEN no caller signal and a short timeout,
 *
 * WHEN the timeout elapses,
 *
 * THEN the linked signal aborts.
 */
test("linkSignals aborts when the timeout elapses", async () => {
  const linked = linkSignals(undefined, 5);
  await once(linked.signal, "abort");
  assert.equal(linked.signal.aborted, true);
  linked.cleanup();
});

/**
 * GIVEN an already-aborted caller signal,
 *
 * WHEN linkSignals is called,
 *
 * THEN the linked signal starts aborted.
 */
test("linkSignals starts aborted for an already-aborted signal", () => {
  const caller = new AbortController();
  caller.abort();
  const linked = linkSignals(caller.signal, 60_000);
  assert.equal(linked.signal.aborted, true);
  linked.cleanup();
});

/**
 * GIVEN non-string values, whitespace-heavy strings, AND small limits,
 *
 * WHEN clean is called,
 *
 * THEN non-strings become empty, whitespace collapses, AND long text gets an ellipsis.
 */
test("clean collapses whitespace and truncates", () => {
  assert.equal(clean(undefined, 10), "");
  assert.equal(clean(42, 10), "");
  assert.equal(clean("  a   b  ", 10), "a b");
  assert.equal(clean("ab cdef", 4), "ab…");
});

/**
 * GIVEN results with empty entries, duplicate URLs, duplicate titles, invalid
 *       URLs, AND more than ten unique entries,
 *
 * WHEN collectResults is called,
 *
 * THEN empties and duplicates are dropped, AND only ten results survive.
 */
test("collectResults drops empties, duplicates, and extras", () => {
  const results = [
    null as unknown as SearxResult,
    {},
    { url: "https://Example.test/page/?utm=1" },
    { url: "https://example.test/page?utm=1" },
    { url: "https://example.test/page?utm=2" },
    { title: "No URL" },
    { title: "No URL" },
    { url: "not a url", title: "Broken URL" },
    { url: "not a url", title: "Broken URL" },
    ...Array.from({ length: 8 }, (_, index) => ({ url: `https://example.test/item${index}` })),
  ];
  const collected = collectResults(results);
  assert.equal(collected.length, 10);
  assert.equal(collected[0]?.url, "https://Example.test/page/?utm=1");
  assert.equal(collected[1]?.url, "https://example.test/page?utm=2");
  assert.equal(collected[2]?.title, "No URL");
  assert.equal(collected[3]?.title, "Broken URL");
  assert.equal(collected[9]?.url, "https://example.test/item5");
});

/**
 * GIVEN a page with no results and no engine errors,
 *
 * WHEN formatResults is called,
 *
 * THEN it reports the empty page and no further page.
 */
test("formatResults reports an empty page", () => {
  assert.deepEqual(formatResults({ query: "nothing", page: 2, results: [], engineErrors: [] }), {
    text: 'No results for "nothing" on page 2.',
    possiblyMore: false,
  });
});

/**
 * GIVEN results with titles, URLs, snippets, engines, AND publication dates,
 *
 * WHEN formatResults is called,
 *
 * THEN each result is rendered as numbered lines with its metadata.
 */
test("formatResults formats result fields", () => {
  const results: SearxResult[] = [
    {
      title: "  First   result  ",
      url: "https://example.test/first",
      content: "  snippet   text  ",
      engines: ["google", "bing"],
      publishedDate: "2026-12-21T10:00:00Z",
    },
    { url: "https://example.test/no-title", engine: "duckduckgo" },
    { title: "", url: "", publishedDate: null },
  ];
  assert.deepEqual(formatResults({ query: "q", page: 1, results, engineErrors: [] }), {
    text: [
      "1. First result",
      "   https://example.test/first",
      "   snippet text",
      "   (via google, bing | published 2026-12-21)",
      "",
      "2. https://example.test/no-title",
      "   https://example.test/no-title",
      "   (via duckduckgo)",
      "",
      "3. Untitled result",
    ].join("\n"),
    possiblyMore: false,
  });
});

/**
 * GIVEN long field values, empty engine lists, AND missing dates,
 *
 * WHEN formatResults is called,
 *
 * THEN each field is truncated at its limit, AND fallbacks are used.
 */
test("formatResults enforces field limits and fallbacks", () => {
  const longTitle = `t${"i".repeat(130)}`;
  const longSnippet = `s${"p".repeat(450)}`;
  const longEngine = `e${"n".repeat(70)}`;
  const results: SearxResult[] = [
    {
      title: longTitle,
      url: "https://example.test/long",
      content: longSnippet,
      engines: [],
      engine: longEngine,
      publishedDate: null,
    },
    {
      title: "  ",
      url: "https://example.test/fallback-title",
      publishedDate: "2026-12-21",
    },
  ];
  const lines = formatResults({ query: "limits", page: 1, results, engineErrors: [] }).text.split("\n");
  assert.equal(lines[0], `1. ${longTitle.slice(0, 119)}…`);
  assert.equal(lines[2], `   ${longSnippet.slice(0, 399)}…`);
  assert.equal(lines[3], `   (via ${longEngine.slice(0, 59)}…)`);
  assert.equal(lines[5], "2. https://example.test/fallback-title");
  assert.equal(lines[7], "   (published 2026-12-21)");
});

/**
 * GIVEN full result pages on an intermediate page and the last page, AND
 *       unresponsive engines,
 *
 * WHEN formatResults is called,
 *
 * THEN the intermediate page names the next page, AND the last page does not.
 */
test("formatResults marks full pages and formats engine errors", () => {
  const results = Array.from({ length: 10 }, (_, index) => ({
    title: `r${index}`,
    url: `https://example.test/${index}`,
  }));
  const intermediate = formatResults({
    query: "q",
    page: 2,
    results,
    engineErrors: [
      ["google", "timeout"],
      ["bing", "429"],
    ],
  });
  assert.equal(intermediate.possiblyMore, true);
  assert.match(
    intermediate.text,
    /Page 2 is full \(10 shown\)\. Call web_search again with page=3 for the next page\.\nUnresponsive engines: google \(timeout\), bing \(429\)$/,
  );
  const last = formatResults({ query: "q", page: 10, results, engineErrors: [] });
  assert.equal(last.possiblyMore, false);
  assert.doesNotMatch(last.text, /Call web_search again/);
});

/**
 * GIVEN a local HTTP fixture server and SEARXNG_URL in the process environment,
 *
 * WHEN the default client searches,
 *
 * THEN it uses global fetch and returns the parsed payload and request URL.
 */
test("createSearxngClient defaults to process env and global fetch", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [{ title: "local", url: "https://example.test" }] }));
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture server has no TCP port");
    const previous = process.env.SEARXNG_URL;
    process.env.SEARXNG_URL = `http://127.0.0.1:${address.port}`;
    try {
      const response = await createSearxngClient().search(request({ query: "local" }));
      assert.equal(response.url.searchParams.get("q"), "local");
      assert.equal(response.payload.results?.[0]?.title, "local");
    } finally {
      if (previous === undefined) delete process.env.SEARXNG_URL;
      else process.env.SEARXNG_URL = previous;
    }
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

/**
 * GIVEN an injected fetch implementation and environment,
 *
 * WHEN the client searches with optional parameters,
 *
 * THEN it sends a JSON request with Accept header and returns the payload.
 */
test("createSearxngClient sends JSON search requests", async () => {
  let seenUrl: URL | undefined;
  let seenInit: RequestInit | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    seenUrl = new URL(String(input));
    seenInit = init;
    return new Response(JSON.stringify({ results: [{ title: "ok" }] }), { status: 200 });
  };
  const client = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test/" },
    fetch: fetchImpl,
    timeoutMs: 1_000,
  });
  const response = await client.search(request({ query: "pi", page: 2, language: "en", timeRange: "day" }));
  assert.equal(seenUrl?.origin, "http://searx.test");
  assert.equal(seenUrl?.pathname, "/search");
  assert.equal(seenUrl?.searchParams.get("q"), "pi");
  assert.equal(seenUrl?.searchParams.get("pageno"), "2");
  assert.equal(seenUrl?.searchParams.get("language"), "en");
  assert.equal(seenUrl?.searchParams.get("time_range"), "day");
  assert.deepEqual(seenInit?.headers, { Accept: "application/json" });
  assert.equal(seenInit?.signal instanceof AbortSignal, true);
  assert.equal(response.payload.results?.[0]?.title, "ok");
});

/**
 * GIVEN a SearXNG instance answering 403,
 *
 * WHEN the client searches,
 *
 * THEN it reports the search.formats hint with the base URL.
 */
test("createSearxngClient reports 403 as a formats hint", async () => {
  const client = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response("forbidden", { status: 403 }),
  });
  await assert.rejects(
    client.search(request()),
    /SearXNG refused the request \(403\): add "json" to search\.formats on http:\/\/searx\.test$/,
  );
});

/**
 * GIVEN SearXNG instances answering 500 with a body and 502 with an empty body,
 *
 * WHEN the client searches,
 *
 * THEN it reports the cleaned body, or the status text when the body is empty.
 */
test("createSearxngClient reports HTTP errors with body or status text", async () => {
  const withBody = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response("  engine \n exploded  ", { status: 500, statusText: "Server Error" }),
  });
  await assert.rejects(withBody.search(request()), /SearXNG HTTP 500 from http:\/\/searx\.test: engine exploded$/);
  const withEmptyBody = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response("", { status: 502, statusText: "Bad Gateway" }),
  });
  await assert.rejects(withEmptyBody.search(request()), /SearXNG HTTP 502 from http:\/\/searx\.test: Bad Gateway$/);
});

/**
 * GIVEN responses with HTML, a JSON string, and JSON null,
 *
 * WHEN the client searches,
 *
 * THEN it reports the non-JSON response hint for each.
 */
test("createSearxngClient reports non-JSON and malformed bodies", async () => {
  const html = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response("<html>not json</html>", { status: 200 }),
  });
  await assert.rejects(html.search(request()), /SearXNG returned a non-JSON response from http:\/\/searx\.test/);
  const stringBody = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response('"hello"', { status: 200 }),
  });
  await assert.rejects(stringBody.search(request()), /SearXNG returned a non-JSON response/);
  const nullBody = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => new Response("null", { status: 200 }),
  });
  await assert.rejects(nullBody.search(request()), /SearXNG returned a non-JSON response/);
});

/**
 * GIVEN fetches that reject with AbortError and TimeoutError,
 *
 * WHEN the client searches,
 *
 * THEN both are reported as timeouts with the base URL.
 */
test("createSearxngClient reports abort and timeout errors as timeouts", async () => {
  const abortError = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => {
      throw new DOMException("aborted", "AbortError");
    },
    timeoutMs: 1_000,
  });
  await assert.rejects(abortError.search(request()), /SearXNG request timed out after 1s: http:\/\/searx\.test$/);
  const timeoutError = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => {
      throw new DOMException("timed out", "TimeoutError");
    },
    timeoutMs: 1_000,
  });
  await assert.rejects(timeoutError.search(request()), /SearXNG request timed out after 1s: http:\/\/searx\.test$/);
});

/**
 * GIVEN a fetch that waits for the request signal to abort,
 *
 * WHEN the client timeout elapses,
 *
 * THEN the request is aborted and reported as a timeout.
 */
test("createSearxngClient aborts a hanging request after the timeout", async () => {
  const fetchImpl: typeof fetch = async (_input, init) => {
    if (!init?.signal) throw new Error("missing request signal");
    await once(init.signal, "abort");
    throw new DOMException("aborted", "AbortError");
  };
  const client = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: fetchImpl,
    timeoutMs: 5,
  });
  await assert.rejects(client.search(request()), /SearXNG request timed out after 0\.005s/);
});

/**
 * GIVEN fetches that reject with an Error and with a plain value,
 *
 * WHEN the client searches,
 *
 * THEN it reports a connection error with the base URL and SEARXNG_URL hint.
 */
test("createSearxngClient reports connection errors", async () => {
  const messageError = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: async () => {
      throw new Error("fetch failed");
    },
  });
  await assert.rejects(
    messageError.search(request()),
    /Could not reach SearXNG at http:\/\/searx\.test: fetch failed\. Set SEARXNG_URL to the instance URL\.$/,
  );
  const nonError: SearxngClient = createSearxngClient({
    env: { SEARXNG_URL: "http://searx.test" },
    fetch: () => Promise.reject("plain failure"),
  });
  await assert.rejects(
    nonError.search(request()),
    /Could not reach SearXNG at http:\/\/searx\.test: plain failure\. Set SEARXNG_URL to the instance URL\.$/,
  );
});

/**
 * GIVEN an already-aborted caller signal,
 *
 * WHEN the client searches,
 *
 * THEN the fetch signal starts aborted and the abort error is rethrown.
 */
test("createSearxngClient rethrows abort errors when the caller signal is aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const fetchImpl: typeof fetch = (_input, init) => {
    assert.equal(init?.signal?.aborted, true);
    return Promise.reject(new DOMException("aborted", "AbortError"));
  };
  const client = createSearxngClient({ env: { SEARXNG_URL: "http://searx.test" }, fetch: fetchImpl });
  await assert.rejects(client.search(request(), controller.signal), /aborted/);
});

/**
 * GIVEN Error and non-Error thrown values,
 *
 * WHEN the error helpers are called,
 *
 * THEN they preserve existing Error instances and wrap other values.
 */
test("error helpers wrap unknown values", () => {
  const existing = new Error("existing");
  assert.equal(asError(existing), existing);
  assert.equal(asError("plain").message, "plain");
  assert.equal(errMessage(new Error("boom")), "boom");
});
