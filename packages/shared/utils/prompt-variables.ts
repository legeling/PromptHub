/**
 * Prompt 统一变量解析、系统变量求值、必填校验与模板渲染纯函数引擎。
 *
 * 供桌面端渲染层（弹窗填槽与快捷复制）及 CLI（`prompt copy`）共用，确保
 * `{{name}}`、`{{name:defaultValue}}`、内联下拉选项 `{{name|opt1|opt2}}`、
 * `Variable` 结构化元信息以及 8 个系统变量（含 `{{CLIPBOARD}}`）在两端保持 100% 同口径。
 */

import type { Variable, VariableType } from "../types/prompt";

export const CLIPBOARD_SYSTEM_VARIABLE = "CLIPBOARD";

export const SYSTEM_VARIABLE_NAMES = [
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_DATETIME",
  "CURRENT_YEAR",
  "CURRENT_MONTH",
  "CURRENT_DAY",
  "CURRENT_WEEKDAY",
  CLIPBOARD_SYSTEM_VARIABLE,
] as const;

export type SystemVariableName = (typeof SYSTEM_VARIABLE_NAMES)[number];

export type UnresolvedVariableBehavior = "placeholder" | "name" | "empty";

export interface SystemVariableContext {
  now?: Date;
  clipboardText?: string;
}

export interface ParsedPromptVariable {
  fullMatch: string;
  name: string;
  defaultValue?: string;
  options?: string[];
}

export interface ResolvedPromptVariable {
  name: string;
  label?: string;
  type: VariableType;
  defaultValue?: string;
  options?: string[];
  required: boolean;
  isSystem: boolean;
  fullMatch?: string;
}

export interface RenderPromptTemplateOptions {
  values?: Record<string, string>;
  definitions?: readonly Variable[];
  systemContext?: SystemVariableContext;
  unresolvedBehavior?: UnresolvedVariableBehavior;
  includeSystemVariables?: boolean;
  treatEmptyValueAsUnset?: boolean;
}

const SYSTEM_VARIABLE_NAME_SET = new Set<string>(SYSTEM_VARIABLE_NAMES);

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const PROMPT_PLACEHOLDER_PATTERN = /\{\{([^{}]+)\}\}/g;
const REGEXP_SPECIAL_CHARS_PATTERN = /[.*+?^${}()|[\]\\]/g;
const DEFAULT_DELIMITER = ":";
const OPTION_DELIMITER = "|";
const TWO_DIGIT_WIDTH = 2;
const ZERO_PAD_CHAR = "0";
const DEFAULT_VARIABLE_TYPE: VariableType = "textarea";
const SELECT_VARIABLE_TYPE: VariableType = "select";

interface ParsedPlaceholderExpression {
  name: string;
  defaultValue?: string;
  options?: string[];
}

/**
 * 转义正则表达式特殊字符，避免变量名包含 `.`、`+` 等符号时放大匹配范围。
 *
 * @param value - 原始变量名
 * @returns 已转义的正则字面量片段
 * @throws {never} 本函数为纯字符串替换，不抛出异常
 */
function escapeRegExp(value: string): string {
  return value.replace(REGEXP_SPECIAL_CHARS_PATTERN, "\\$&");
}

/**
 * 清洗并去重下拉选项数组，保留首次出现顺序并丢弃空白项。
 *
 * @param rawOptions - 原始选项列表
 * @returns 去重且非空的选项数组
 * @throws {never} 本函数为纯内存遍历，不抛出异常
 */
function normalizeOptionList(rawOptions: readonly string[]): string[] {
  const uniqueOptions: string[] = [];
  const seen = new Set<string>();

  for (const rawOption of rawOptions) {
    const trimmed = rawOption.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    uniqueOptions.push(trimmed);
  }

  return uniqueOptions;
}

/**
 * 解析单个 `{{...}}` 占位符内部表达式。
 *
 * 规则：
 * 1. 无 `:` 与 `|`：纯变量 `{{name}}`；
 * 2. 首个分隔符为 `|`：内联选项 `{{tone|正式|轻松|技术}}`，选项去空去重，默认值为首项；
 * 3. 首个分隔符为 `:`：默认值变量 `{{name:defaultValue}}`，保留默认值中后续出现的 `:` 或 `|`。
 *
 * @param rawInner - 双花括号内部原始文本
 * @returns 解析结果；变量名为空时返回 `null`
 * @throws {never} 本函数为纯字符串解析，不抛出异常
 */
