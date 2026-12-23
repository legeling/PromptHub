import assert from "node:assert/strict";
import test from "node:test";

import type { Variable } from "@prompthub/shared/types/prompt";
import {
  CLIPBOARD_SYSTEM_VARIABLE,
  SYSTEM_VARIABLE_NAMES,
  buildPromptVariablePlaceholderRegex,
  hasSystemPromptVariables,
  hasUserDefinedPromptVariables,
  isSystemVariableName,
  parsePromptVariables,
  renderPromptTemplate,
  resolvePromptVariableDefinitions,
  resolveSystemVariables,
  usesClipboardPromptVariable,
  validateRequiredPromptVariables,
} from "@prompthub/shared/utils/prompt-variables";

test("parses plain, default-value, and inline option placeholders while keeping compatibility", () => {
  const parsed = parsePromptVariables(
    "Write {{ topic : release notes }} in {{ tone | 正式 | 轻松 | 技术 | 正式 |  }} for {{audience}} and {{url:https://example.com:8080|raw}}. Reuse {{topic}}.",
  );

  assert.deepEqual(parsed, [
    {
      fullMatch: "{{ topic : release notes }}",
      name: "topic",
      defaultValue: "release notes",
    },
    {
      fullMatch: "{{ tone | 正式 | 轻松 | 技术 | 正式 |  }}",
      name: "tone",
      defaultValue: "正式",
      options: ["正式", "轻松", "技术"],
    },
    {
      fullMatch: "{{audience}}",
      name: "audience",
      defaultValue: undefined,
    },
    {
      fullMatch: "{{url:https://example.com:8080|raw}}",
      name: "url",
      defaultValue: "https://example.com:8080|raw",
    },
  ]);

  assert.deepEqual(parsePromptVariables("Ignore {{   }} and {{:bad}} and {{|a|b}}."), []);
});

test("recognizes all 8 system variables including CLIPBOARD and evaluates them deterministically", () => {
  assert.equal(SYSTEM_VARIABLE_NAMES.length, 8);
  assert.equal(isSystemVariableName(CLIPBOARD_SYSTEM_VARIABLE), true);
  assert.equal(isSystemVariableName("CURRENT_DATE"), true);
  assert.equal(isSystemVariableName("topic"), false);

  const fixedDate = new Date(2026, 6, 5, 9, 8, 7);
  const resolved = resolveSystemVariables({
    now: fixedDate,
    clipboardText: "copied snippet",
  });

  assert.equal(resolved.CURRENT_YEAR, "2026");
  assert.equal(resolved.CURRENT_MONTH, "07");
  assert.equal(resolved.CURRENT_DAY, "05");
  assert.equal(resolved.CURRENT_WEEKDAY, "Sunday");
  assert.equal(resolved.CLIPBOARD, "copied snippet");

  const emptyClipboard = resolveSystemVariables({ now: fixedDate });
  assert.equal(emptyClipboard.CLIPBOARD, "");

  assert.equal(hasUserDefinedPromptVariables("Date {{CURRENT_DATE}} {{CLIPBOARD}}"), false);
  assert.equal(hasUserDefinedPromptVariables("Date {{CURRENT_DATE}} {{tone|正式|轻松}}"), true);
  assert.equal(hasSystemPromptVariables("Clip: {{CLIPBOARD}}"), true);
  assert.equal(usesClipboardPromptVariable("Clip: {{CLIPBOARD}}"), true);
  assert.equal(usesClipboardPromptVariable("Date: {{CURRENT_DATE}}"), false);
});

test("merges template placeholders with structured Variable metadata and validates required fields", () => {
  const definitions: Variable[] = [
    {
      name: "tone",
      type: "select",
      label: "语气风格",
      defaultValue: "技术",
      options: ["旧选项"],
      required: true,
    },
    {
      name: "limit",
      type: "number",
      label: "字数上限",
      required: true,
    },
    {
      name: "style",
      type: "select",
      options: ["简洁", "详尽"],
      required: false,
    },
    {
      name: "CLIPBOARD",
      type: "textarea",
      required: true,
    },
  ];

  const resolved = resolvePromptVariableDefinitions(
    "{{tone|正式|轻松|技术}} {{limit}} {{style}} {{CLIPBOARD}}",
    definitions,
  );

  assert.deepEqual(resolved, [
    {
      name: "tone",
      label: "语气风格",
      type: "select",
      defaultValue: "技术",
      options: ["正式", "轻松", "技术"],
      required: true,
      isSystem: false,
      fullMatch: "{{tone|正式|轻松|技术}}",
    },
    {
      name: "limit",
      label: "字数上限",
      type: "number",
      required: true,
      isSystem: false,
      fullMatch: "{{limit}}",
    },
    {
      name: "style",
      type: "select",
      defaultValue: "简洁",
      options: ["简洁", "详尽"],
      required: false,
      isSystem: false,
      fullMatch: "{{style}}",
    },
    {
      name: "CLIPBOARD",
      type: "textarea",
      required: false,
      isSystem: true,
      fullMatch: "{{CLIPBOARD}}",
    },
  ]);

  assert.deepEqual(validateRequiredPromptVariables(resolved, {}, false), [
    "tone",
    "limit",
  ]);
  assert.deepEqual(validateRequiredPromptVariables(resolved, {}, true), [
    "limit",
  ]);
  assert.deepEqual(
    validateRequiredPromptVariables(resolved, { tone: "正式", limit: "300" }, false),
    [],
  );
});

