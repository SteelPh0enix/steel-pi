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

/** Adapter for Gufo `/v1/models` responses. */
export const gufoAdapter: EngineAdapter = {
  id: "gufo",
  async resolve(ctx, signal): Promise<EngineModel[] | undefined> {
    const body = await ctx.getJson<GufoBody>(`${ctx.root}/v1/models`, signal);
    if (!body || !Array.isArray(body.data)) return undefined;
    const models: EngineModel[] = [];
    for (const raw of body.data) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as GufoModel;
      if (entry.owned_by !== "gufo" || typeof entry.id !== "string" || entry.capability !== undefined) {
        continue;
      }
      models.push({
        id: entry.id,
        matchKeys: [entry.id],
        contextWindow: positiveNumber(entry.context_length),
        input: inputFromModalities(entry.architecture?.input_modalities),
        policy: CHAT_TEMPLATE_THINKING_POLICY,
        discoverable: models.length === 0,
      });
    }
    return models.length > 0 ? models : undefined;
  },
};
