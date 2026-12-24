import type { TemplateCaps, TemplateThinking, ThinkingPolicy } from "./types.ts";

const PI_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_NAME = String.raw`\w*reasoning_effort`;
const EFFORT_LITERAL = `['"]([a-z][a-z0-9_-]*)['"]`;
const EFFORT_LITERAL_PATTERN = new RegExp(EFFORT_LITERAL, "g");
const EFFORT_EQUALS_LITERAL = new RegExp(`${EFFORT_NAME}\\s*==\\s*${EFFORT_LITERAL}`, "g");
const LITERAL_EQUALS_EFFORT = new RegExp(`${EFFORT_LITERAL}\\s*==\\s*${EFFORT_NAME}`, "g");
const EFFORT_IN_LIST = new RegExp(`${EFFORT_NAME}[^\\n]{0,80}?\\bin \\(([^)]{1,160})\\)`, "g");
const EFFORT_DEFAULT_LITERAL = new RegExp(
  `${EFFORT_NAME}\\s*\\|\\s*default\\(\\s*${EFFORT_LITERAL}`,
  "g",
);
const EFFORT_VARIABLE = /(?<![\w.])([a-z_]*reasoning_effort)(?![\w.])/g;
const THINKING_VARIABLE = /(?<![\w.])([a-z0-9_]*thinking[a-z0-9_]*)(?![\w.])/g;
const PRESERVE_THINKING = /(?<![\w.])preserve_thinking(?![\w.])/;
const CONTROL_TAG = /^\{[%{]-?\s*(?:if|elif|set)\b/;
const SWITCH_NAME = /^(?:enable_|add_|do_|allow_)?thinking(?:_enabled)?$/;
const EXCLUDED_SWITCH_NAME = /preserve|budget|tokens|content|signature|length/;
const THINKING_TAGS = ["think", "im_start>thinking"].map((name) => `<${name}>`);

function jinjaTags(template: string): string[] {
  const uncommented = template.replace(/\{#[\s\S]*?#\}/g, "");
  return (uncommented.match(/\{[{%][\s\S]*?[%}]\}/g) ?? []).map((tag) => tag.replace(/'[^'\\]*'|"[^"\\]*"/g, '""'));
}

function namesIn(tags: string[], regex: RegExp): string[] {
  const names: string[] = [];
  for (const tag of tags) {
    for (const match of tag.matchAll(regex)) {
      const name = match[1];
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

function switchRank(name: string): [exact: number, enable: number] {
  return [SWITCH_NAME.test(name) ? 0 : 1, name.includes("enable") ? 0 : 1];
}

function compareSwitchNames(a: string, b: string): number {
  const [aExact, aEnable] = switchRank(a);
  const [bExact, bEnable] = switchRank(b);
  return aExact - bExact || aEnable - bEnable || a.length - b.length;
}

function switchVariable(tags: string[]): string | undefined {
  const names = namesIn(tags, THINKING_VARIABLE).filter((name) => !EXCLUDED_SWITCH_NAME.test(name));
  if (names.length === 0) return undefined;
  const controlNames = namesIn(
    tags.filter((tag) => CONTROL_TAG.test(tag)),
    THINKING_VARIABLE,
  ).filter((name) => !EXCLUDED_SWITCH_NAME.test(name));
  const candidates = controlNames.length > 0 ? controlNames : names;
  return [...candidates].sort(compareSwitchNames)[0];
}

function effortVariable(tags: string[]): string | undefined {
  const names = namesIn(tags, EFFORT_VARIABLE);
  if (names.length === 0) return undefined;
  if (names.includes("reasoning_effort")) return "reasoning_effort";
  return [...names].sort((a, b) => a.length - b.length)[0];
}

function collectTemplateEfforts(template: string): string[] {
  const found = new Set<string>();
  for (const match of template.matchAll(EFFORT_EQUALS_LITERAL)) {
    found.add(match[1]);
  }
  for (const match of template.matchAll(LITERAL_EQUALS_EFFORT)) {
    found.add(match[1]);
  }
  for (const match of template.matchAll(EFFORT_IN_LIST)) {
    for (const literal of match[1].matchAll(EFFORT_LITERAL_PATTERN)) {
      found.add(literal[1]);
    }
  }
  for (const match of template.matchAll(EFFORT_DEFAULT_LITERAL)) {
    found.add(match[1]);
  }
  return [...found].sort();
}

function collectEfforts(template: string, caps: TemplateCaps | undefined): string[] {
  const capLevels = caps?.reasoning_effort_levels;
  if (Array.isArray(capLevels) && capLevels.length > 0) return capLevels;
  return collectTemplateEfforts(template);
}

function effortMap(efforts: string[]): Record<string, string | null> {
  const map: Record<string, string | null> = {};
  for (const level of PI_EFFORT_LEVELS) {
    map[level] = efforts.includes(level) ? level : null;
  }
  return map;
}

function levelsIn(efforts: string[]): string[] {
  return PI_EFFORT_LEVELS.filter((level) => efforts.includes(level));
}

/** Infers thinking controls from a llama.cpp chat template and capability flags. */
export function templateThinking(
  props: { chat_template?: unknown; chat_template_caps?: TemplateCaps } | undefined,
): TemplateThinking | undefined {
  if (!props || typeof props.chat_template !== "string") return undefined;
  const template = props.chat_template;
  const caps = props.chat_template_caps;
  const tags = jinjaTags(template);
  return {
    switchName: switchVariable(tags),
    effortName: effortVariable(tags),
    efforts: collectEfforts(template, caps),
    preserveThinking: caps?.supports_preserve_reasoning ?? tags.some((tag) => PRESERVE_THINKING.test(tag)),
    emitsThinking: THINKING_TAGS.some((tag) => template.includes(tag)),
    effortCap: caps?.supports_reasoning_effort,
  };
}

function drivenByTemplate(template: TemplateThinking): boolean {
  if (template.switchName !== undefined) return true;
  return template.effortName !== undefined && template.effortName !== "reasoning_effort";
}

function levelSuffix(efforts: string[]): string {
  return ` (${levelsIn(efforts).join(", ") || "none"})`;
}

function effortPolicy(template: TemplateThinking): ThinkingPolicy | undefined {
  if (template.effortCap === true) {
    if (template.efforts.length === 0) {
      return {
        reasoning: true,
        supportsReasoningEffort: true,
        label: "reasoning_effort (unvalidated)",
      };
    }
    return {
      reasoning: true,
      supportsReasoningEffort: true,
      thinkingLevelMap: effortMap(template.efforts),
      label: `reasoning_effort${levelSuffix(template.efforts)}`,
    };
  }
  if (template.effortCap === false && template.effortName === undefined) {
    return {
      reasoning: template.emitsThinking,
      label: template.emitsThinking ? "thinking tags" : "none",
    };
  }
  return undefined;
}

function chatTemplatePolicy(template: TemplateThinking): ThinkingPolicy {
  const named = template.efforts.length > 0;
  const effortName = template.effortName;
  const sendsEffort = named || template.effortCap === true || template.switchName === undefined;
  const sendsNamedEffort = named && effortName !== undefined;
  const kwargs: Record<string, unknown> = {};
  if (template.switchName !== undefined) {
    kwargs[template.switchName] = { $var: "thinking.enabled" };
  }
  if (effortName !== undefined && sendsEffort) {
    kwargs[effortName] = { $var: "thinking.effort", omitWhenOff: true };
  }
  if (template.preserveThinking) {
    kwargs.preserve_thinking = true;
  }
  const sentKeys = Object.keys(kwargs).filter((key) => key !== "preserve_thinking");
  const levels = sendsNamedEffort ? levelSuffix(template.efforts) : "";
  return {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: kwargs,
    supportsReasoningEffort: false,
    ...(sendsNamedEffort ? { thinkingLevelMap: effortMap(template.efforts) } : {}),
    label: `${sentKeys.join("+")}${levels}`,
  };
}

/** Turns template analysis into the reasoning metadata applied to a model config. */
export function thinkingPolicy(template: TemplateThinking | undefined): ThinkingPolicy | undefined {
  if (!template) return undefined;
  return drivenByTemplate(template) ? chatTemplatePolicy(template) : effortPolicy(template);
}
