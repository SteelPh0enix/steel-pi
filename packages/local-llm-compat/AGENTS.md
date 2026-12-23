# local-llm-compat internals

For whoever changes an adapter, adds an engine, or edits registration behavior.
[README.md](README.md) is the user view.

## Module map

| File                     | Responsibility                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `src/types.ts`           | The engine seam (`EngineAdapter`, `EngineModel`, `EngineContext`) and shared metadata types |
| `src/engines.ts`         | Public helper re-exports and `ENGINE_ADAPTERS` registry order                               |
| `src/engine-helpers.ts`  | Shared adapter helpers and `CHAT_TEMPLATE_THINKING_POLICY`                                  |
| `src/debug.ts`           | Opt-in stderr debug logger                                                                  |
| `src/http.ts`            | Server-root normalization, JSON GET client, and per-probe request cache                     |
| `src/config.ts`          | `models.json` loading and `apiKey` expansion (`$ENV`, `${ENV}`, `!command`)                 |
| `src/thinking.ts`        | Template-driven thinking switch/effort/preserve inference and `ThinkingPolicy`              |
| `src/engine-crucible.ts` | Crucible `/v1/models` adapter                                                               |
| `src/engine-gufo.ts`     | Gufo `/v1/models` adapter                                                                   |
| `src/engine-llama.ts`    | llama.cpp `/props` + `/v1/models` adapter                                                   |
| `src/apply.ts`           | Model selection and live-metadata override precedence                                       |
| `src/provider.ts`        | Per-provider guards, registration, and `refreshModels`                                      |
| `src/index.ts`           | Public options, default wiring, and default extension export                                |

Every file is flat under `src/`; TypeDoc treats each as an entry point.

## Adding an engine

Implement `EngineAdapter` in `src/engine-<name>.ts`:

1. Probe through `ctx.getJson(url, signal)` and return `EngineModel[]` when the
   server is recognized, or `undefined` when it is not yours.
2. Normalize metadata into `EngineModel`: `id`, `matchKeys`, optional
   `contextWindow`, `requestedContext`, `input`, `policy`, `pool`, and
   `discoverable`.
3. Put anything engine-specific about request shapes inside the adapter. The
   adapter never calls pi and never reads `models.json`.
4. Add the adapter to `ENGINE_ADAPTERS` in precedence order. Detection runs
   sequentially and the first non-`undefined` result wins, even an empty list.

Only touch `src/types.ts` or `src/apply.ts` when the engine needs a new kind of
metadata that `EngineModel` / `ThinkingPolicy` cannot express.

## Adapter contracts

`EngineContext` exposes the normalized server root, a memoized `getJson<T>`
cache (so adapters share `/v1/models`), and `debug`. All requests are read-only.

| Adapter   | Recognizes                                                                                  | Fields consumed                                                                                                                                                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crucible  | `/v1/models` response containing an object with `owned_by === "crucible"` and string `id`   | `id`, `max_model_len` fallback `context_length`, `capabilities.vision`, `capabilities.active_modifiers`                                                                                                                                                                                             |
| Gufo      | `owned_by === "gufo"` entries with no `capability` field; no text entries means not claimed | first text entry is discoverable, `context_length`, `architecture.input_modalities`                                                                                                                                                                                                                 |
| llama.cpp | `/props` object with `role === "router"` or string `model_alias` or `chat_template_caps`    | `/v1/models` `id`, `aliases`, `context_length`, `meta.n_ctx`, `architecture.input_modalities`, `status.value`, `status.failed`, `status.args`, `source`; `/props` `total_slots`, `models_autoload`, `modalities.vision`, `default_generation_settings.n_ctx`, `chat_template`, `chat_template_caps` |

llama per-model `/props` is requested only for loaded or sleeping entries and
always sends `autoload=false`. `status.args` drives `--ctx-size`/`-ctx`/`-c`,
`-np`/`--parallel`, `--kv-unified`/`--no-kv-unified`, `--embeddings`, and
`--pooling`. Split-slot sharing divides context by parallel slots when
`--kv-unified` and more than one slot are in effect; the shared KV total is
reported as `{ pool, slots }`.

