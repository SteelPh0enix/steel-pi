import { crucibleAdapter } from "./engine-crucible.ts";
import { gufoAdapter } from "./engine-gufo.ts";
import { llamaAdapter } from "./engine-llama.ts";
import type { EngineAdapter } from "./types.ts";

export {
  CHAT_TEMPLATE_THINKING_POLICY,
  inputFromModalities,
  inputFromVision,
  positiveInteger,
  positiveNumber,
} from "./engine-helpers.ts";

/** Adapters probed in precedence order. */
export const ENGINE_ADAPTERS: readonly EngineAdapter[] = [crucibleAdapter, gufoAdapter, llamaAdapter];
