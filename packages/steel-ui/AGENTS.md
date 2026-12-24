# steel-ui internals

For whoever changes the extension. [README.md](README.md) explains what the footer shows; this is
how those numbers are produced. Tests live in `test/unit/` (layout invariants, derivation, the
server client, and the whole extension against a fake pi with a manual clock) and `test/pi/` (real
loader smoke tests, including loading alongside `local-llm-compat` ); `dev coverage` must keep every
`src/` file above 95% lines, functions and branches, which the unit tier alone reaches through the
injected seams.

## Purpose

Steel-ui exists to expose as much as reasonably possible about the state of the operation and the
engine during prompt processing and token generation — updating live, while the request is still
running — inside a two-line footer. Width decides what drops; the recency or kind of a cell's data
never does.

The evidence rule: a cell shows only what an engine actually served (a poll answer, a stream chunk,
a scrape) or arithmetic over served values with a stated basis. `—` means nothing has been served
for that cell yet. The one exception is Crucible's `pp`, defined under Engines and the probe below:
an estimate from served KV tokens over client-measured time-to-first-token, replaced by the
server's own `pp` when its terminal timings land. Everything else is served, or blank.

Llama.cpp and Gufo are live throughout: timings injection and progress chunks on the stream,
`/slots` polls underneath. Crucible has neither injection nor slots nor progress events, so it is
live through its `/metrics` scrape instead — KV materialization drives the bar and the generated
count between the prefill jump and the terminal timings that finish the picture.

## Layout

One line can sit above the two of ours: pi's own status text when another extension sets one.

**What is dropped is decided by width alone, never by the state of the request**: groups disappear
from the right as the terminal narrows, compaction → throughput → this request → session → server →
speculation → latency → detail. Cells keep their columns, so nothing dances when a number changes.

Identity gives way before the bar does — the thinking level, then the ends of both names, then the
percent, then the model, and last the path, the one field whose length says nothing. From ~16
columns up the line is always exactly the terminal's width, and `test/unit/layout.test.ts` holds it
to that across scenarios and widths.

A band claims every cell it touches, so one block stands for `n_ctx / cells` tokens and the bar
moves in whole cells. Where bands share a cell the topmost one is the foreground and the one it
lands on the background, drawn as `▒` so both show through — a block can be held _and_ generating at
once, but never pending, which is a forecast rather than something the context holds. Over capacity
held gives way and the moving bands keep the right edge.

## Sources

Two sources, because neither is enough alone: the response stream, which the extension asks a
settled llama.cpp or Gufo server to fill with `timings_per_token` and `return_progress` , and
`GET /slots?model=X` , polled once a second while the request runs for what only it knows — `n_ctx`
, whether the slot is busy, and the counters that move the bar.

`pf` and the pending band are the server's own arithmetic, not a guess: `prompt_progress` names
`total` , `cache` and `processed` , and the progress is `(processed - cache) / (total - cache)` ,
exactly as llama.cpp's README defines it. An old server without progress chunks leaves both blank
until it reports the prompt size in a stream `usage` or in the `timings` of the _finished_ task
(`prompt_n + cache_n` — while a task runs they are repeated after every token and count only what
has been evaluated _so far_, so taking them for the whole prompt is what made `pf` hit 100% halfway
through prefill). `/slots` cannot help: its `n_prompt_tokens` is the size of the slot's whole KV —
cached prefix, what it has batched and what it has generated — not the size of this prompt.

The held band is the server's reused prefix of this prompt (`re`), so held + evaluating + pending is
the whole prompt; what prefill and generation are adding are the moving bands. Until the server has
reported a prefix, pi's own context figure stands in — except on the first request of a session,
where pi can only estimate the whole prompt and would otherwise count it as held as well as
processed, so the band stays empty.

`/slots` is polled slowly on purpose: it posts a task to the server queue and answers with the whole
prompt and answer detokenized, which at a 57k context costs about 2 ms and 1.8 MB per answer, so a
fast poll is load on the machine the footer is watching. The bands do not miss it: they move on the
stream's own chunks.

`/metrics` is scraped at the start of a request and then every two seconds while it runs, always
with `autoload=false` : on a router a plain read would load the instance. Its two throughput gauges
are deliberately not read, since every scrape resets the buckets behind them; a scrape that times
out keeps the last one that answered.

Compaction is not a request of ours: pi summarizes with a direct model call (`compact()` hands
`agent.streamFunction` to the summarizer), so it goes through neither `before_provider_request` nor
the stream hooks and there are no timings to show. `session_before_compact` puts the line into a
`compact` phase that holds the bar at `preparation.tokensBefore` and counts up a second at a time;
`session_compact` drops the request that led to it, so the bar reads pi's rebuilt context instead of
adding the summary to the context that was replaced; `session_compact_failed` only clears the phase.
This is the one cell that shows elapsed time rather than a rate, because the pipeline never sees the
work.

Speeds are only the server's own: `pp` appears once 200 prompt tokens have been evaluated, `tg` once
16 have been generated, and in the gap before either — and between requests — the last value it
reported stands. Nothing is fitted, smoothed or borrowed from another server or model, so a new
request opens on the previous one's `pp` /`tg` rather than on an estimate. It keeps that request's
token counters too until it knows its own prompt, when it drops them.

## Engines and the probe

