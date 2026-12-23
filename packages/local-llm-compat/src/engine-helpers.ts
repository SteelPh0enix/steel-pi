import type { ModelInput, ThinkingPolicy } from "./types.ts";

/** Returns the value when it is a finite positive number. */
export function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Returns the value when it is a positive safe integer. */
export function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Maps a reported vision boolean to pi input modalities. */
export function inputFromVision(vision: boolean | undefined): ModelInput[] | undefined {
  if (vision === true) return ["text", "image"];
  if (vision === false) return ["text"];
  return undefined;
}

/** Maps an architecture input modality list to pi chat input modalities. */
export function inputFromModalities(modalities: unknown): ModelInput[] | undefined {
  if (!Array.isArray(modalities)) return undefined;
  if (modalities.includes("image")) return ["text", "image"];
  if (modalities.includes("text")) return ["text"];
  return undefined;
}

/** Policy used for engines that accept chat-template thinking controls. */
export const CHAT_TEMPLATE_THINKING_POLICY: ThinkingPolicy = {
  reasoning: true,
  thinkingFormat: "chat-template",
  chatTemplateKwargs: {
    enable_thinking: { $var: "thinking.enabled" },
    reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
    preserve_thinking: true,
  },
  supportsReasoningEffort: false,
  label: "chat-template (enable_thinking+reasoning_effort)",
};
