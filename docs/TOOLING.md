# Tool configuration

Extended reference for [AGENTS.md](../AGENTS.md): where each gate tool reads
its configuration, and how to add a check.

A check is one `run LABEL command ...` line in the `dev` dispatcher in
`scripts/dev`. The dispatcher prints `-- LABEL` before each command, keeps going
when a check fails, and ends with the labels that failed; the actions (`fmt`,
`fmt-check`, `lint`, `audit`, `test`, `test-live`, `coverage`, `docs`, `ci`) are
named groups of those lines. `--list` prints a group's labels without running
them, and `--only` selects a subset.

`scripts/dev.ps1` provides the same actions for PowerShell 7 on Windows. For
each label it resolves the tools needed, skips a label whose tools are missing
with a warning, and fails the run when no check in the action can execute.

Where a tool reads a config file, the table says which. A path marked "not
present" is where the tool would pick one up: writing the file is how the tool
gets tuned, and the row should then say what was tuned.

| Tool | Where it is configured |
| --- | --- |
| nixfmt | no config file - the style nixpkgs' own nixfmt defines |
| shfmt | arguments only: `-i 4` over `*.sh`, `scripts/*`, `.githooks/*` and `.envrc`; `fmt` writes (`-w`), `fmt-check` prints the diff (`-d`) |
| taplo | `.taplo.toml`, not present; formats and lints tracked `*.toml` |
| yamlfmt | `.yamlfmt` - `retain_line_breaks`, so blank-line grouping survives |
| markdownlint-cli2 | `.markdownlint-cli2.jsonc` - MD013 exemptions and `gitignore: true`: without it the `**/*.md` glob walks `.direnv` and `--fix` dies on read-only store files |
| typos | `.typos.toml`, not present; see Spell checking below |
| Biome | `biome.json` - `packages/**`, `scripts/*.mjs`, `package.json`, `typedoc.config.mjs`, `tsconfig.json`, `biome.json`; 2-space/120-column formatting, double quotes, recommended lint rules, organized imports. `fmt` runs `biome check --write .`; `fmt-check` runs `biome ci --linter-enabled=false .`; `lint` runs `biome lint .` |
| TypeScript | `tsconfig.json` - strict, no-emit check of `packages/*/src/**/*.ts` and `packages/*/test/**/*.ts`; `lint` runs `tsc --noEmit` |
| TypeDoc | `typedoc.config.mjs` - documents `packages/*/src/*.ts` into `generated/docs`, requires exported symbols and members to have doc comments; `dev docs` runs `node_modules/.bin/typedoc` |
| lcov | no config file; `genhtml` renders `generated/coverage/lcov.info` with branch coverage and dark mode into `generated/coverage/html` during `dev coverage` and `dev docs` |
| shellcheck | arguments only; one run per file with `-x`, from that file's own directory, so `source=` directives resolve (a `.shellcheckrc` in the file's directory or any parent above it still applies). `.envrc` carries a bash shebang so shellcheck recognizes it |
| statix | `.statix.toml`, not present; `disabled = [ "rule" ]` |
| deadnix | no config file; `--fail` turns dead code into an error. Reads `files_nix`, so `.gitignore` decides what it sees, as with nixfmt |
| actionlint | no config file; workflow lint runs over `.github/workflows/*.yml` and `.github/workflows/*.yaml` (runners are `ubuntu-latest`) |
| gitleaks | `.gitleaks.toml` / `.gitleaksignore`, not present; custom rules and false positives |
| osv-scanner | `.osv-scanner.toml`, not present; per-vulnerability ignores. `--allow-no-lockfiles` keeps a project with no dependency sources green; `package-lock.json` is a source it understands, `flake.lock` is not (no Nix extractor upstream) |

`.editorconfig` mirrors the formatter settings for editors. Nothing checks it;
the tools above stay the authority.

`files_sh` covers `*.sh`, `scripts/*.sh`, `scripts/dev`, `.githooks/*` and
`.envrc`; JS helpers under `scripts/` are formatted and linted by Biome instead.

Node test tiers are selected by path: `packages/*/test/unit/*.test.ts` and
`packages/*/test/pi/*.test.ts` run under `dev test` (`test-unit`, `test-pi`);
`packages/*/test/live/*.test.ts` runs only under `dev test-live`, never in
`dev test`, `dev ci`, CI or the commit hook. `dev coverage` runs the unit tier
with Node's built-in coverage report scoped to `packages/*/src/**` and the pi
tier alongside it, writes lcov and HTML under `generated/coverage`, and emits a
Markdown table in `generated/coverage/summary.md`. `dev docs` runs that coverage
pass and TypeDoc into `generated/docs`.

## Adding a check

1. Add a `run LABEL command ...` line to the right action in `scripts/dev` and
   a matching `Run-Check` with its required tools in `scripts/dev.ps1`. Both
   select files through `git ls-files`, so a new file type gets a helper or
   pattern of its own.
2. Add the matching step to `.github/workflows/ci.yml`: every check CI runs
   must also be in `dev ci`, so a check living on only one side is a bug. The
   flake evaluation step is the one exception - it stays in CI.
3. Where the tool reads a config file, add it at the path the tool looks for and
   update the table above.

## Spell checking

`typos` runs on its defaults with no config file. Write `.typos.toml` when
something needs saying:

```toml
[files]
extend-exclude = ["vendor"]   # paths typos must not walk

[default.extend-words]
foobar = "foobar"             # a word it should stop flagging

[default.extend-identifiers]
Foobar = "Foobar"             # ... or an identifier
```

`typos --dump-config -` prints the effective settings. Machine lockfiles
(`*.lock`, `package-lock.json`, `pnpm-lock.yaml`, `go.sum`) are already skipped
by its built-in file types.
