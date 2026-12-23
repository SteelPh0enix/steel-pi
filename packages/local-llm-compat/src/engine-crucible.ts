import { CHAT_TEMPLATE_THINKING_POLICY, inputFromVision, positiveNumber } from "./engine-helpers.ts";
import type { EngineAdapter, EngineModel } from "./types.ts";

interface CrucibleModel {
  id?: unknown;
  owned_by?: unknown;
  context_length?: unknown;
  max_model_len?: unknown;
  capabilities?: {
    vision?: unknown;
    active_modifiers?: unknown;
  } | null;
}

interface CrucibleBody {
  data?: unknown;
}

function isCrucibleEntry(raw: unknown): raw is CrucibleModel & { id: string } {
  if (typeof raw !== "object" || raw === null) return false;
  const entry = raw as CrucibleModel;
  return entry.owned_by === "crucible" && typeof entry.id === "string";
}

function crucibleModel(entry: CrucibleModel & { id: string }): EngineModel {
  const capabilities = entry.capabilities;
  const vision = capabilities?.vision;
  const activeModifiers = capabilities?.active_modifiers;
  return {
    id: entry.id,
    matchKeys: [entry.id],
    contextWindow: positiveNumber(entry.max_model_len) ?? positiveNumber(entry.context_length),
    input: typeof vision === "boolean" ? inputFromVision(vision) : undefined,
    policy: CHAT_TEMPLATE_THINKING_POLICY,
    discoverable: !(Array.isArray(activeModifiers) && activeModifiers.length > 0),
  };
}

/** Adapter for Crucible `/v1/models` responses. */
export const crucibleAdapter: EngineAdapter = {
  id: "crucible",
  async resolve(ctx, signal): Promise<EngineModel[] | undefined> {
    const body = await ctx.getJson<CrucibleBody>(`${ctx.root}/v1/models`, signal);
    if (!body || !Array.isArray(body.data)) return undefined;
    const models: EngineModel[] = [];
    for (const raw of body.data) {
      if (isCrucibleEntry(raw)) models.push(crucibleModel(raw));
    }
    return models.length > 0 ? models : undefined;
  },
};
