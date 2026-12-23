import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { defaultReadText, defaultRunCommand, readProviders } from "./config.ts";
import { createDebug } from "./debug.ts";
import { ENGINE_ADAPTERS } from "./engines.ts";
import { PROBE_TIMEOUT_MS } from "./http.ts";
import { type ProviderRegistrationDeps, registerConfiguredProvider } from "./provider.ts";
import type { EngineAdapter } from "./types.ts";

/** Options for creating the local LLM compatibility extension. */
export interface LocalLlmCompatOptions {
  /** Directory holding `models.json`; defaults to pi's `getAgentDir()`. */
  agentDir?: string;
  /** Environment for API key expansion; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Fetch implementation used for probes; defaults to global `fetch`. */
  fetch?: typeof fetch;
  /** File reader used for `models.json`; defaults to Node's `readFile`. */
  readTextFile?: (path: string) => Promise<string>;
  /** Command runner used for `!command` API keys; defaults to `execSync`. */
  runCommand?: (command: string) => string;
  /** Debug logger; defaults to stderr when `LOCAL_LLM_COMPAT_DEBUG=1`. */
  debug?: (message: string) => void;
  /** Per-probe timeout in milliseconds. */
  timeoutMs?: number;
  /** Engine adapters in precedence order; defaults to `ENGINE_ADAPTERS`. */
  adapters?: readonly EngineAdapter[];
}

/** Creates the local LLM compatibility extension and registers matching providers on pi. */
export async function createLocalLlmCompatExtension(
  pi: ExtensionAPI,
  options: LocalLlmCompatOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const debug = options.debug ?? createDebug(env, (text) => process.stderr.write(text));
  const providers = await readProviders(
    options.agentDir ?? getAgentDir(),
    options.readTextFile ?? defaultReadText,
    debug,
  );
  const deps: ProviderRegistrationDeps = {
    fetch: options.fetch ?? fetch,
    env,
    runCommand: options.runCommand ?? defaultRunCommand,
    debug,
    timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    adapters: options.adapters ?? ENGINE_ADAPTERS,
  };
  await Promise.all([...providers].map(([name, provider]) => registerConfiguredProvider(pi, name, provider, deps)));
}

/** Default pi extension entry point. */
export default function localLlmCompat(pi: ExtensionAPI): Promise<void> {
  return createLocalLlmCompatExtension(pi);
}
