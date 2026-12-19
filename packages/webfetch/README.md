# webfetch

Gives pi `web_fetch` and `web_interact` for reading and driving pages through a
local Chromium. Requests go directly from the browser to the site, and AI
Gateway variables are stripped from each child process.

Both tools talk to [agent-browser](https://github.com/vercel-labs/agent-browser),
which owns the browser.

## Install

Install from the repository through pi:

```bash
pi install git:github.com/SteelPh0enix/steel-pi
```

From a checkout of the `steel-pi` repository, install or load the package
directly:

```bash
pi install ./packages/webfetch
pi -e ./packages/webfetch
```

## What it adds

| Tool           | Args                                                                                                                            | Behavior                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `web_fetch`    | `url`, `format?` (`text`/`html`/`outline`), `mode?` (`auto`/`http`/`browser`), `filter?`, `wait_for?`, `max_chars?`, `save_to?` | Reads a page as text. `auto` asks the HTTP path first and re-reads through Chromium when the answer is a bot challenge or an empty shell. |
| `web_interact` | `action` (`goto`, `snapshot`, `click`, `fill`, `press`, `scroll`, `text`, `screenshot`, `close`), plus `url`/`target`/`value`/… | Drives the rendered page. `snapshot -i` produces `@e12`-style refs, which is what `target` takes.                                         |

`filter=` keeps the sections matching the given text, `outline=` maps a long page
cheaply, and `save_to=` writes the body to a file and returns a preview, so a page
bigger than the 20 000-char default can be read in chunks instead of truncated.
Truncation is reported in the result.

## Installing agent-browser

Two things are needed: the CLI, and a Chromium-family browser for it to automate.

```bash
npm install -g agent-browser   # or: brew install agent-browser / cargo install agent-browser
agent-browser install          # downloads Chrome from Chrome for Testing
agent-browser install --with-deps   # Linux: also pull the system libraries a browser needs
```

An existing Chrome, Chromium, Brave, or Playwright/Puppeteer download is detected
automatically, so `agent-browser install` can be skipped when a browser is already
available. Check the result with `agent-browser doctor`, and test the full path
from the shell:

```bash
agent-browser --session smoke open https://example.com
agent-browser --session smoke read --json | head -c 300
agent-browser --session smoke close
```

If your package manager provides `agent-browser` and a Chromium-family browser,
point `PI_WEBFETCH_BIN` at the CLI and skip `agent-browser install`. The install
command fetches a browser when none is available; `--with-deps` additionally
installs system libraries through the host package manager.

## Configuration

All variables are optional and read from pi's environment.

| Variable              | Meaning                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PI_WEBFETCH_BIN`     | the agent-browser executable. Otherwise the extension checks common install locations and `PATH`                                                                   |
| `PI_WEBFETCH_BROWSER` | which browser to launch. Otherwise `AGENT_BROWSER_EXECUTABLE_PATH`, or the first `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable` on `PATH` |
| `PI_WEBFETCH_PROFILE` | profile directory, default `~/.pi/agent/data/webfetch-profile`                                                                                                     |

`AGENT_BROWSER_USER_AGENT` and `AGENT_BROWSER_IDLE_TIMEOUT_MS` are honoured; if
unset, the extension sets them (see [AGENTS.md](AGENTS.md)).

## Setup gotchas

- A missing CLI produces `agent-browser not found. Install: npm install -g
  agent-browser (or set PI_WEBFETCH_BIN)` when the browser works but the CLI is
  not on pi's `PATH`.
- If the browser binary is not on `PATH` under a recognized name,
  agent-browser either picks an engine itself or fails; set
  `PI_WEBFETCH_BROWSER` in that case.
- The profile directory persists between calls, so logins made through
  `web_interact` remain available. Delete it to start clean, or set
  `PI_WEBFETCH_PROFILE` to use a separate profile.
- Both tools share the `pi-webfetch` browser session, so a page left open is the
  page `web_interact` acts on; `close` releases it. They are marked sequential
  so concurrent fetches do not contend for the same tab.
- The rendered path has a 90s budget, versus 20s for plain HTTP, and runs when
  needed: `mode=http` uses the HTTP path without launching a browser.
- `screenshot` writes a PNG to the temp dir, returns it as an image, and deletes
  the file.
- The user agent is rewritten from `HeadlessChrome/…` to the browser's real
  version because bot walls reject the default headless user agent.

How the two paths and the CLI are used: [AGENTS.md](AGENTS.md).
