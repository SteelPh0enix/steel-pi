# local-llm-compat

Keeps pi's model metadata in step with the local server you already configure in
`~/.pi/agent/models.json`.

For providers using the `openai-completions` API, the extension probes the
server at load time and re-registers each provider with the live context window,
output cap, vision support, reasoning policy, and shared KV cache metadata.
Stale values in `models.json` no longer need hand-maintaining when you swap a
quant or change `--ctx-size`.

## Supported engines

| Engine    | Detection                                       | Live metadata                                                                                               |
| --------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Crucible  | `owned_by: "crucible"` entries in `/v1/models`  | `context_length` / `max_model_len`, `capabilities.vision`, `capabilities.active_modifiers`                  |
| Gufo      | `owned_by: "gufo"` text entries in `/v1/models` | `context_length`, `architecture.input_modalities`; the first text entry is primary, later ones are aliases  |
| llama.cpp | llama `/props` shape                            | `/props` and per-model `/props?autoload=false`, `chat_template`, `chat_template_caps`, `/v1/models` entries |

## Configuration

Add your server as a normal provider. Declared models keep their ids and names;
the extension replaces their live metadata.

```json
{
  "providers": {
    "llama-local": {
      "baseUrl": "http://127.0.0.1:8080/v1",
      "api": "openai-completions",
      "apiKey": "none",
      "models": [
        {
          "id": "qwen3-32b",
          "name": "Qwen 3 32B"
        }
      ]
    }
  }
}
```

For a router whose model list should follow the server, leave `models` empty or
omit it:

```json
{
  "providers": {
    "gufo-local": {
      "baseUrl": "http://127.0.0.1:8081/v1",
      "api": "openai-completions",
      "apiKey": "$GUFO_LOCAL_API_KEY",
      "models": []
    }
  }
}
```

Only discoverable models are auto-registered. With declared models, one missing
model from the server leaves that provider untouched rather than dropping it.

`apiKey` follows pi's usual forms: a literal, `$ENV_VAR` / `${ENV_VAR}`, or a
leading `!command`. A non-empty resolved key is sent as a bearer header while
probing; an empty or unresolved key sends no header.

## Precedence and filtering

- Live server metadata overrides values declared in `models.json`.
- Per-model `modelOverrides` in `models.json` still apply after the extension,
  so those remain the final word.
- Providers named `llama.cpp` are skipped: pi's built-in llama.cpp provider
  already reads `/props`.
- Only providers using `openai-completions` and declaring only chat models on
  that API are touched. Mixed image/classifier or other-API providers are left
  alone.
- Probes time out after 2 seconds. An unreachable server or unknown shape leaves
  the provider as configured.

Set `LOCAL_LLM_COMPAT_DEBUG=1` to log probe URL, skipped-provider reasons, and
resolved model metadata to stderr.

## Gotchas

- Unloaded llama.cpp presets on a router have no template until they are loaded;
  context and KV pool metadata still come from the router entry.
- A non-text Gufo server (embeddings, reranking, media) is not claimed by the
  Gufo adapter.
- Catalogs are refreshed live; they are not persisted by the extension.
- The extension never loads a llama.cpp model while probing (`autoload=false`).

How each field is read and how to add an engine: [AGENTS.md](AGENTS.md).
