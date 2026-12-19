# webfetch internals

Covers how the CLI is driven. [README.md](README.md) covers user installation
and configuration.

## Module map

| File                   | What it holds                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `src/index.ts`         | `createWebfetchExtension(pi, { browser? })` and the default pi extension export                 |
| `src/agent-browser.ts` | `spawnCommand`, `createAgentBrowser`, timeouts, env and browser detection, `callCli`/`callJson` |
| `src/fetch.ts`         | `fetchPage` dispatch for `http`/`browser`/`auto`, `needsRender`, `readFlags`                    |
| `src/interact.ts`      | `createInteractHandlers` and the nine `web_interact` actions                                    |
| `src/fetch-tool.ts`    | `web_fetch` metadata, execute/result delivery, and renderers                                    |
| `src/interact-tool.ts` | `web_interact` metadata, execute, and renderers                                                 |
| `src/params.ts`        | TypeBox schemas and inferred parameter types                                                    |
| `src/types.ts`         | `FetchDetails`, `FetchRequest`, and CLI JSON data types                                         |
| `src/text.ts`          | constants, cleaning, clipping, URL normalization, result building                               |
| `src/render.ts`        | shared text extraction, cancelled and error render helpers                                      |
| `src/errors.ts`        | `asError` and `errMessage`                                                                      |

`createWebfetchExtension` accepts an injected `AgentBrowser`; tests use it to
control env, runner and profile without spawning the fixture. No module-level
mutable state holds the CLI environment or browser version.

## CLI wrapper

Every call is

```text
agent-browser --session pi-webfetch --profile <profile dir> <args> [--json]
```

as a spawned child with its own stdout/stderr. `callCli` treats a non-zero exit
code as an error from the JSON payload's `error` field, falling back to stderr
and stdout. `callJson` adds `--json`, rejects on `success: false`, and returns
`data`. Both accept a timeout and the caller's abort signal; either kills the
child with `SIGKILL` to stop a hung browser (20s for the HTTP path, 90s for the
browser path, 30s for `close`, 5s for the `--version` probe).

The daemon behind the CLI is not managed here: it starts on the first command
and is left to its idle timeout.

## Child environment

`createAgentBrowser` builds and memoizes the child environment and browser
version once per browser instance, then reuses them for every call. `env`
defaults to `process.env`; `cliBin`, `detectBrowser`, and `profileDir` read that
instance env (with `profileDir` option winning over env).

- `AI_GATEWAY_API_KEY`, `AI_GATEWAY_URL`, `AI_GATEWAY_MODEL` are removed so
  stray gateway configuration cannot redirect requests to a hosted service.
- `AGENT_BROWSER_EXECUTABLE_PATH` ← the first
  `chromium`/`chromium-browser`/`google-chrome`/`google-chrome-stable` on `PATH`,
  through `realpathSync` so a symlinked binary resolves to the target the
  version probe can read.
- `AGENT_BROWSER_USER_AGENT` ← a UA carrying the browser's own major version
  (from `--version`, memoized) and a platform string, because the default
  headless UA reports `HeadlessChrome/…` and gets a challenge page for its
  trouble.
- `AGENT_BROWSER_IDLE_TIMEOUT_MS` ← `120000` when unset, so an idle browser shuts
  down after two minutes instead of waiting for the daemon's default timeout.

## Getting a page

`read <url>` with the format flags: `html` → `--raw`, `outline` → `--outline`,
nothing for `text`, plus `--filter <text>` when a filter was given. Omitting the
URL reads the active tab; the rendered path uses `open <url>`, optionally
`wait --text <wait_for>`, then `read` with no URL.

| Mode      | Path                                                                                          |
| --------- | --------------------------------------------------------------------------------------------- |
| `http`    | `read <url>` only                                                                             |
| `browser` | `open` → `read`                                                                               |
| `auto`    | `http`, then `browser` when the body looks like a challenge, or when the plain request failed |

`needsRender` triggers on an empty body or a match against `BOT_WALL`, a list of
known bot-wall phrases ("just a moment", "verify you are human", a
12-hex-character Cloudflare error code). Unknown wording is not caught. The check
applies to `text` only; `--raw` and `--outline` return the wall directly. When
both paths fail, the error reports both reasons.

`read` handles markdown negotiation before the extension receives output: it
tries `Accept: text/markdown`, then the same URL with `.md`, then a
nearest-ancestor `llms.txt`, and falls back to extracting readable text from the
HTML. `format=text` can therefore return markdown or `llms.txt` content instead
of the page's prose; use `format=html` for the raw HTML.

## Output shaping

`readResult` owns normalization: repeated newlines collapse before clipping.
`clip` cuts at `max_chars` (default 20 000, capped at 200 000) and appends the
truncation details and how to read the rest, since a silent cut looks like the
complete page to a model. `save_to` normalizes once through `cleanNewlines`,
writes the body (`mkdir -p` first), and returns an 800-char preview; if the write
fails, `readResultFromBody` returns the body with the reason instead of
discarding it.

## web_interact

| Action                                | CLI                                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `goto`                                | `open <url>` then `read` (with no URL: the active tab)                                                                          |
| `snapshot`                            | `snapshot -i`, plus `-u` for hrefs; the raw stdout, not a JSON payload                                                          |
| `click` / `fill` / `press` / `scroll` | `click <target>`, `fill <target> <value>`, `press <value>`, `scroll <direction> <pixels>`; each returns a short acknowledgement |
| `screenshot`                          | `screenshot [--full] [target] <tmp.png>`, read back as base64, file removed in a `finally`                                      |
| `close`                               | `close` (30s budget)                                                                                                            |
| `text`                                | falls through to `read` with no URL                                                                                             |

Refs from `snapshot -i` apply to the page that produced them; the prompt
guidelines tell the model to re-snapshot after navigation rather than reuse a
`@ref`.

## Things that bite

- The browser path, version and UA are computed and cached per browser instance;
  swapping browsers or updating Chromium needs a new extension/pi process.
- `PI_WEBFETCH_BIN` falls back to a fixed list of install locations; set it
  explicitly when a package manager installs the CLI elsewhere.
- Both tools pass the same `--session` and `--profile`, so cookies and the open
  page carry from one to the other; `close` releases the browser but leaves the
  profile on disk.
- A timeout or cancel kills the CLI child, not the daemon; the browser it was
  driving stays up until the idle timeout, or until the next command reuses it.
- Both tools are `executionMode: "sequential"`.

## Testing

- `test/unit/webfetch.test.ts` - standalone characterization tests through the
  fake CLI (`test/fixtures/fake-agent-browser.mjs`), covering both tools, CLI
  errors, env, cancellation, truncation/save behavior, and renderers. Runs in
  `dev test` (`test-unit`).
- `test/unit/modules.test.ts` - pure helpers, `spawnCommand`, and injected
  browser/runner tests. Runs in `dev test` (`test-unit`).
- `test/pi/webfetch.test.ts` - real `DefaultResourceLoader` +
  `SettingsManager.inMemory()` loading without a model or network. Runs in
  `dev test` (`test-pi`).
- `test/live/webfetch.test.ts` - manual pi + model flow against a local HTTP
  fixture server, using `web_fetch` and `web_interact`. Runs with `dev test-live`
  and is excluded from `dev test`, `dev ci`, CI, and the commit hook. Requires
  `PI_LIVE_MODEL` plus real agent-browser, Chromium, and model access.
