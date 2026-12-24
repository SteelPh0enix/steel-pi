import assert from "node:assert/strict";
import { test } from "node:test";
import { templateThinking, thinkingPolicy } from "../../src/thinking.ts";
import type { TemplateCaps, TemplateThinking } from "../../src/types.ts";

function input(overrides: Partial<TemplateThinking>): TemplateThinking {
  return { efforts: [], preserveThinking: false, emitsThinking: false, ...overrides };
}

/**
 * GIVEN undefined template props and props whose chat_template is not a string,
 *
 * WHEN templateThinking analyzes them,
 *
 * THEN both return undefined.
 */
test("templateThinking rejects absent and non-string templates", () => {
  assert.equal(templateThinking(undefined), undefined);
  assert.equal(templateThinking({ chat_template: 42 }), undefined);
});

/**
 * GIVEN a Jinja template with a comment, thinking controls, all effort literal forms, a preserve tag, AND an opening think tag,
 *
 * WHEN templateThinking analyzes it without capability flags,
 *
 * THEN it reports switch and effort variables, sorted unique efforts, template-driven preserve/thinking flags, AND no effort capability.
 */
test("templateThinking parses switches, effort literals, preserve tags, and thinking tags", () => {
  const thinkTag = `<${"think"}>`;
  const template = [
    "{# {{ comment_thinking }} #}",
    "{% if enable_thinking %}",
    '{{ reasoning_effort == "low" }}',
    '{{ "high" == reasoning_effort }}',
    '{% if reasoning_effort in ("medium", "custom") %}{% endif %}',
    '{{ reasoning_effort | default("max") }}',
    "{% if preserve_thinking %}{% endif %}",
    thinkTag,
  ].join("\n");
  assert.deepEqual(templateThinking({ chat_template: template }), {
    switchName: "enable_thinking",
    effortName: "reasoning_effort",
    efforts: ["custom", "high", "low", "max", "medium"],
    preserveThinking: true,
    emitsThinking: true,
    effortCap: undefined,
  });
});

/**
 * GIVEN a template with no Jinja tags AND capability flags with preserve, effort support, AND effort levels,
 *
 * WHEN templateThinking analyzes it,
 *
 * THEN capability values supply preserve, effort capability, AND accepted efforts while switch and effort variables stay undefined.
 */
test("templateThinking reads capability flags and accepted efforts", () => {
  const caps: TemplateCaps = {
    supports_preserve_reasoning: true,
    supports_reasoning_effort: true,
    reasoning_effort_levels: ["low", "high"],
  };
  assert.deepEqual(templateThinking({ chat_template: "plain text", chat_template_caps: caps }), {
    switchName: undefined,
    effortName: undefined,
    efforts: ["low", "high"],
    preserveThinking: true,
    emitsThinking: false,
    effortCap: true,
  });
});

/**
 * GIVEN a template with a preserve tag and an im_start thinking tag AND caps disabling preserve,
 *
 * WHEN templateThinking analyzes it,
 *
 * THEN preserve is disabled, the second thinking tag is detected, AND excluded preserve names produce no switch.
 */
test("templateThinking honors false preserve caps and detects the second thinking tag", () => {
  const template = "{% if preserve_thinking %}<im_start>thinking>{% endif %}";
  assert.deepEqual(
    templateThinking({ chat_template: template, chat_template_caps: { supports_preserve_reasoning: false } }),
    {
      switchName: undefined,
      effortName: undefined,
      efforts: [],
      preserveThinking: false,
      emitsThinking: true,
      effortCap: undefined,
    },
  );
});

/**
 * GIVEN a plain template AND caps with empty, malformed, and undefined effort level values,
 *
 * WHEN templateThinking analyzes each variant,
 *
 * THEN effort level fallback finds no template efforts.
 */
test("templateThinking falls back when capability effort levels are empty or malformed", () => {
  const malformed = { reasoning_effort_levels: "low" } as unknown as TemplateCaps;
  for (const caps of [
    { reasoning_effort_levels: [] },
    malformed,
    { reasoning_effort_levels: undefined } satisfies TemplateCaps,
  ]) {
    assert.deepEqual(templateThinking({ chat_template: "plain", chat_template_caps: caps })?.efforts, []);
  }
});

/**
 * GIVEN a template whose thinking-like names appear only inside a comment and quoted strings,
 *
 * WHEN templateThinking analyzes it,
 *
 * THEN comments and quoted string contents are stripped and no controls are detected.
 */
test("templateThinking ignores comments and quoted string contents", () => {
  const template = `{# {% if comment_thinking %} #}{{ "enable_thinking" }}{{ 'reasoning_effort' }}`;
  assert.deepEqual(templateThinking({ chat_template: template }), {
    switchName: undefined,
    effortName: undefined,
    efforts: [],
    preserveThinking: false,
    emitsThinking: false,
    effortCap: undefined,
  });
});

/**
 * GIVEN templates with competing thinking switch variable names,
 *
 * WHEN templateThinking analyzes each template,
 *
 * THEN exact switch names, enable-containing names, shorter names, AND control-tag names win in that order.
 */
