import { CHAT_TEMPLATE_THINKING_POLICY, inputFromModalities, positiveNumber } from "./engine-helpers.ts";
import type { EngineAdapter, EngineModel } from "./types.ts";

interface GufoModel {
  id?: unknown;
  owned_by?: unknown;
  capability?: unknown;
  context_length?: unknown;
  architecture?: {
    input_modalities?: unknown;
  } | null;
}

interface GufoBody {
  data?: unknown;
}

function isGufoEntry(raw: unknown): raw is GufoModel & { id: string } {
  if (typeof raw !== "object" || raw === null) return false;
  const entry = raw as GufoModel;
  return entry.owned_by === "gufo" && typeof entry.id === "string" && entry.capability === undefined;
}

function gufoModel(entry: GufoModel & { id: string }, discoverable: boolean): EngineModel {
  return {
    id: entry.id,
    matchKeys: [entry.id],
    contextWindow: positiveNumber(entry.context_length),
    input: inputFromModalities(entry.architecture?.input_modalities),
    policy: CHAT_TEMPLATE_THINKING_POLICY,
    discoverable,
  };
}

/** Adapter for Gufo `/v1/models` responses. */
export const gufoAdapter: EngineAdapter = {
  id: "gufo",
  async resolve(ctx, signal): Promise<EngineModel[] | undefined> {
    const body = await ctx.getJson<GufoBody>(`${ctx.root}/v1/models`, signal);
    if (!body || !Array.isArray(body.data)) return undefined;
    const models: EngineModel[] = [];
    for (const raw of body.data) {
      if (!isGufoEntry(raw)) continue;
      models.push(gufoModel(raw, models.length === 0));
    }
    return models.length > 0 ? models : undefined;
  },
};
