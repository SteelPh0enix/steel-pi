# AI agent instructions

`steel-pi` is an npm-workspaces monorepo of Pi.dev plugins. Nix provides the
development shell and gate tools; GitHub Actions runs the checks. This file is
the source of truth for development; the root README stays user-facing.
Extended reference lives in [docs/TOOLING.md](docs/TOOLING.md) (per-tool
configuration and adding checks) and [docs/TESTING.md](docs/TESTING.md)
(scenario examples and formatting) - read whichever the task touches.

This project needs [Nix](https://nixos.org/) with flakes enabled;
[direnv](https://direnv.net/) is optional, but it enters the shell for you.

## Development environment

Run every command inside the dev shell (`nix develop`, or `direnv allow` once to
enter it automatically). Install dependencies once after entering the shell:

```bash
nix develop
npm ci
```

`dev` actions:

- `dev fmt` - nixfmt, shfmt, taplo, yamlfmt, markdownlint-cli2 --fix, typos -w,
  Biome format/assist writes
- `dev fmt-check` - the same tools in check-only mode
- `dev lint` - flake evaluation, statix, deadnix, shellcheck, taplo lint,
  actionlint, Biome lint, TypeScript typecheck
- `dev test` - unit tests and pi-without-model integration tests
- `dev test-live` - manual pi+model tests; never part of CI or the hook
- `dev coverage` - unit tests with coverage plus pi tests, artifacts under
  `generated/coverage`
- `dev docs` - coverage plus TypeDoc API docs under `generated/docs`
- `dev audit` - gitleaks over the full commit history, plus osv-scanner
- `dev ci` - fmt-check, lint, docs and audit; CI adds the flake evaluation on top

Each check carries a label, every label runs even after one fails, and the run
ends with `dev <action>: failed <labels>`. `--list` prints an action's labels;
`--only LABEL,LABEL` runs a selection and rejects unknown ones.

The bash dispatcher is `scripts/dev`: the dev shell puts that directory on
PATH, so `./scripts/dev fmt-check` works outside Nix as well, given the gate
tools by other means. `scripts/dev.ps1` mirrors the actions for PowerShell 7
on Windows: it skips a check whose tools are missing with a warning and fails
when none of the action's checks can run.

A check is one `run LABEL ...` line in `scripts/dev` and a matching `Run-Check`
in `scripts/dev.ps1`; adding a check means adding both and the matching CI step

- the steps and the per-tool configuration files are in
[docs/TOOLING.md](docs/TOOLING.md). The shell also ships difftastic, ripgrep,
fd and nvd; none of them is part of a gate.

The shell registers `.git-blame-ignore-revs` with git, so `git blame` skips the
SHAs it lists and a line keeps pointing at its last substantive change across
formatting sweeps. Append the SHA of any such sweep to that file in the commit
that makes it.

Tokens and machine-local paths belong in `.envrc.private`: the `.envrc` picks
it up when it exists, and git keeps it out of the repository.

## Comments

Comments in source code are code smells. When code seems to need one - to name
an invariant, a constraint, or a special case - change the code so it explains
itself: precise names, smaller functions, named constants, types, or a test
that asserts the invariant. Never keep comments that restate code, narrate
steps, or describe past state; delete them. If a comment still seems
unavoidable, ask before adding it rather than writing one.

Documentation comments on public APIs and the required GIVEN/WHEN/THEN test
scenarios remain allowed. Configuration and environment files are different:
short comments explaining what a variable, setting, or group is for are
welcome when they let someone understand the file without scouting the whole
codebase. Tool directives are configuration, not commentary; prefer code or
tool configuration that avoids them.

## Workspace layout

- `packages/<name>/` - one plugin per workspace package; source in `src/`,
  user docs in `README.md`, internals in `AGENTS.md`, tests in `test/`
- root `package.json` - private workspace root and shared dev dependencies;
  runtime host packages stay peer dependencies of each plugin
- root `biome.json` and `tsconfig.json` - shared formatting, lint and typecheck
  configuration for every package

Adding a plugin means creating `packages/<name>/package.json` with a unique
`@steelph0enix/pi-<name>` name, `"pi": { "extensions": ["./src/index.ts"] }`,
host packages as peerDependencies, and its own tests and docs. Root scripts stay
out of package manifests; `scripts/dev` is the entry point.

## Testing

Every unit and integration test splits into three parts with a scenario in its
doc-comment (a plain comment above the test where the language has none),
following the GIVEN/WHEN/THEN schema:

```text
/// GIVEN the initial state of tested code,
///
/// WHEN the code under test is being executed,
///
/// THEN the code behaves in an expected way.
```

`GIVEN` describes the requirements and assumptions, `WHEN` the tested behavior,
`THEN` the expected changes. `WHEN` holds exactly one clause - no `AND`-joined
claims: it is the one check the test performs, and a second thing to check means
a second test with its own `WHEN`. `AND` may join clauses in `GIVEN` and `THEN`
only, two the usual limit, three at most, and only for what the one `WHEN` needs
to be exercised properly - it is there so a scenario covers the facts and the
hard-to-hit branches around its own check, instead of spawning a test per
assert.

Test tiers:

- `packages/*/test/unit/*.test.ts` - standalone tests run by `dev test`
- `packages/*/test/pi/*.test.ts` - real pi loader/SDK integration without a
  model, run by `dev test`
- `packages/*/test/live/*.test.ts` - manual pi+model tests, run by
  `dev test-live` only; never included in `dev test`, `dev ci`, CI or the hook

[docs/TESTING.md](docs/TESTING.md) has the worked examples and the multi-line
formatting rules; read it before writing the tests.

### Testing with the locally installed pi

The dev shell does not provide `pi`; the root devDependency serves the
automated tiers only. Install pi as described in the
[pi quickstart](https://pi.dev/docs/latest/quickstart), check it with
`pi --version`, and update it with `pi update` or the package manager that
installed it.

To test the latest checkout with the `pi` on your `PATH`, load the package
explicitly and skip everything configured in settings:

```bash
pi --no-extensions --extension ./packages/webfetch
```

`--no-extensions` disables discovered extensions and configured packages, such
as a git-installed copy of this repository, while the explicit `--extension`
path still loads the checkout. Local packages load from their resolved path,
so edits take effect on the next run without reinstalling. For a one-shot
check:

```bash
pi --print --no-session --offline --no-extensions \
  --extension ./packages/webfetch --tools web_fetch,web_interact \
  "Use web_fetch to read https://example.com and reply with the page title."
```

`dev test-live` is the automated manual tier: it needs `PI_LIVE_MODEL` (see
`.envrc.private.example`), agent-browser, Chromium, and model access. On POSIX
it runs `node_modules/.bin/pi` from the repo's devDependencies after `npm ci`;
on Windows it runs `pi` from `PATH`. Both load the same checkout package.

## Commit gate

`.githooks/pre-commit` runs `dev fmt-check`, `dev lint` and gitleaks on the
staged changes; the hooks are check-only.

You should lint and format the code before committing anyway. If the linter
finds any auto-fixable issues, apply them. Otherwise, if the issue is trivial to
fix - do that, if it's non-trivial - ask the user how to proceed, suggest
something or get user's input.

## Commits

Commit messages follow the history: a short imperative subject, then a body
giving the reasons for the change - the diff shows what, the message is where
*why* lives.

Every commit an agent authors carries an attribution trailer:

```text
Co-authored by <model name> via Oh-My-Pi
```

`<model name>` is the model actually running the session. Do not infer it from
`git log`: the history's trailers say nothing about the current one. When it is
not known, ask the user - never guess, never fall back to a generic "AI
assistant", never omit the trailer.

## CI

`.github/workflows/ci.yml` mirrors the local checks on push, pull request and
`workflow_dispatch`: flake evaluation plus `npm ci`, `dev fmt-check`, `dev lint`,
`dev docs` and `dev audit`. `dev docs` runs the unit and pi tests with coverage
and appends the Markdown coverage table to the GitHub step summary. Keep both in
sync when adding checks; `dev ci` mirrors this job locally, minus the flake
evaluation step. Actions are pinned to version tags.

`.github/workflows/compat.yml` is the upstream-pi compatibility lane. It runs
daily on a schedule, on `workflow_dispatch`, and on `repository_dispatch` of
type `pi-release` (for an external release webhook). It installs the latest
published `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
`typebox` and `@types/node` with `--no-save --package-lock=false`, then runs
`dev lint` and `dev test`. It never modifies `package-lock.json`; a failure
surfaces an incompatible upstream release without bumping the repo.

The flake evaluation step runs on every declared system even on a foreign
runner; building would only cover the runner's own architecture.

## Dependencies

The committed `flake.lock` and `package-lock.json` pin every tool and dependency
for reproducible installs; no automatic updates, and no Renovate or Dependabot
config should be added. A bot that bumps a lock also delivers whatever the newly
pinned revision contains, and CI builds that without complaint; reading the
diff is the step between an upstream compromise and your own release. Bumps are
made by a person who reads the diff.

Plugin runtime dependencies stay out of manifests: host packages
(`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`) are
peerDependencies. Root devDependencies use `>=` ranges so a local `npm install`
can resolve newer compatible versions; `package-lock.json` keeps CI
reproducible and `compat.yml` tests latest upstream releases separately.
Narrow a range only when an incompatible release requires it. Root `overrides`
raise transitive `minimatch` and `semver` to patched releases; remove them when
the pi package ships fixed versions.

Review lockfile and action bumps with `dev fmt-check`, `dev lint`, `dev test`,
`dev audit` and a `workflow_dispatch` run before committing.

## Project

`steel-pi` hosts Pi.dev plugins: `webfetch` (`packages/webfetch/`), providing
local browser-backed `web_fetch` and `web_interact` tools, `searxng`
(`packages/searxng/`), providing self-hosted `web_search`,
`local-llm-compat` (`packages/local-llm-compat/`), keeping local llama.cpp,
Crucible and Gufo provider metadata in step with the server, and `steel-ui`
(`packages/steel-ui/`), showing what the server serving pi's model is doing
in pi's footer. Each package's `README.md` has the user view and `AGENTS.md`
the internals.