test("renders templates consistently with defaults, inline options, CLIPBOARD, and explicit empty values", () => {
  const fixedDate = new Date(2026, 11, 21, 10, 30, 0);
  const template =
    "Year={{CURRENT_YEAR}} Tone={{tone|正式|轻松|技术}} Topic={{topic:发布说明}} Clip={{CLIPBOARD}} Diff={{diff}}";

  const withDefaults = renderPromptTemplate(template, {
    systemContext: {
      now: fixedDate,
      clipboardText: "剪贴板原文",
    },
  });
  assert.equal(
    withDefaults,
    "Year=2026 Tone=正式 Topic=发布说明 Clip=剪贴板原文 Diff={{diff}}",
  );

  const withOverrides = renderPromptTemplate(template, {
    values: {
      tone: "技术",
      diff: "",
      CLIPBOARD: "手动覆写",
    },
    systemContext: {
      now: fixedDate,
      clipboardText: "剪贴板原文",
    },
    treatEmptyValueAsUnset: false,
  });
  assert.equal(
    withOverrides,
    "Year=2026 Tone=技术 Topic=发布说明 Clip=手动覆写 Diff=",
  );

  const clipboardDefaultWhenEmpty = renderPromptTemplate("Clip={{CLIPBOARD:无内容}}", {
    systemContext: { clipboardText: "" },
  });
  assert.equal(clipboardDefaultWhenEmpty, "Clip=无内容");

  const clipboardEmptyFallback = renderPromptTemplate("Clip={{CLIPBOARD}}", {
    systemContext: {},
  });
  assert.equal(clipboardEmptyFallback, "Clip=");

  const placeholderRegex = buildPromptVariablePlaceholderRegex("tone");
  assert.equal(
    "A {{tone|正式|轻松}} B {{tone:默认}} C {{tone}}".replace(
      placeholderRegex,
      "技术",
    ),
    "A 技术 B 技术 C 技术",
  );
});

test("unifies merged variable defaults across duplicate placeholders and structured select definitions", () => {
  const selectOnlyDefs: Variable[] = [
    {
      name: "tone",
      type: "select",
      options: ["fast", "deep"],
      required: true,
    },
  ];
  assert.equal(
    renderPromptTemplate("{{tone}}", {
      definitions: selectOnlyDefs,
      treatEmptyValueAsUnset: false,
    }),
    "fast",
  );
  assert.deepEqual(
    validateRequiredPromptVariables(
      resolvePromptVariableDefinitions("{{tone}}", selectOnlyDefs),
      {},
      true,
    ),
    [],
  );

  // 同名变量合并默认：{{tone:fast}} + {{tone}} -> fast + fast；{{tone:fast}} + {{tone:deep}} -> fast + fast
  assert.equal(
    renderPromptTemplate("{{tone:fast}} + {{tone}}", {
      definitions: selectOnlyDefs,
      treatEmptyValueAsUnset: false,
    }),
    "fast + fast",
  );
  assert.equal(
    renderPromptTemplate("{{tone:fast}} + {{tone:deep}}", {
      definitions: selectOnlyDefs,
      treatEmptyValueAsUnset: false,
    }),
    "fast + fast",
  );

  // 内联首项 fast + 结构化显式默认 deep -> deep
  const mixDefs: Variable[] = [
    {
      name: "tone",
      type: "select",
      options: ["fast", "deep"],
      defaultValue: "deep",
      required: true,
    },
  ];
  assert.equal(
    renderPromptTemplate("{{tone|fast|deep}}", {
      definitions: mixDefs,
      treatEmptyValueAsUnset: false,
    }),
    "deep",
  );

  // 必填无默认值文本变量不得通过校验
  const requiredTextDefs: Variable[] = [
    {
      name: "module",
      type: "text",
      required: true,
    },
  ];
  assert.deepEqual(
    validateRequiredPromptVariables(
      resolvePromptVariableDefinitions("Review {{module}}", requiredTextDefs),
      {},
      true,
    ),
    ["module"],
  );
});