function parsePlaceholderExpression(
  rawInner: string,
): ParsedPlaceholderExpression | null {
  const colonIndex = rawInner.indexOf(DEFAULT_DELIMITER);
  const pipeIndex = rawInner.indexOf(OPTION_DELIMITER);

  if (colonIndex === -1 && pipeIndex === -1) {
    const name = rawInner.trim();
    if (name.length === 0) {
      return null;
    }
    return { name };
  }

  const isInlineOptions =
    pipeIndex !== -1 && (colonIndex === -1 || pipeIndex < colonIndex);
  if (isInlineOptions) {
    const name = rawInner.slice(0, pipeIndex).trim();
    if (name.length === 0) {
      return null;
    }
    const rawOptionBody = rawInner.slice(pipeIndex + 1);
    const options = normalizeOptionList(rawOptionBody.split(OPTION_DELIMITER));
    if (options.length === 0) {
      return { name };
    }
    return {
      name,
      defaultValue: options[0],
      options,
    };
  }

  const name = rawInner.slice(0, colonIndex).trim();
  if (name.length === 0) {
    return null;
  }
  const defaultValue = rawInner.slice(colonIndex + 1).trim();
  return {
    name,
    defaultValue,
  };
}

/**
 * 构建按变量名索引的 `Variable` 定义映射表，后定义不覆盖已存在的同名首条定义。
 *
 * @param definitions - Prompt 持久化变量定义数组
 * @returns 以去空白变量名为键的映射表
 * @throws {never} 本函数不抛出异常
 */
function buildVariableDefinitionMap(
  definitions?: readonly Variable[],
): Map<string, Variable> {
  const map = new Map<string, Variable>();
  if (!definitions) {
    return map;
  }

  for (const definition of definitions) {
    const name = definition.name.trim();
    if (name.length === 0 || map.has(name)) {
      continue;
    }
    map.set(name, definition);
  }

  return map;
}

/**
 * 判断给定变量名是否属于 PromptHub 内置系统变量（含 7 个日期时间变量与 `CLIPBOARD`）。
 *
 * @param name - 变量名
 * @returns 若为内置系统变量则返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function isSystemVariableName(name: string): name is SystemVariableName {
  return SYSTEM_VARIABLE_NAME_SET.has(name);
}

/**
 * 计算当前上下文下全部 8 个内置系统变量的取值快照。
 *
 * 复用同一个 `Date` 实例确保日期、时间与星期字段在同一渲染周期内严格一致；
 * 未提供 `clipboardText` 时 `CLIPBOARD` 安全回退为空字符串 `""`。
 *
 * @param context - 可选时间点与剪贴板文本上下文
 * @returns 系统变量名到字符串取值的完整映射
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function resolveSystemVariables(
  context: SystemVariableContext = {},
): Record<SystemVariableName, string> {
  const now = context.now ?? new Date();
  const clipboardText = context.clipboardText ?? "";
  const monthText = String(now.getMonth() + 1).padStart(
    TWO_DIGIT_WIDTH,
    ZERO_PAD_CHAR,
  );
  const dayText = String(now.getDate()).padStart(
    TWO_DIGIT_WIDTH,
    ZERO_PAD_CHAR,
  );

  return {
    CURRENT_DATE: now.toLocaleDateString(),
    CURRENT_TIME: now.toLocaleTimeString(),
    CURRENT_DATETIME: now.toLocaleString(),
    CURRENT_YEAR: String(now.getFullYear()),
    CURRENT_MONTH: monthText,
    CURRENT_DAY: dayText,
    CURRENT_WEEKDAY: WEEKDAY_NAMES[now.getDay()],
    CLIPBOARD: clipboardText,
  };
}

/**
 * 为指定变量名构建匹配 `{{name}}`、`{{name:default}}` 与 `{{name|opt1|opt2}}` 的全局正则。
 *
 * @param name - 变量名
 * @returns 匹配该变量全部占位符变体的全局正则表达式
 * @throws {never} 变量名已转义，不抛出正则语法异常
 */