### Thinking policy

`templateThinking` parses the Jinja template (comments and string contents
stripped) for a thinking switch variable, a `reasoning_effort` variable, accepted
effort literals, preserve-thinking tags, and emitted thinking tags. Caps from
llama `/props` supply `reasoning_effort_levels`, `supports_preserve_reasoning`,
and `supports_reasoning_effort` when present.

`thinkingPolicy` turns that into either:

- `reasoning_effort` behavior when there is no template-driven switch, or
- `chat-template` behavior with `enable_thinking`, optional `reasoning_effort`,
  and optional `preserve_thinking` kwargs when a switch variable is found.

Crucible and Gufo expose no per-model policy bit; every text model gets
`CHAT_TEMPLATE_THINKING_POLICY` (`enable_thinking`, `reasoning_effort` with
`omitWhenOff`, `preserve_thinking`, `supportsReasoningEffort: false`).

## Selection and override precedence

`selectEngineModels` maps each declared configured `id` to the first served
`EngineModel` whose `matchKeys` contains it. If any declared model is missing,
the whole provider is left untouched because pi replaces a provider's entire
model list on registration. With no declared models, discoverable served
entries become configured stubs in server order.

`applyEngineModel` starts from the configured model so user fields survive, then
applies in order:

1. `contextWindow`: live -> configured -> served `requestedContext` -> `128000`
2. `input`: live -> configured -> `["text"]`
3. `reasoning`: policy value, otherwise configured `reasoning === true`
4. `maxTokens`: configured value clamped to `contextWindow`, otherwise
   `contextWindow`
5. `cost`: zero defaults overlaid with configured cost
6. `compat`: provider compat overlaid with configured compat; live policy sets or
   deletes `thinkingFormat` / `chatTemplateKwargs`, sets
   `supportsReasoningEffort`, and always applies `supportsStore: false`,
   `supportsDeveloperRole: false`, `supportsStrictMode: false`,
   `supportsUsageInStreaming: true`, `maxTokensField: "max_tokens"`
7. `thinkingLevelMap`: live policy map, otherwise configured map; omitted when
   both are absent
8. `llamaShared`: set from the live shared KV pool, otherwise removed

`modelOverrides` remains pi's top layer after extension-provided models.

## Provider registration

For each `models.json` provider entry, the extension skips:

- name `llama.cpp` (built-in collision);
- effective `api` other than `openai-completions`;
- any declared model with type other than `chat` or a non-completions API;
- an invalid or unsupported base URL;
- no matching adapter or no selected served models.

Registration uses `pi.registerProvider(name, config)` with `api:
"openai-completions"`, `models`, and `refreshModels`. It deliberately does not
copy `apiKey`, `name`, `headers`, or `authHeader`: `models.json` supplies auth
and connection fields, so edits there keep working. `baseUrl` is included only
when the provider declared no models, because pi's extension model validation
needs a base URL for auto-discovery.

`refreshModels` returns current models without I/O when offline
(`allowNetwork: false`) or the signal is already aborted. Otherwise it re-probes
from `context.baseUrl` (falling back to the provider base URL), replaces current
models on success, and keeps the previous list on any miss or failure. Nothing
is persisted.

## Testing

- `test/unit/config.test.ts` - logger, server root, HTTP/JSON client, cache, and
  `models.json`/`apiKey` expansion.
- `test/unit/thinking.test.ts` - template parsing and policy decision table.
- `test/unit/engines.test.ts` - Crucible, Gufo, and llama adapters against fake
  JSON responses.
- `test/unit/extension.test.ts` - selection, overrides, provider guards, adapter
  chain, registration, and refresh behavior with a fake pi API.
- `test/pi/local-llm-compat.test.ts` - real `DefaultResourceLoader` with a temp
  `agentDir` and local fixture server, asserting registration and refresh.

All tiers run in `dev test`; the package has no model or tool surface and no
live tier. Source coverage is 100% lines/branches/functions in `dev coverage`.
Each test carries a GIVEN/WHEN/THEN doc comment with one WHEN clause.
