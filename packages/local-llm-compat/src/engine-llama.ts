import { inputFromModalities, inputFromVision, positiveInteger, positiveNumber } from "./engine-helpers.ts";
import { templateThinking, thinkingPolicy } from "./thinking.ts";
import type { EngineAdapter, EngineModel, TemplateCaps } from "./types.ts";

interface LlamaEntry {
  id?: unknown;
  aliases?: unknown;
  context_length?: unknown;
  source?: unknown;
  meta?: {
    n_ctx?: unknown;
  } | null;
  architecture?: {
    input_modalities?: unknown;
  } | null;
  status?: {
    value?: unknown;
    failed?: unknown;
    args?: unknown;
  } | null;
}

interface LlamaProps {
  role?: unknown;
  models_autoload?: unknown;
  model_alias?: unknown;
  chat_template?: unknown;
  chat_template_caps?: TemplateCaps;
  modalities?: {
    vision?: unknown;
  } | null;
  default_generation_settings?: {
    n_ctx?: unknown;
  } | null;
  total_slots?: unknown;
}

interface LlamaModelsBody {
  data?: unknown;
}

function flagValue(args: string[], ...flags: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    for (const flag of flags) {
      if (arg === flag) {
        const next = args[index + 1];
        if (next !== undefined && !next.startsWith("-")) return next;
      }
      const prefix = `${flag}=`;
      if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    }
  }
  return undefined;
}

function requestedContext(args: string[]): number | undefined {
  const value = flagValue(args, "--ctx-size", "-ctx", "-c");
  return positiveInteger(Number(value));
}

function parallelOf(args: string[]): number {
  const value = flagValue(args, "-np", "--parallel");
  return positiveInteger(Number(value)) ?? 1;
}

function routable(entry: LlamaEntry, autoload: boolean): boolean {
  const status = entry.status;
  return (
    status?.value === "loaded" ||
    status?.value === "sleeping" ||
    (autoload && status?.value === "unloaded" && !status.failed && entry.source === "preset")
  );
}

/** Adapter for llama.cpp `/props` and `/v1/models` responses. */
export const llamaAdapter: EngineAdapter = {
  id: "llama.cpp",
  async resolve(ctx, signal): Promise<EngineModel[] | undefined> {
    const propsBody = await ctx.getJson<unknown>(`${ctx.root}/props`, signal);
    if (typeof propsBody !== "object" || propsBody === null) return undefined;
    const props = propsBody as LlamaProps;
    if (props.role !== "router" && typeof props.model_alias !== "string" && props.chat_template_caps === undefined) {
      return undefined;
    }
    const body = await ctx.getJson<LlamaModelsBody>(`${ctx.root}/v1/models`, signal);
    const rawData = body?.data;
    const entries = Array.isArray(rawData)
      ? rawData.filter((entry): entry is LlamaEntry & { id: string } => {
          if (typeof entry !== "object" || entry === null) return false;
          return "id" in entry && typeof entry.id === "string";
        })
      : [];
    const router = props.role === "router";
    const autoload = props.models_autoload === true;
    const models: EngineModel[] = [];
    for (const entry of entries) {
      const status = entry.status;
      const rawArgs = status?.args;
      const args = Array.isArray(rawArgs) ? (rawArgs as string[]) : [];
      let effective: LlamaProps | undefined;
      if (!router) {
        effective = props;
      } else if (status?.value === "loaded" || status?.value === "sleeping") {
        const query = new URLSearchParams({ model: entry.id, autoload: "false" }).toString();
        effective = await ctx.getJson<LlamaProps>(`${ctx.root}/props?${query}`, signal);
      }
      const parallel = positiveInteger(effective?.total_slots) ?? parallelOf(args);
      const liveRaw =
        positiveNumber(effective?.default_generation_settings?.n_ctx) ??
        positiveNumber(entry.context_length) ??
        positiveNumber(entry.meta?.n_ctx);
      const requestedRaw = requestedContext(args);
      const kvUnified = args.includes("--kv-unified") && !args.includes("--no-kv-unified");
      const shared = kvUnified && parallel > 1;
      const contextWindow = shared && liveRaw !== undefined ? Math.floor(liveRaw / parallel) : liveRaw;
      const requested = shared && requestedRaw !== undefined ? Math.floor(requestedRaw / parallel) : requestedRaw;
      const poolTotal = shared ? (liveRaw ?? requestedRaw) : undefined;
      const pool = poolTotal !== undefined ? { pool: poolTotal, slots: parallel } : undefined;
      const vision = effective?.modalities?.vision;
      const input =
        typeof vision === "boolean"
          ? inputFromVision(vision)
          : inputFromModalities(entry.architecture?.input_modalities);
      const policy = thinkingPolicy(templateThinking(effective));
      const rawAliases = entry.aliases;
      const aliases = Array.isArray(rawAliases)
        ? rawAliases.filter((alias): alias is string => typeof alias === "string")
        : [];
      const matchKeys = [...new Set([entry.id, ...aliases, entry.id.toLowerCase()])];
      const embedding = args.includes("--embeddings") || args.includes("--pooling");
      const discoverable = router ? routable(entry, autoload) && !embedding : !embedding;
      models.push({
        id: entry.id,
        matchKeys,
        contextWindow,
        requestedContext: requested,
        input,
        policy,
        ...(pool ? { pool } : {}),
        discoverable,
      });
    }
    return models;
  },
};