export function buildPromptVariablePlaceholderRegex(name: string): RegExp {
  return new RegExp(
    `\\{\\{\\s*${escapeRegExp(name)}\\s*(?:[:|][^}]*)?\\s*\\}\\}`,
    "g",
  );
}

/**
 * 从模板文本中提取去重后的变量占位符清单（按首次出现顺序）。
 *
 * 100% 兼容 `{{name}}` 与 `{{name:defaultValue}}`，同时支持内联选项语法
 * `{{tone|正式|轻松|技术}}`（自动产出 `options` 并以首项作为 `defaultValue`）。
 *
 * @param text - Prompt 模板文本
 * @returns 去重后的占位符定义数组
 * @throws {never} 本函数为纯文本解析，不抛出异常
 */
export function parsePromptVariables(text: string): ParsedPromptVariable[] {
  const variables: ParsedPromptVariable[] = [];
  const seen = new Set<string>();

  for (const match of text.matchAll(PROMPT_PLACEHOLDER_PATTERN)) {
    const parsed = parsePlaceholderExpression(match[1]);
    if (!parsed || seen.has(parsed.name)) {
      continue;
    }

    seen.add(parsed.name);
    const entry: ParsedPromptVariable = {
      fullMatch: match[0],
      name: parsed.name,
      defaultValue: parsed.defaultValue,
    };
    if (parsed.options && parsed.options.length > 0) {
      entry.options = parsed.options;
    }
    variables.push(entry);
  }

  return variables;
}

/**
 * 将模板中的占位符与 Prompt 结构化 `Variable[]` 元信息合并，产出可用于表单渲染和校验的统一定义。
 *
 * 合并规则：
 * - 选项列表：模板内联 `{{name|a|b}}` 优先，其次读取 `Variable.options`；
 * - 默认值：内联 `:default` 优先，其次 `Variable.defaultValue`（若有选项且其值在选项中优先命中），否则取选项首项；
 * - 类型：存在有效选项时自动归为 `"select"`，否则沿用 `Variable.type` 或回退 `"textarea"`；
 * - 必填：系统变量永不为必填，用户变量按 `Variable.required === true` 判定。
 *
 * @param text - Prompt 模板文本
 * @param definitions - 可选结构化 `Variable[]` 定义
 * @returns 合并后的变量定义数组
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function resolvePromptVariableDefinitions(
  text: string,
  definitions?: readonly Variable[],
): ResolvedPromptVariable[] {
  const parsedVariables = parsePromptVariables(text);
  const definitionMap = buildVariableDefinitionMap(definitions);
  const resolvedList: ResolvedPromptVariable[] = [];

  for (const parsed of parsedVariables) {
    const schema = definitionMap.get(parsed.name);
    const isSystem = isSystemVariableName(parsed.name);

    let options: string[] | undefined;
    if (parsed.options && parsed.options.length > 0) {
      options = [...parsed.options];
    } else if (schema?.options && schema.options.length > 0) {
      const normalizedSchemaOptions = normalizeOptionList(schema.options);
      if (normalizedSchemaOptions.length > 0) {
        options = normalizedSchemaOptions;
      }
    }

    const schemaDefault = schema?.defaultValue?.trim();
    const hasInlineOptions = Boolean(parsed.options && parsed.options.length > 0);
    let defaultValue: string | undefined;
    if (hasInlineOptions && options && options.length > 0) {
      if (schemaDefault && options.includes(schemaDefault)) {
        defaultValue = schemaDefault;
      } else {
        defaultValue = options[0];
      }
    } else if (parsed.defaultValue && parsed.defaultValue.length > 0) {
      defaultValue = parsed.defaultValue;
    } else if (schemaDefault && schemaDefault.length > 0) {
      defaultValue = schemaDefault;
    } else if (options && options.length > 0) {
      defaultValue = options[0];
    }

    let type: VariableType = DEFAULT_VARIABLE_TYPE;
    if (options && options.length > 0) {
      type = SELECT_VARIABLE_TYPE;
    } else if (schema?.type) {
      type = schema.type;
    }

    let required = false;
    if (!isSystem && schema?.required === true) {
      required = true;
    }

    const label = schema?.label?.trim();
    const resolved: ResolvedPromptVariable = {
      name: parsed.name,
      type,
      required,
      isSystem,
      fullMatch: parsed.fullMatch,
    };
    if (label && label.length > 0) {
      resolved.label = label;
    }
    if (defaultValue !== undefined) {
      resolved.defaultValue = defaultValue;
    }
    if (options && options.length > 0) {
      resolved.options = options;
    }

    resolvedList.push(resolved);
  }

  return resolvedList;
}

/**
 * 检查模板文本是否包含至少一个非系统用户变量。
 *
 * @param text - Prompt 模板文本
 * @returns 包含用户自定义变量时返回 `true`；仅含系统变量或无变量时返回 `false`
 * @throws {never} 本函数不抛出异常
 */
