import type { ConfiguredModel, EngineModel, ProviderChatModelConfig, ThinkingPolicy } from "./types.ts";

/** A configured model paired with the served entry selected for it. */
export interface SelectedEngineModel {
  /** Model declared in `models.json` or synthesized for discovery. */
  configured: ConfiguredModel;
  /** Served metadata matched to this model. */
  served: EngineModel;
}

/** Chat model configuration plus optional llama.cpp shared KV metadata. */
export type AppliedModelConfig = ProviderChatModelConfig & {
  /** Shared KV cache metadata reported by a llama.cpp router. */
  llamaShared?: {
    /** Total context tokens shared across slots. */
    pool: number;
    /** Number of parallel slots sharing the pool. */
    slots: number;
  };
};

/** Selects served metadata for declared models, or discoverable entries when none are declared. */
export function selectEngineModels(
  configured: ConfiguredModel[],
  served: EngineModel[],
): SelectedEngineModel[] | undefined {
  if (configured.length > 0) {
    const selected: SelectedEngineModel[] = [];
    for (const model of configured) {
      const match = served.find((entry) => entry.matchKeys.includes(model.id));
      if (!match) return undefined;
      selected.push({ configured: model, served: match });
    }
    return selected;
  }
  const discovered = served
    .filter((entry) => entry.discoverable)
    .map((entry) => ({
      configured: { id: entry.id, name: entry.id },
      served: entry,
    }));
  return discovered.length > 0 ? discovered : undefined;
}

function mergedCompat(
  policy: ThinkingPolicy | undefined,
  providerCompat: Record<string, unknown> | undefined,
  configuredCompat: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const compat: Record<string, unknown> = {
    ...(providerCompat ?? {}),
    ...(configuredCompat ?? {}),
  };
  if (policy) {
    if (policy.thinkingFormat !== undefined) compat.thinkingFormat = policy.thinkingFormat;
    else delete compat.thinkingFormat;
    if (policy.chatTemplateKwargs !== undefined) compat.chatTemplateKwargs = policy.chatTemplateKwargs;
    else delete compat.chatTemplateKwargs;
    compat.supportsReasoningEffort = policy.supportsReasoningEffort ?? false;
  }
  compat.supportsStore = false;
  compat.supportsDeveloperRole = false;
  compat.supportsStrictMode = false;
  compat.supportsUsageInStreaming = true;
  compat.maxTokensField = "max_tokens";
  return compat;
}

/** Applies live engine metadata over configured model fields and merges compatibility flags. */
export function applyEngineModel(
  configured: ConfiguredModel,
  providerCompat: Record<string, unknown> | undefined,
  served: EngineModel,
): AppliedModelConfig {
  const policy = served.policy;
  const contextWindow = served.contextWindow ?? configured.contextWindow ?? served.requestedContext ?? 128000;
  const input = served.input ?? configured.input ?? ["text"];
  const reasoning = (policy ? policy.reasoning : configured.reasoning) === true;
  const thinkingLevelMap = policy?.thinkingLevelMap ?? configured.thinkingLevelMap;
  const maxTokens = configured.maxTokens !== undefined ? Math.min(configured.maxTokens, contextWindow) : contextWindow;
  const cost = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ...(configured.cost ?? {}),
  };
  const compat = mergedCompat(policy, providerCompat, configured.compat);
  const config = {
    ...configured,
    id: configured.id,
    name: configured.name ?? configured.id,
    contextWindow,
    maxTokens,
    input,
    reasoning,
    cost,
    compat,
  } as unknown as AppliedModelConfig;
  if (thinkingLevelMap !== undefined) config.thinkingLevelMap = thinkingLevelMap;
  else delete config.thinkingLevelMap;
  if (served.pool) config.llamaShared = { pool: served.pool.pool, slots: served.pool.slots };
  else delete config.llamaShared;
  return config;
}

/** Formats one resolved model for a debug summary line. */
export function describeModel(config: ProviderChatModelConfig): string {
  return `${config.id}: ctx=${config.contextWindow} max=${config.maxTokens} in=${config.input.join("+")} reasoning=${config.reasoning}`;
}
