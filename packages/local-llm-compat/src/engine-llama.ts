import {
  inputFromModalities,
  inputFromVision,
  positiveInteger,
  positiveNumber,
} from "./engine-helpers.ts";
import { templateThinking, thinkingPolicy } from "./thinking.ts";
import type { EngineAdapter, EngineContext, EngineModel, EnginePool, ModelInput, TemplateCaps } from "./types.ts";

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

type IdentifiedLlamaEntry = LlamaEntry & { id: string };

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

interface LlamaServer {
  props: LlamaProps;
  router: boolean;
  autoload: boolean;
}

interface LlamaLaunchArgs {
  requestedContext?: number;
  parallel: number;
  kvUnified: boolean;
  embedding: boolean;
}

interface ResolvedContext {
  contextWindow?: number;
  requestedContext?: number;
  pool?: EnginePool;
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
  return positiveInteger(Number(flagValue(args, "--ctx-size", "-ctx", "-c")));
}

function parallelOf(args: string[]): number {
  return positiveInteger(Number(flagValue(args, "-np", "--parallel"))) ?? 1;
}

function parseLaunchArgs(rawArgs: unknown): LlamaLaunchArgs {
  const args = Array.isArray(rawArgs) ? (rawArgs as string[]) : [];
  return {
    requestedContext: requestedContext(args),
    parallel: parallelOf(args),
    kvUnified: args.includes("--kv-unified") && !args.includes("--no-kv-unified"),
    embedding: args.includes("--embeddings") || args.includes("--pooling"),
  };
}

function isLlamaProps(value: unknown): value is LlamaProps {
  if (typeof value !== "object" || value === null) return false;
  const props = value as LlamaProps;
  return props.role === "router" || typeof props.model_alias === "string" || props.chat_template_caps !== undefined;
}

function isLlamaEntry(value: unknown): value is IdentifiedLlamaEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as LlamaEntry;
  return "id" in entry && typeof entry.id === "string";
}

function isActiveStatus(status: unknown): boolean {
  return status === "loaded" || status === "sleeping";
}

function routable(entry: IdentifiedLlamaEntry, autoload: boolean): boolean {
  const status = entry.status;
  return (
    isActiveStatus(status?.value) ||
    (autoload && status?.value === "unloaded" && !status.failed && entry.source === "preset")
  );
}

async function effectiveProps(
  ctx: EngineContext,
  signal: AbortSignal | undefined,
  entry: IdentifiedLlamaEntry,
  server: LlamaServer,
): Promise<LlamaProps | undefined> {
  if (!server.router) return server.props;
  if (!isActiveStatus(entry.status?.value)) return undefined;
  const query = new URLSearchParams({ model: entry.id, autoload: "false" }).toString();
  return ctx.getJson<LlamaProps>(`${ctx.root}/props?${query}`, signal);
}

function liveContextWindow(effective: LlamaProps | undefined, entry: IdentifiedLlamaEntry): number | undefined {
  return (
    positiveNumber(effective?.default_generation_settings?.n_ctx) ??
    positiveNumber(entry.context_length) ??
    positiveNumber(entry.meta?.n_ctx)
  );
}

function contextMetrics(
  live: number | undefined,
  requested: number | undefined,
  parallel: number,
  sharedKv: boolean,
): ResolvedContext {
  if (!sharedKv) return { contextWindow: live, requestedContext: requested };
  const poolTotal = live ?? requested;
  return {
    contextWindow: live === undefined ? undefined : Math.floor(live / parallel),
    requestedContext: requested === undefined ? undefined : Math.floor(requested / parallel),
    pool: poolTotal === undefined ? undefined : { pool: poolTotal, slots: parallel },
  };
}

function modelInput(effective: LlamaProps | undefined, entry: IdentifiedLlamaEntry): ModelInput[] | undefined {
  const vision = effective?.modalities?.vision;
  if (typeof vision === "boolean") return inputFromVision(vision);
  return inputFromModalities(entry.architecture?.input_modalities);
}

function matchKeysFor(entry: IdentifiedLlamaEntry): string[] {
  const aliases = Array.isArray(entry.aliases)
    ? entry.aliases.filter((alias): alias is string => typeof alias === "string")
    : [];
  return [...new Set([entry.id, ...aliases, entry.id.toLowerCase()])];
}

function isDiscoverable(entry: IdentifiedLlamaEntry, launch: LlamaLaunchArgs, server: LlamaServer): boolean {
  if (launch.embedding) return false;
  return !server.router || routable(entry, server.autoload);
}

async function resolveEntry(
  ctx: EngineContext,
  signal: AbortSignal | undefined,
  entry: IdentifiedLlamaEntry,
  server: LlamaServer,
): Promise<EngineModel> {
  const launch = parseLaunchArgs(entry.status?.args);
  const effective = await effectiveProps(ctx, signal, entry, server);
  const parallel = positiveInteger(effective?.total_slots) ?? launch.parallel;
  const sharedKv = launch.kvUnified && parallel > 1;
  const context = contextMetrics(liveContextWindow(effective, entry), launch.requestedContext, parallel, sharedKv);
  return {
    id: entry.id,
    matchKeys: matchKeysFor(entry),
    contextWindow: context.contextWindow,
    requestedContext: context.requestedContext,
    input: modelInput(effective, entry),
    policy: thinkingPolicy(templateThinking(effective)),
    ...(context.pool ? { pool: context.pool } : {}),
    discoverable: isDiscoverable(entry, launch, server),
  };
}

/** Adapter for llama.cpp `/props` and `/v1/models` responses. */
export const llamaAdapter: EngineAdapter = {
  id: "llama.cpp",
  async resolve(ctx, signal): Promise<EngineModel[] | undefined> {
    const propsBody = await ctx.getJson<unknown>(`${ctx.root}/props`, signal);
    if (!isLlamaProps(propsBody)) return undefined;
    const body = await ctx.getJson<LlamaModelsBody>(`${ctx.root}/v1/models`, signal);
    const rawData = body?.data;
    const entries = Array.isArray(rawData) ? rawData.filter(isLlamaEntry) : [];
    const server: LlamaServer = {
      props: propsBody,
      router: propsBody.role === "router",
      autoload: propsBody.models_autoload === true,
    };
    const models: EngineModel[] = [];
    for (const entry of entries) {
      models.push(await resolveEntry(ctx, signal, entry, server));
    }
    return models;
  },
};