export function hasUserDefinedPromptVariables(text: string): boolean {
  const parsed = parsePromptVariables(text);
  for (const variable of parsed) {
    if (!isSystemVariableName(variable.name)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查模板文本是否包含至少一个内置系统变量。
 *
 * @param text - Prompt 模板文本
 * @returns 包含任意系统变量时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function hasSystemPromptVariables(text: string): boolean {
  const parsed = parsePromptVariables(text);
  for (const variable of parsed) {
    if (isSystemVariableName(variable.name)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查模板文本是否引用了 `{{CLIPBOARD}}` 动态剪贴板系统变量。
 *
 * 桌面端据此按需触发剪贴板读取，避免普通无剪贴板变量的模板产生多余权限或 IPC 开销。
 *
 * @param text - Prompt 模板文本
 * @returns 引用 `CLIPBOARD` 系统变量时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function usesClipboardPromptVariable(text: string): boolean {
  const parsed = parsePromptVariables(text);
  for (const variable of parsed) {
    if (variable.name === CLIPBOARD_SYSTEM_VARIABLE) {
      return true;
    }
  }
  return false;
}

/**
 * 校验必填变量是否均已提供非空值（支持校验表单输入或结合默认值的有效取值）。
 *
 * @param resolvedVariables - 合并后的变量定义列表
 * @param values - 用户提供的变量值映射
 * @param allowDefaultFallback - 是否允许默认值满足必填校验（CLI 传 `true`，弹窗传 `false` 以便用户清空后能触发拦截）
 * @returns 未满足必填要求的变量名列表（按声明顺序）
 * @throws {never} 本函数为纯校验，不抛出异常
 */
/**
 * 基于已按变量名合并的定义清单与用户输入映射，计算每个非系统变量的最终有效取值映射。
 *
 * 校验与渲染共用本函数作为唯一真相源，保证桌面端与 CLI 在同名多占位符、
 * 结构化必填 select 选项首项回退及结构化显式默认值覆盖内联首项等场景下 100% 同口径。
 *
 * @param resolvedVariables - 按变量名合并后的变量定义列表
 * @param values - 用户显式传入的变量键值映射
 * @param options - 默认值回退与空串判定策略
 * @returns 变量名到最终有效字符串取值的映射表
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function resolveEffectivePromptVariableValues(
  resolvedVariables: readonly ResolvedPromptVariable[],
  values: Record<string, string>,
  options: {
    allowDefaultFallback?: boolean;
    treatEmptyValueAsUnset?: boolean;
  } = {},
): Map<string, string> {
  const allowDefaultFallback = options.allowDefaultFallback !== false;
  const treatEmptyValueAsUnset = options.treatEmptyValueAsUnset !== false;
  const effectiveMap = new Map<string, string>();

  for (const variable of resolvedVariables) {
    if (variable.isSystem) {
      continue;
    }

    const hasExplicitValue = Object.prototype.hasOwnProperty.call(
      values,
      variable.name,
    );
    let explicitValue: string | undefined;
    if (hasExplicitValue) {
      explicitValue = values[variable.name];
    }

    if (hasExplicitValue && explicitValue !== undefined) {
      if (!treatEmptyValueAsUnset || explicitValue.length > 0) {
        effectiveMap.set(variable.name, explicitValue);
        continue;
      }
    }

    if (
      allowDefaultFallback &&
      variable.defaultValue !== undefined &&
      variable.defaultValue.length > 0
    ) {
      effectiveMap.set(variable.name, variable.defaultValue);
    }
  }

  return effectiveMap;
}

/**
 * 校验必填变量是否均已提供非空值（与渲染层共用变量名合并后的最终有效值映射）。
 *
 * @param resolvedVariables - 合并后的变量定义列表
 * @param values - 用户提供的变量值映射
 * @param allowDefaultFallback - 是否允许合并后的默认值满足必填校验（CLI 传 `true`，弹窗传 `false` 以便清空后触发拦截）
 * @returns 未满足必填要求的变量名列表（按声明顺序）
 * @throws {never} 本函数为纯校验，不抛出异常
 */
export function validateRequiredPromptVariables(
  resolvedVariables: readonly ResolvedPromptVariable[],
  values: Record<string, string>,
  allowDefaultFallback = false,
): string[] {
  const effectiveValues = resolveEffectivePromptVariableValues(
    resolvedVariables,
    values,
    {
      allowDefaultFallback,
      treatEmptyValueAsUnset: false,
    },
  );
  const missingNames: string[] = [];

  for (const variable of resolvedVariables) {
    if (variable.isSystem || !variable.required) {
      continue;
    }

    const effective = effectiveValues.get(variable.name);
    if (effective !== undefined && effective.trim().length > 0) {
      continue;
    }

    missingNames.push(variable.name);
  }

  return missingNames;
}

/**
 * 解析未命中用户值和默认值时的兜底展示文本。
 *
 * @param name - 规范化变量名
 * @param behavior - 兜底策略
 * @returns 替换结果文本
 * @throws {never} 本函数不抛出异常
 */
function formatUnresolvedVariable(
  name: string,
  behavior: UnresolvedVariableBehavior,
): string {
  if (behavior === "name") {
    return name;
  }
  if (behavior === "empty") {
    return "";
  }
  return `{{${name}}}`;
}

/**
 * 按统一变量引擎规则渲染 Prompt 模板文本。
 *
 * 优先级：
 * 1. 系统变量（`includeSystemVariables !== false`）：显式覆写值 > 运行时系统求值（含 `CLIPBOARD`）> 占位符默认值 > `""`；
 * 2. 用户变量：显式输入值 > 占位符内联默认值/首选项 > `Variable.defaultValue` > `unresolvedBehavior` 兜底。
 *
 * @param text - 原始 Prompt 模板文本
 * @param options - 渲染参数、变量定义与系统上下文
 * @returns 渲染完成后的最终文本
 * @throws {never} 本函数为纯字符串替换，不抛出异常
 */
export function renderPromptTemplate(
  text: string,
  options: RenderPromptTemplateOptions = {},
): string {
  const values = options.values ?? {};
  const includeSystemVariables = options.includeSystemVariables !== false;
  const unresolvedBehavior = options.unresolvedBehavior ?? "placeholder";
  const treatEmptyValueAsUnset = options.treatEmptyValueAsUnset !== false;
  const resolvedDefinitions = resolvePromptVariableDefinitions(
    text,
    options.definitions,
  );
  const effectiveValues = resolveEffectivePromptVariableValues(
    resolvedDefinitions,
    values,
    {
      allowDefaultFallback: true,
      treatEmptyValueAsUnset,
    },
  );
  let systemValues: Record<SystemVariableName, string> | null = null;

  return text.replace(
    PROMPT_PLACEHOLDER_PATTERN,
    (fullMatch: string, rawInner: string): string => {
      const parsed = parsePlaceholderExpression(rawInner);
      if (!parsed) {
        return fullMatch;
      }

      const name = parsed.name;
      const hasExplicitValue = Object.prototype.hasOwnProperty.call(
        values,
        name,
      );
      let explicitValue: string | undefined;
      if (hasExplicitValue) {
        explicitValue = values[name];
      }

      if (includeSystemVariables && isSystemVariableName(name)) {
        if (hasExplicitValue && explicitValue !== undefined) {
          return explicitValue;
        }
        if (systemValues === null) {
          systemValues = resolveSystemVariables(options.systemContext);
        }
        const evaluated = systemValues[name];
        if (evaluated.length > 0) {
          return evaluated;
        }
        if (parsed.defaultValue && parsed.defaultValue.length > 0) {
          return parsed.defaultValue;
        }
        return "";
      }

      const effectiveValue = effectiveValues.get(name);
      if (effectiveValue !== undefined) {
        return effectiveValue;
      }

      return formatUnresolvedVariable(name, unresolvedBehavior);
    },
  );
}
