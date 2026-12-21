# searxng internals

For whoever changes the request or the output. [README.md](README.md) stops at
what a user has to set up; this is how a query becomes the text the model
reads.

## Module map

| File                 | What it holds                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/index.ts`       | `createSearxngExtension(pi, { client? })` and the default pi extension export                                |
| `src/params.ts`      | TypeBox schemas, `MAX_PAGE`, and inferred parameter types                                                    |
| `src/types.ts`       | SearXNG payload types, `SearchRequest`, `SearchPage`, `SearchDetails`, and `FormattedResults`                |
| `src/search.ts`      | base URL validation, request normalization, URL building, signal linking, the HTTP client, and error mapping |
| `src/text.ts`        | whitespace cleanup, duplicate filtering, and result formatting                                               |
| `src/search-tool.ts` | `web_search` metadata, execute, and renderers                                                                |
| `src/errors.ts`      | `asError` and `errMessage`                                                                                   |

`createSearxngExtension` accepts an injected `SearxngClient`; tests use it to
control requests without touching the network. `createSearxngClient` accepts
`env`, `fetch`, and `timeoutMs` overrides, defaulting to `process.env`, global
`fetch`, and 20 seconds.

## The request

One `GET` to `<base>/search` with `q`, `format=json`, `pageno`, `categories`
(`general` when the caller passed none), plus `language` and `time_range` only
when they were given. `Accept: application/json`.

The signal handed to `fetch` is the caller's own abort signal linked with a
20s timer, so a cancelled tool call and a timeout both end the request; an
already-aborted caller signal starts aborted. The timer and the listener are
removed in a `finally`.

`base` is `SEARXNG_URL` trimmed of trailing slashes, validated to be a
well-formed `http://` or `https://` URL - a base with a typo would otherwise
surface as a confusing `fetch failed`.

## The answer

`results` is passed through `collectResults`: entries with neither URL nor
title are dropped, the rest are keyed by `host + pathname (no trailing slash) +
search`, lowercased - a result with no usable URL is keyed by its title
instead - and the first 10 kept. Deduplicating matters because the same page
arrives from several engines with different tracking parameters, and 10 slots
is all there is.

Each result prints as: title (or URL when there is no title, or "Untitled
result"), the URL, the snippet at 400 chars, and a meta line joining `via
<engines>` and `published <date>` - the engine list comes from `engines`,
falling back to `engine`, and the date is the first 10 characters of
`publishedDate`. Whitespace is collapsed everywhere and anything over its
limit gets an ellipsis.

Two notes go after the list: the page-full hint (only when 10 results came out
and the page is below 10, naming `page+1`), and `unresponsive_engines`
verbatim. `formatResults` returns that text together with `possiblyMore`, the
same test that produced the hint; `details` carries it, along with the query,
page, returned count, and request URL.

## Errors

| Seen as                                    | Reported as                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| 403                                        | told to add `"json"` to `search.formats`, with the base URL named                                    |
| other non-OK status                        | `SearXNG HTTP <status> from <base>` with the cleaned body, or the status text when the body is empty |
| body that is not JSON or not a JSON object | the `search.formats` hint, with the base URL named                                                   |
| `AbortError` / `TimeoutError`              | the timeout budget and the base URL                                                                  |
| anything else, incl. connection refused    | `Could not reach SearXNG at <base>` + the original message + "Set SEARXNG_URL"                       |
| aborted by the caller                      | `Search cancelled.` with `cancelled: true`, not an error                                             |

`details` (`query`, `page`, `returned`, `possiblyMore`, `url`) is what
`renderResult` prints: the count and the page, with `+` when `possiblyMore` is
set; cancelled and error results render their own short text.

## Testing

- `test/unit/modules.test.ts` - helpers, request and URL building, signal
  linking, result formatting and deduplication, and the HTTP client's success
  and error branches. Runs in `dev test` (`test-unit`).
- `test/unit/searxng.test.ts` - the registered tool through a fake pi API and
  injected client: metadata, schema, execute results, cancellation, and
  renderers. Runs in `dev test` (`test-unit`).
- `test/pi/searxng.test.ts` - real `DefaultResourceLoader` +
  `SettingsManager.inMemory()` loading and execution against a local fixture
  SearXNG server, without a model. Runs in `dev test` (`test-pi`).
- `test/live/searxng.test.ts` - manual pi + model flow against a local fixture
  SearXNG server. Runs with `dev test-live` and is excluded from `dev test`,
  `dev ci`, CI, and the commit hook. Requires `PI_LIVE_MODEL` and model access.