test("templateThinking prioritizes switch variable candidates", () => {
  assert.equal(
    templateThinking({ chat_template: "{{ my_thinking }}{{ enable_thinking }}" })?.switchName,
    "enable_thinking",
  );
  assert.equal(
    templateThinking({ chat_template: "{{ thinking }}{{ enable_thinking }}" })?.switchName,
    "enable_thinking",
  );
  assert.equal(
    templateThinking({ chat_template: "{{ enable_thinking_enabled }}{{ enable_thinking }}" })?.switchName,
    "enable_thinking",
  );
  assert.equal(
    templateThinking({ chat_template: "{{ my_thinking }}{% if enable_thinking %}{% endif %}" })?.switchName,
    "enable_thinking",
  );
});

/**
 * GIVEN templates with duplicate and custom effort variable names,
 *
 * WHEN templateThinking analyzes each template,
 *
 * THEN reasoning_effort is preferred when present, otherwise the shortest custom name is chosen.
 */
test("templateThinking prioritizes effort variable candidates", () => {
  assert.equal(
    templateThinking({ chat_template: "{{ reasoning_effort }}{{ reasoning_effort }}{{ my_reasoning_effort }}" })
      ?.effortName,
    "reasoning_effort",
  );
  assert.equal(
    templateThinking({ chat_template: "{{ chat_reasoning_effort }}{{ my_reasoning_effort }}" })?.effortName,
    "my_reasoning_effort",
  );
});

/**
 * GIVEN undefined template analysis AND templates without driven thinking controls,
 *
 * WHEN thinkingPolicy evaluates them,
 *
 * THEN it returns undefined or tags-only policies according to effort capability and emitted thinking.
 */
test("thinkingPolicy handles tags-only and undriven unsupported controls", () => {
  assert.equal(thinkingPolicy(undefined), undefined);
  assert.deepEqual(thinkingPolicy(input({ effortCap: false, emitsThinking: true })), {
    reasoning: true,
    label: "thinking tags",
  });
  assert.deepEqual(thinkingPolicy(input({ effortCap: false, emitsThinking: false })), {
    reasoning: false,
    label: "none",
  });
  assert.equal(thinkingPolicy(input({ effortCap: false, effortName: "reasoning_effort" })), undefined);
  assert.equal(thinkingPolicy(input({ effortCap: undefined })), undefined);
});

/**
 * GIVEN undriven templates with effort capability enabled AND recognized or unknown effort levels,
 *
 * WHEN thinkingPolicy evaluates them,
 *
 * THEN it returns reasoning_effort policies with optional thinking level maps.
 */
test("thinkingPolicy builds effort-capability policies without a switch", () => {
  assert.deepEqual(thinkingPolicy(input({ effortCap: true, effortName: "reasoning_effort" })), {
    reasoning: true,
    supportsReasoningEffort: true,
    label: "reasoning_effort (not validated)",
  });
  assert.deepEqual(thinkingPolicy(input({ effortCap: true, efforts: ["low", "weird", "high"] })), {
    reasoning: true,
    supportsReasoningEffort: true,
    thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
    label: "reasoning_effort (low, high)",
  });
  assert.deepEqual(thinkingPolicy(input({ effortCap: true, efforts: ["weird"] })), {
    reasoning: true,
    supportsReasoningEffort: true,
    thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
    label: "reasoning_effort (none)",
  });
});

/**
 * GIVEN driven switch and effort templates with varied named levels AND preserve settings,
 *
 * WHEN thinkingPolicy evaluates each template,
 *
 * THEN it emits chat-template kwargs, conditional thinking level maps, AND matching labels.
 */
test("thinkingPolicy builds chat-template policies from switches and effort variables", () => {
  assert.deepEqual(thinkingPolicy(input({ switchName: "enable_thinking" })), {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
    supportsReasoningEffort: false,
    label: "enable_thinking",
  });
  assert.deepEqual(thinkingPolicy(input({ switchName: "enable_thinking", efforts: ["low"] })), {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
    supportsReasoningEffort: false,
    label: "enable_thinking",
  });
  assert.deepEqual(thinkingPolicy(input({ effortName: "my_reasoning_effort" })), {
    reasoning: true,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { my_reasoning_effort: { $var: "thinking.effort", omitWhenOff: true } },
    supportsReasoningEffort: false,
    label: "my_reasoning_effort",
  });
  assert.deepEqual(
    thinkingPolicy(
      input({
        switchName: "enable_thinking",
        effortName: "reasoning_effort",
        efforts: ["low", "high"],
        preserveThinking: true,
      }),
    ),
    {
      reasoning: true,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled" },
        reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
        preserve_thinking: true,
      },
      supportsReasoningEffort: false,
      thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
      label: "enable_thinking+reasoning_effort (low, high)",
    },
  );
  assert.deepEqual(
    thinkingPolicy(input({ switchName: "enable_thinking", effortName: "reasoning_effort", efforts: ["custom"] })),
    {
      reasoning: true,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled" },
        reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
      },
      supportsReasoningEffort: false,
      thinkingLevelMap: { minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
      label: "enable_thinking+reasoning_effort (none)",
    },
  );
  assert.deepEqual(
    thinkingPolicy(
      input({
        switchName: "enable_thinking",
        effortName: "reasoning_effort",
        effortCap: true,
      }),
    ),
    {
      reasoning: true,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        enable_thinking: { $var: "thinking.enabled" },
        reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
      },
      supportsReasoningEffort: false,
      label: "enable_thinking+reasoning_effort",
    },
  );
  assert.deepEqual(
    thinkingPolicy(
      input({
        switchName: "enable_thinking",
        effortName: "reasoning_effort",
      }),
    ),
    {
      reasoning: true,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
      supportsReasoningEffort: false,
      label: "enable_thinking",
    },
  );
});
