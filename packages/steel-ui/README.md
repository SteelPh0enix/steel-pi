# steel-ui

steel-ui exists to expose as much as reasonably possible about what the engine is doing with pi's
request — while prompt processing and token generation are still running, not just once they
finish — inside a two-line footer. Every number the engine serves (by polling, by stream, or by
scrape) is shown live when it exists; where the engine serves nothing, the cell shows `—`, never
an estimate dressed as a measurement.

The diagnostics of the server behind pi's model, in pi's footer: what the request pi is making right
now is doing on the machine serving it. Two lines:

```text
pp  712 tg   — t/s  │  fp 15.2k  ev 2.7k  pf 41.3%  re 8.6k  out    0  │  #3  ↑25k  ↓260  R13k  │  q 0  fl 1/1  bd 1.00  │  sc 63%  22/35  st 86%  │  tt    —  │  @pc:51536  # 1/1  max  16k
~/src/steel-pi (master)  24,300 9.4%  █████████▒███░░░░░░░░…░░░░░░░  262,144  qwen3-coder-27b • high
```

The bottom line is the one that matters: where you are, what you are on, and between them the
**context bar** — tokens held, the percent they are of the instance's `n_ctx` , and the bar itself
taking every column the two names leave. Read left to right it holds what the context **holds**,
what prefill is **evaluating** into it this second, the prompt it has **yet to evaluate**, what
generation is **producing** this second, and the room left. What is still to come is the quiet track
_in the colour it is about to turn into_, so you can see where the request is going to leave the
context before prefill has evaluated a single token. When a request ends, what it evaluated and
produced joins the held band.

The top line holds the rest, grouped and separated by `│` . Narrow the terminal and groups disappear
from the right in the order below; the identity on the bottom line gives way before the bar does.

| group        | cells                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| compaction   | `compact` the reason, `before` the tokens being rewritten, elapsed — only while pi is compacting                                                                                                                                |
| throughput   | `pp` `tg` t/s — prompt processing and generation, the server's own `timings` once it has measured enough of them (200 prompt tokens, 16 generated); between measurements the last value it reported is held                     |
| this request | `fp` full prompt, `ev` tokens that had to be evaluated, `pf` how far that evaluation has got (`ev` over what has to be evaluated; `—` when the whole prompt came from the cache), `re` taken from the KV cache, `out` generated |
| session      | `#` requests served, `↑` in, `↓` out, `R` read from cache — pi's own totals, never a parallel bookkeeping                                                                                                                       |
| server       | `q` deferred requests, `fl` processing over slots, `bd` busy slots per decode (above 1.00 several requests drag each other)                                                                                                     |
| speculation  | `sc` accepted/drafted this request, `st` over the instance's lifetime                                                                                                                                                           |
| latency      | `tt` time to the first content token, measured client-side: prefill, queueing and model loading in one number                                                                                                                   |
| detail       | `@` host, `#` slot over slots, `max` `n_tokens_max`                                                                                                                                                                             |

There are no approximate values: a speed, a prompt size or a prefill percentage is shown only when
the server has reported it. Between reports the last value stands, and `—` means there is nothing to
hold — never a zero and never a number of ours. The one exception is Crucible's `pp`, estimated
from KV tokens over time-to-first-token until its terminal timings land (see the gotchas).
Compaction is the exception the pipeline forces: its summarizer runs outside the request hooks, so
the line leads with `compact <reason> before <tokens> <elapsed>` while the bar holds at the context
being rewritten, and a finished compaction drops the request that led to it so the bar reads the
rebuilt context.

## Configuration

None. The extension takes the providers from `~/.pi/agent/models.json` itself — the same baseUrls
and apiKeys pi sends — and works out per server what it can be asked (see Engines below). Nothing is
remembered between sessions: starting one, or switching model, drops the counters, so no speed
measured on another machine survives.

It needs no other extension installed. It runs happily alongside
[`local-llm-compat`](../local-llm-compat/README.md), which keeps provider metadata in step with the
same servers, and against pi's built-in `llama.cpp` provider, which that extension skips: detection
is by probing the model's baseUrl, never by provider name.

## Engines

Three engines are recognised, by what the server answers — not by what the provider is called:

| engine    | recognised by                                                                | asked for                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| llama.cpp | `/props` carrying its fields (`role`, `model_alias` or `chat_template_caps`) | `/slots` polls, `/metrics` scrapes, and outgoing requests carry `timings_per_token` + `return_progress`                                                                                                                                              |
| Gufo      | `/v1/models` naming `owned_by: "gufo"` (its `/props` is a stub)              | the same as llama.cpp; it sends `timings` only on the terminal chunk, so `pp`/`tg` land when the request ends                                                                                                                                        |
| Crucible  | `/v1/models` naming `owned_by: "crucible"`                                   | `/metrics` scrapes (queued/active, lifetime speculation, context, KV tokens materialized); no injection, no `/slots`; context and `out` update live from KV pages during the request, `pp`/`tg` land on the stream's final chunk, `pf`/`ev` stay `—` |

Anything else hands pi's footer back and is never polled or scraped: a request to some third-party
API never goes out looking for slots and metrics. A server that does not answer at all is not an
answer either — the footer stays mounted optimistically while the probe retries, with the moving
cells quiet.

## Commands

- `/steel-ui` — what the footer currently thinks, including which engine the server settled as.
- `/steel-ui info` — every indicator of the metrics line and what it means.
- `/steel-ui reset` — zero the request counter and the speed history.

## Setup gotchas

- A llama.cpp instance needs `--slots` (a default, off only with `--no-slots` ), the router
  reachable at `baseUrl` minus `/v1` , and `?model=` accepting what pi sends (a preset name or an
  alias). Without those the moving cells go quiet.
- `--metrics` is optional; only the server cells and the lifetime speculation cell need it, and a
  `501` there turns exactly those off.
- All reads carry the provider's `apiKey` from `models.json` (literal, `$VAR` , or `!command` , as
  pi spells them). A server started with `--api-key` answers 401, and an unauthenticated probe would
  read as an unsupported engine rather than as no answer.
- Gufo is treated as llama.cpp compatible, recognised through `/v1/models` . It serves `/slots` and
  `/metrics` and answers `return_progress` with live `prompt_progress` , but sends `timings` only on
  the terminal chunk.
- Crucible rejects `return_progress` and `timings_per_token` with 400, so steel-ui never
  sends them, and it has no `/slots`; its `timings` arrive on the stream's final chunk.
  `/metrics` is scraped for `q`, `fl`, `st` and `max`; `bd` has no Crucible equivalent and
  stays `—`. Between scrapes the bar's `used` follows KV tokens materialized (64-token pages:
  a jump at prefill end, then a creep per generated token), `out`/`tg` follow that growth, and
  `pp` is estimated from KV tokens over time-to-first-token once generation starts, replaced by
  the server's own `pp` when the final chunk lands; `pf`/`ev` stay `—`.
- Bar granularity is `--batch-size` , so a 2048-batched instance has few real steps per cell.
- `STEEL_UI_DEBUG=1` writes one stderr line per poll, per scrape and per finished request.

How the numbers are produced — the two sources and their arithmetic, the layout, the colours, the
files: [AGENTS.md](AGENTS.md).
