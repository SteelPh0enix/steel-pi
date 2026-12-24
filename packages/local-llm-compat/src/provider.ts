import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { applyEngineModel, describeModel, selectEngineModels } from "./apply.ts";
import { expandApiKey } from "./config.ts";
import { createEngineContext, createJsonClient, serverRoot } from "./http.ts";
import type { ConfiguredProvider, EngineAdapter, EngineContext, EngineModel } from "./types.ts";

/** Minimal pi API surface needed to register a provider. */
export interface ProviderRegistrar {
  /** Registers or replaces a provider configuration. */
  registerProvider(name: string, config: ProviderConfig): void;
}

/** Dependencies for registering one configured local provider. */
export interface ProviderRegistrationDeps {
  /** Fetch implementation used for probes. */
  fetch: typeof fetch;
  /** Environment used for API key expansion. */
  env: NodeJS.ProcessEnv;
  /** Command runner used for `!command` API keys. */
  runCommand: (command: string) => string;
  /** Debug logger. */
  debug: (message: string) => void;
  /** Per-probe timeout in milliseconds. */
  timeoutMs: number;
  /** Engine adapters in precedence order. */
  adapters: readonly EngineAdapter[];
}

async function resolveServedModels(
  adapters: readonly EngineAdapter[],
  ctx: EngineContext,
  signal?: AbortSignal,
): Promise<EngineModel[] | undefined> {
  for (const adapter of adapters) {
    const served = await adapter.resolve(ctx, signal);
    if (served !== undefined) return served;
  }
  return undefined;
}

function createProbeContext(
  root: string,
  headers: Record<string, string> | undefined,
  deps: ProviderRegistrationDeps,
): EngineContext {
  const client = createJsonClient({
    fetch: deps.fetch,
    headers,
    timeoutMs: deps.timeoutMs,
    debug: deps.debug,
  });
  return createEngineContext(root, client, deps.debug);
}

/** Probes one configured provider and registers it when the server metadata is usable. */
export async function registerConfiguredProvider(
  pi: ProviderRegistrar,
  name: string,
  provider: ConfiguredProvider,
  deps: ProviderRegistrationDeps,
): Promise<void> {
  const { debug } = deps;
  if (name === "llama.cpp") {
    debug(`${name}: skipped built-in provider`);
    return;
  }
  const providerApi = provider.api ?? "openai-completions";
  if (providerApi !== "openai-completions") {
    debug(`${name}: skipped unsupported api ${providerApi}`);
    return;
  }
  const declared = provider.models ?? [];
  const unsupportedModel = declared.find(
    (model) => (model.type ?? "chat") !== "chat" || (model.api ?? providerApi) !== "openai-completions",
  );
  if (unsupportedModel) {
    debug(`${name}: skipped unsupported model ${unsupportedModel.id}`);
    return;
  }
  const baseUrl = provider.baseUrl ?? declared[0]?.baseUrl ?? "";
  const root = serverRoot(baseUrl);
  if (root === undefined) {
    debug(`${name}: skipped invalid baseUrl ${baseUrl}`);
    return;
  }
  const apiKey = expandApiKey(provider, deps.env, deps.runCommand);
  const headers = apiKey === undefined ? undefined : { authorization: `Bearer ${apiKey}` };
  const ctx = createProbeContext(root, headers, deps);
  const served = await resolveServedModels(deps.adapters, ctx);
  if (!served) {
    debug(`${name}: skipped: no engine adapter matched`);
    return;
  }
  const selected = selectEngineModels(declared, served);
  if (!selected) {
    debug(`${name}: skipped: no matching served models`);
    return;
  }
  let models = selected.map(({ configured, served: engineModel }) =>
    applyEngineModel(configured, provider.compat, engineModel),
  );
  const refreshModels: NonNullable<ProviderConfig["refreshModels"]> = async (context) => {
    if (!context.allowNetwork || context.signal.aborted) return models;
    const refreshBaseUrl = context.baseUrl ?? baseUrl;
    const refreshRoot = serverRoot(refreshBaseUrl);
    if (refreshRoot === undefined) return models;
    const refreshCtx = createProbeContext(refreshRoot, headers, deps);
    const refreshedServed = await resolveServedModels(deps.adapters, refreshCtx, context.signal);
    if (!refreshedServed) return models;
    const refreshedSelected = selectEngineModels(declared, refreshedServed);
    if (!refreshedSelected) return models;
    models = refreshedSelected.map(({ configured, served: engineModel }) =>
      applyEngineModel(configured, provider.compat, engineModel),
    );
    return models;
  };
  const config: ProviderConfig = {
    api: "openai-completions",
    models,
    refreshModels,
    ...(declared.length === 0 ? { baseUrl: provider.baseUrl } : {}),
  };
  pi.registerProvider(name, config);
  debug(`${name} <- ${root}: ${models.map(describeModel).join("; ")}`);
}