One `/props` per server root, off the request path; it decides polling, timings injection and
whether to take the footer at all. An answer — either way — is settled for good (`src/server.ts`
keeps it). A request that gets no usable reply says nothing about what the server is (a stalled DNS
lookup, a router still loading, a proxy's empty 200), so nothing is kept from it and the question is
asked again after 2s, 5s, 15s, 30s and 60s; while it is outstanding the root is _unknown_, which is
treated as supported for mounting the footer but holds polling, scraping and injection back until an
engine settles.

- An ok `/props` with `role: "router"` , a string `model_alias` , or any `chat_template_caps`
  settles **llama.cpp**. An ok answer without them settles unsupported — `/v1/models` is not
  consulted.
- A non-ok `/props` falls back to `GET /v1/models` : an entry with `owned_by: "gufo"` settles
  **Gufo** (its `/props` is a stub demanding a `?model=` ); an entry with `owned_by: "crucible"` and
  a string `id` settles **Crucible**; anything else settles unsupported. A model list that itself
  fails to answer is a no-answer, hence a retry.

What a settled engine is then asked for is one table, `ENGINE_CAPS` in `src/types.ts`: llama.cpp
and Gufo get `/slots`, `/metrics` and timings injection. Crucible gets `/metrics` only, scraped
plain (no `model`/`autoload` params): it reports the one loaded instance's `crucible_*` gauges —
queued and active requests, sessions, per-slot context and lifetime draft totals — mapped onto
the same `Metrics` shape (no busy-per-decode series exists, so `bd` stays `—`). It rejects
`timings_per_token` and `return_progress` with 400, hence no injection, and `/slots` is 404,
hence no slot polling; its stream carries llama-shaped `timings` on the final chunk only, so
`pp`/`tg` land at request end, like Gufo's. Everything pi itself records (session totals,
latency, compaction, the bar from pi's context usage) works for every engine.

During a Crucible request the bar's `used` is the current KV tokens — (active+shared) segment
pages × `crucible_kv_page_tokens`: it jumps at prefill end and creeps per generated token (64-token
page quantization, server-wide across sessions). `out` is KV growth since the first-token
baseline, `tg` that growth over elapsed time since the first token (shown from 64 tokens and 1s),
and `pp` is estimated once the first token lands — baseline KV tokens ÷ time-to-first-token —
until the terminal chunk's real `pp` replaces it. During prefill itself `pp` stays `—`: KV
allocates in bulk at prefill end, so no gradual signal exists. The lifetime `crucible_*_total`
counters never move mid-request (completed jobs only) and are not used for live cells. The baseline
is taken from the first scrape completed after the first token — a scrape from before prefill ends
would read the prompt itself as generated output, and one reading zero KV is passed over — so if
that scrape lands mid-generation `out` undercounts by the tokens generated before it (≤2s worth);
no correction is attempted.

Auth follows pi: `models.json` providers map `serverRoot(baseUrl)` (also per-model baseUrls) to the
expanded `apiKey` (literal, `$VAR` /`${VAR}`, or `!command` through the injected runner), read once
lazily. A 401 without a key would look like an unsupported engine rather than no answer, which is
why this read exists.

## Colours

Theme tokens throughout: `accent` for what is held (`warning` past 70%, `error` past 90%, pi's own
compaction thresholds, and the frontier behind it follows), `success` for what prefill is evaluating
**and** for the prompt still to come — the same green, one density quieter, so `░` becoming `█` is
the progress of prefill — `text` for what is generating (the live edge is the brightest block on the
line), `borderMuted` for the room left and the separators, `dim` for labels and session totals, and
the bright `accent` for the phase running right now on the metrics line. A cell where two real bands
meet asks the theme for both colours, so it is the one place the footer sets a background. The
tone-to-theme-colour map lives beside `Tone` in `src/types.ts` (`toneThemeColor`), the single copy.

## Scope and what never happens

Only the interactive pi is watched: pi loads extensions into every session it makes, including the
in-memory ones another extension runs a subagent in, and those must not drive these cells nor be
remembered as the context the footer reads (its ctx is invalidated as soon as the session is
replaced, and reading it throws — `ctxSafe` is the one way the footer asks). Each
`createSteelUiExtension` call builds its own state and server client closures; nothing is
module-global, which is also what makes the unit tests possible.

Nothing is written to the session: pi records token counts only, never `timings` , so these numbers
exist while the request runs and, dimmed, after it. The committed tokens join the held band at the
end for a reason: otherwise the bar would shrink by exactly those tokens until the next request
re-measured the context — the held band is the reused prefix plus what this request evaluated and
produced.

This package never imports `local-llm-compat` and shares no state or events with it: compat owns
provider registration, steel-ui owns the footer, and both read `models.json` read-only. Detection is
by baseUrl probe, so pi's built-in `llama.cpp` provider — which compat skips — works here too, and a
model compat corrected to a live `contextWindow` shows up as the bar's total through `ctx.model` .

## Files

| file        | what it holds                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------- |
| `index.ts`  | wiring to pi's events, and `/steel-ui`                                                                  |
| `footer.ts` | the component pi renders, and taking pi's footer when the model's server may be a supported engine      |
| `layout.ts` | both lines as coloured segments of measured width; imports `format.ts`/`types.ts` at runtime only       |
| `format.ts` | token/duration/percent formatting, column measuring and cutting                                         |
| `derive.ts` | the pure arithmetic: a request's numbers, held speeds, phase, bands                                     |
| `server.ts` | the server client factory: engine probe, models.json keys, `/slots` polls, `/metrics` scrapes           |
| `state.ts`  | the request-state factory: the polled request, the last speeds reported, the compaction phase, the view |
| `types.ts`  | shared types, `ENGINE_CAPS`, and the tone-to-theme-colour map                                           |
| `debug.ts`  | `STEEL_UI_DEBUG=1`: one stderr line per poll, per scrape and per finished request                       |
| `legend.ts` | what each indicator of the metrics line means, which `/steel-ui info` prints                            |

pi is handed the **directory**, not `index.ts` , because these import each other.
