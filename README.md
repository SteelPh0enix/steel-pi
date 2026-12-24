# steel-pi

Pi.dev plugins by SteelPh0enix.

## Plugins

| Plugin | Package | Description |
| --- | --- | --- |
| [webfetch](packages/webfetch/README.md) | `@steelph0enix/pi-webfetch` | Local `web_fetch` and `web_interact` tools backed by agent-browser and Chromium |
| [searxng](packages/searxng/README.md) | `@steelph0enix/pi-searxng` | Self-hosted SearXNG `web_search` tool |
| [local-llm-compat](packages/local-llm-compat/README.md) | `@steelph0enix/pi-local-llm-compat` | Live model metadata for llama.cpp, Crucible and Gufo servers |
| [steel-ui](packages/steel-ui/README.md) | `@steelph0enix/pi-steel-ui` | Footer diagnostics for llama.cpp, Gufo and Crucible servers |

## Installation

Install the plugins from this repository through pi:

```bash
pi install git:github.com/SteelPh0enix/steel-pi
```

Or install or load a plugin from a checkout directly:

```bash
pi install ./packages/webfetch
pi -e ./packages/webfetch
```

Each plugin's README lists its prerequisites, configuration, and tool arguments.
