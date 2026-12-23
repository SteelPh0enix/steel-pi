import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** Supported model input modalities. */
export type ModelInput = "text" | "image";

/** Chat model configuration accepted by pi's extension provider API. */
export type ProviderChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

/** Model entry configured in `models.json`. */
export interface ConfiguredModel {
  /** Model id used by the provider. */
  id: string;
  /** Optional display name; defaults to the id. */
  name?: string;
  /** Model type; omitted is chat. */
  type?: string;
  /** API override for this model. */
  api?: string;
  /** Base URL override for this model. */
  baseUrl?: string;
  /** Supported input modalities. */
  input?: ModelInput[];
  /** Provider input limits and cache-safe image preprocessing metadata. */
  inputLimits?: ProviderChatModelConfig["inputLimits"];
  /** Per-million-token cost rates and optional input pricing tiers. */
  cost?: Partial<ProviderChatModelConfig["cost"]> & Record<string, unknown>;
  /** Custom headers for this model. */
  headers?: Record<string, string>;
  /** Ordering rank among similar model matches. */
  rank?: number;
  /** Short note shown next to the model in lists. */
  label?: string;
  /** Whether the model supports extended thinking. */
  reasoning?: boolean;
  /** Mapping of pi thinking levels to provider-specific values. */
  thinkingLevelMap?: ProviderChatModelConfig["thinkingLevelMap"];
  /** Prompt cache lifetime metadata. */
  promptCache?: ProviderChatModelConfig["promptCache"];
  /** Maximum context window in tokens. */
  contextWindow?: number;
  /** Maximum output tokens. */
  maxTokens?: number;
  /** Sampling parameter overrides. */
  samplingParams?: ProviderChatModelConfig["samplingParams"];
  /** Sampling parameter overrides by thinking level. */
  samplingParamsByThinkingLevel?: ProviderChatModelConfig["samplingParamsByThinkingLevel"];
  /** OpenAI compatibility overrides. */
  compat?: Record<string, unknown>;
  /** Additional configured fields preserved during metadata overrides. */
  [key: string]: unknown;
}

/** Provider entry configured in `models.json`. */
export interface ConfiguredProvider {
  /** Optional provider display name. */
  name?: string;
  /** Provider base URL. */
  baseUrl?: string;
  /** API key literal, environment reference, or `!command`. */
  apiKey?: string;
  /** Provider API type. */
  api?: string;
  /** Custom request headers. */
  headers?: Record<string, string>;
  /** Whether pi adds an Authorization header from the resolved API key. */
  authHeader?: boolean;
  /** OpenAI compatibility overrides supplied at provider level. */
  compat?: Record<string, unknown>;
  /** Declared models; empty or absent enables auto-discovery. */
  models?: ConfiguredModel[];
  /** Additional provider fields ignored by this extension. */
  [key: string]: unknown;
}

/** Reasoning behavior derived from a server or template. */
export interface ThinkingPolicy {
  /** Whether the model supports reasoning. */
  reasoning: boolean;
  /** Pi compat thinking format override. */
  thinkingFormat?: string;
  /** Chat template kwargs sent with requests. */
  chatTemplateKwargs?: Record<string, unknown>;
  /** Whether pi's reasoning effort control is supported. */
  supportsReasoningEffort?: boolean;
  /** Mapping of pi thinking levels to provider values. */
  thinkingLevelMap?: Record<string, string | null>;
  /** Short human-readable description of the detected policy. */
  label: string;
}

/** Shared KV cache pool advertised by an engine. */
export interface EnginePool {
  /** Total context tokens shared across slots. */
  pool: number;
  /** Number of parallel slots sharing the pool. */
  slots: number;
}

/** Normalized model metadata returned by a specific engine adapter. */
export interface EngineModel {
  /** Model id reported by the server. */
  id: string;
  /** Configured model ids or aliases that can select this entry. */
  matchKeys: string[];
  /** Live or reported context window in tokens. */
  contextWindow?: number;
  /** Context window requested when the model was loaded or configured. */
  requestedContext?: number;
  /** Supported input modalities. */
  input?: ModelInput[];
  /** Detected reasoning policy. */
  policy?: ThinkingPolicy;
  /** Shared KV cache pool metadata. */
  pool?: EnginePool;
  /** Whether the entry should be auto-registered when no models are declared. */
  discoverable: boolean;
}

/** Probe context passed to one engine adapter resolution. */
export interface EngineContext {
  /** Normalized server root without trailing slash, query, or fragment. */
  root: string;
  /** Memoized JSON GET scoped to this probe. */
  getJson<T>(url: string, signal?: AbortSignal): Promise<T | undefined>;
  /** Debug logger scoped to this extension. */
  debug: (message: string) => void;
}

/** Engine-specific adapter that recognizes one server family and normalizes its models. */
export interface EngineAdapter {
  /** Short adapter identifier used in diagnostics. */
  id: string;
  /** Probes the server and returns normalized models, or undefined when not recognized. */
  resolve(ctx: EngineContext, signal?: AbortSignal): Promise<EngineModel[] | undefined>;
}

/** llama.cpp chat template capability flags from `/props`. */
export interface TemplateCaps {
  /** Whether `reasoning_effort` changes the template output. */
  supports_reasoning_effort?: boolean;
  /** Whether `preserve_thinking` changes the template output. */
  supports_preserve_reasoning?: boolean;
  /** Effort level literals the template recognizes. */
  reasoning_effort_levels?: string[];
}

/** Facts inferred from a llama.cpp chat template. */
export interface TemplateThinking {
  /** Variable that toggles thinking on or off. */
  switchName?: string;
  /** Variable carrying the reasoning effort level. */
  effortName?: string;
  /** Effort literals recognized by the template or caps. */
  efforts: string[];
  /** Whether preserve-thinking is supported by caps or template tags. */
  preserveThinking: boolean;
  /** Whether the template emits a thinking block. */
  emitsThinking: boolean;
  /** Capability flag for reasoning effort, when reported. */
  effortCap?: boolean;
}
