import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import {
  CLIPBOARD_SYSTEM_VARIABLE,
  resolvePromptVariableDefinitions,
  type ResolvedPromptVariable,
} from "@prompthub/shared/utils/prompt-variables";
import { filterVisiblePrompts } from "../../services/prompt-filter";
import { getShortcutKey } from "../../services/shortcut-key";

export const QUICK_PICKER_WINDOW_PARAM_KEY = "window";
export const QUICK_PICKER_WINDOW_PARAM_VALUE = "quick-picker";
export const DEFAULT_QUICK_PICKER_SHORTCUT = "Alt+Shift+Space";
export const DEFAULT_QUICK_PICKER_SHORTCUT_MODE = "global" as const;
export const QUICK_PICKER_SLOT_LIMIT = 10;
export const QUICK_PICKER_VISIBLE_EDGE_MARGIN_PX = 8;
export const QUICK_PICKER_INLINE_OPTION_LIMIT = 5;
export const IME_COMPOSITION_KEY_CODE = 229;

const ZERO_DIGIT_SLOT_INDEX = 9;
const REGEXP_SPECIAL_CHARS_PATTERN = /[.*+?^${}()|[\]\\]/g;
const WHITESPACE_SPLIT_PATTERN = /\s+/;
const TEMPLATE_TOKEN_PATTERN = /(\{\{[^{}]+\}\})/g;
const DIGIT_CODE_PATTERN = /^Digit([0-9])$/;
const DIGIT_KEY_PATTERN = /^([0-9])$/;

export interface QuickPickerCopyPlan {
  resolvedVariables: ResolvedPromptVariable[];
  userVariables: ResolvedPromptVariable[];
  hasClipboardVariable: boolean;
  needsInlineFill: boolean;
}

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

export interface TemplateTokenSegment {
  text: string;
  isToken: boolean;
}

/**
 * 判断当前渲染窗口 URL 查询参数是否为独立 Quick Picker 浮窗模式（`?window=quick-picker`）。
 *
 * @param search - `window.location.search` 字符串
 * @returns 若命中 Quick Picker 独立窗口参数则返回 `true`
 * @throws {never} URLSearchParams 解析不抛出异常
 */
export function isQuickPickerWindowSearch(search: string): boolean {
  const params = new URLSearchParams(search);
  return (
    params.get(QUICK_PICKER_WINDOW_PARAM_KEY) ===
    QUICK_PICKER_WINDOW_PARAM_VALUE
  );
}

/**
 * 判断当前运行平台是否为 macOS，用于决定快捷键展示符号（`⌘` vs `Ctrl`）与修饰键判定。
 *
 * @returns macOS 平台返回 `true`，其余平台返回 `false`
 * @throws {never} 宿主无 `navigator` 对象时安全返回 `false`
 */
export function detectIsMacPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }

  const platform = (navigator.platform || "").toLowerCase();
  if (platform.includes("mac")) {
    return true;
  }

  return (navigator.userAgent || "").toLowerCase().includes("mac");
}

/**
 * 判断当前键盘事件是否处于输入法合成期（IME composing），防止中文/日文选词误触快捷键。
 *
 * @param event - 键盘事件对象（含可选 `isComposing`、`keyCode` 与 `nativeEvent`）
 * @param localComposing - 组件维护的 `compositionstart/end` 状态标记
 * @returns 处于输入法合成期时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function isImeComposingEvent(
  event: {
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
  },
  localComposing: boolean,
): boolean {
  if (localComposing) {
    return true;
  }

  if (event.isComposing === true || event.nativeEvent?.isComposing === true) {
    return true;
  }

  return (
    event.keyCode === IME_COMPOSITION_KEY_CODE ||
    event.nativeEvent?.keyCode === IME_COMPOSITION_KEY_CODE
  );
}

/**
 * 将语言代码归一化为应用支持的 7 语种标识，用于切换前严格判等、跳过同语言重复切换。
 *
 * @param lang - 原始语言代码（如 `"zh-CN"`、`"zh-TW"`、`"en-US"`）
 * @returns 规范化语言标识；空串返回空串
 * @throws {never} 本函数不抛出异常
 */
export function normalizeQuickPickerLanguage(lang: string): string {
  const trimmed = lang.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (
    trimmed === "en" ||
    trimmed === "zh" ||
    trimmed === "zh-TW" ||
    trimmed === "ja" ||
    trimmed === "es" ||
    trimmed === "de" ||
    trimmed === "fr"
  ) {
    return trimmed;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "zh-tw" || lower === "zh-hant") {
    return "zh-TW";
  }
  if (lower.startsWith("zh")) {
    return "zh";
  }
  if (lower.startsWith("ja")) {
    return "ja";
  }
  if (lower.startsWith("es")) {
    return "es";
  }
  if (lower.startsWith("de")) {
    return "de";
  }
  if (lower.startsWith("fr")) {
    return "fr";
  }
  return "en";
}

/**
 * 判断键盘事件是否精确匹配 Quick Picker 当前配置的应用内（`local`）快捷键。
 *
 * 复用主应用的 `getShortcutKey` 键名归一化规则，空快捷键或单独修饰键始终返回 `false`。
 *
 * @param event - 键盘按下事件
 * @param accelerator - 当前配置的快捷键组合串（如 `"Alt+Shift+Space"`；空串表示已清空）
 * @param isMac - 当前运行平台是否为 macOS
 * @returns 精确匹配返回 `true`，否则返回 `false`
 * @throws {never} 本函数不抛出异常
 */
export function matchesLocalQuickPickerShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
  >,
  accelerator: string,
  isMac: boolean,
): boolean {
  const target = accelerator.trim();
  if (target.length === 0) {
    return false;
  }

  let key = getShortcutKey(event);
  if (event.code === "Space") {
    key = "Space";
  }
  if (
    key === "CONTROL" ||
    key === "ALT" ||
    key === "SHIFT" ||
    key === "META" ||
    key.length === 0
  ) {
    return false;
  }

  const parts: string[] = [];
  if ((isMac && event.metaKey) || (!isMac && event.ctrlKey)) {
    parts.push("CommandOrControl");
  }
  if (isMac && event.ctrlKey) {
    parts.push("Control");
  }
  if (!isMac && event.metaKey) {
    parts.push("Meta");
  }
  if (event.altKey) {
    parts.push("Alt");
  }
  if (event.shiftKey) {
    parts.push("Shift");
  }
  parts.push(key);

  return parts.join("+") === target;
}

/**
 * 将 `Digit1`–`Digit9` / `Digit0`（或数字键 `key`）映射为视口前 10 条槽位下标（`0`–`9`）。
 *
 * @param code - 键盘物理键位 `KeyboardEvent.code`
 * @param key - 键盘字符 `KeyboardEvent.key`（用于兼容部分无 `code` 的合成事件）
 * @returns 对应槽位索引 `0`–`9`；非数字键返回 `null`
 * @throws {never} 本函数不抛出异常
 */
export function mapDigitCodeToSlotIndex(
  code: string,
  key = "",
): number | null {
  let digitMatch = DIGIT_CODE_PATTERN.exec(code);
  if (!digitMatch) {
    digitMatch = DIGIT_KEY_PATTERN.exec(key);
  }
  if (!digitMatch) {
    return null;
  }

  const digit = Number(digitMatch[1]);
  if (digit === 0) {
    return ZERO_DIGIT_SLOT_INDEX;
  }

  return digit - 1;
}

/**
 * 生成修饰键按住时条目右侧叠加的角标文本（如 macOS `⌘1`..`⌘0`，非 macOS `Ctrl1`..`Ctrl0`）。
 *
 * @param slotIndex - 当前视口内槽位下标（`0`–`9`）
 * @param isMac - 是否为 macOS 平台
 * @returns 槽位角标文本
 * @throws {never} 本函数不抛出异常
 */
export function formatSlotBadgeLabel(
  slotIndex: number,
  isMac: boolean,
): string {
  let digitText = String(slotIndex + 1);
  if (slotIndex === ZERO_DIGIT_SLOT_INDEX) {
    digitText = "0";
  }

  if (isMac) {
    return `⌘${digitText}`;
  }

  return `Ctrl${digitText}`;
}

/**
 * 过滤并排序 Quick Picker 可见 Prompt 列表。
 *
 * 安全与排序契约：
 * - 始终以未解锁私密状态（`unlockedFolderIds: empty`）与默认全部视图（`includeHiddenFolders: false`）
 *   调用 `filterVisiblePrompts`，严格过滤私密目录及其后代、以及 `hideInAll` 目录及其后代，零泄露；
 * - 搜索词非空时复用 `prompt-filter.ts` 归一化（Unicode NFC、小写与希腊语词尾 Sigma 折叠）及相关性排序；
 * - 搜索词为空时按「置顶优先 → 使用次数降序 → 最近更新降序 → 标题字典序」稳定排序。
 *
 * @param options - 摘要列表、文件夹列表、搜索词与异步全文命中 ID 集合
 * @returns 过滤并排序后的可见 Prompt 摘要数组
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function filterAndSortQuickPickerPrompts(options: {
  prompts: PromptSummary[];
  folders: Folder[];
  searchQuery: string;
  fullTextMatchedIds?: ReadonlySet<string>;
}): PromptSummary[] {
  const visible = filterVisiblePrompts({
    prompts: options.prompts,
    selectedFolderId: null,
    folders: options.folders,
    unlockedFolderIds: new Set<string>(),
    includeHiddenFolders: false,
    searchQuery: options.searchQuery,
    filterTags: [],
    promptTypeFilter: "all",
    fullTextMatchedIds: options.fullTextMatchedIds,
  });

  if (options.searchQuery.trim().length > 0) {
    return visible;
  }

  return [...visible].sort((left, right) => {
    if (left.isPinned && !right.isPinned) {
      return -1;
    }
    if (!left.isPinned && right.isPinned) {
      return 1;
    }

    const leftUsage = left.usageCount || 0;
    const rightUsage = right.usageCount || 0;
    if (rightUsage !== leftUsage) {
      return rightUsage - leftUsage;
    }

    const leftTime = new Date(left.updatedAt).getTime();
    const rightTime = new Date(right.updatedAt).getTime();
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
      if (rightTime !== leftTime) {
        return rightTime - leftTime;
      }
    }

    return left.title.localeCompare(right.title);
  });
}

/**
 * 基于列表滚动容器的实时几何位置计算当前视口前 10 条可见 Prompt ID 顺序。
 *
 * 当容器在无布局测试环境（如 JSDOM）中高度为 0 时，自动按排序结果前 10 条回退，
 * 确保组件测试与真实浏览器滚动都能得到一致的 `1–9/0` 映射。
 *
 * @param container - 列表滚动容器 DOM 节点
 * @param fallbackOrderedIds - 当前列表完整排序后的 Prompt ID 数组
 * @returns 当前视口前最多 10 条 Prompt ID
 * @throws {never} 本函数不抛出异常
 */
export function computeVisibleSlotIds(
  container: HTMLElement | null,
  fallbackOrderedIds: readonly string[],
): string[] {
  if (!container) {
    return fallbackOrderedIds.slice(0, QUICK_PICKER_SLOT_LIMIT);
  }

  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) {
    return fallbackOrderedIds.slice(0, QUICK_PICKER_SLOT_LIMIT);
  }

  const itemNodes = container.querySelectorAll<HTMLElement>(
    "[data-quick-picker-id]",
  );
  const slotIds: string[] = [];

  for (const node of itemNodes) {
    if (slotIds.length >= QUICK_PICKER_SLOT_LIMIT) {
      break;
    }
    const itemRect = node.getBoundingClientRect();
    const isVisibleInViewport =
      itemRect.bottom >
        containerRect.top + QUICK_PICKER_VISIBLE_EDGE_MARGIN_PX &&
      itemRect.top < containerRect.bottom - QUICK_PICKER_VISIBLE_EDGE_MARGIN_PX;
    if (!isVisibleInViewport) {
      continue;
    }

    const promptId = node.getAttribute("data-quick-picker-id");
    if (promptId && promptId.length > 0) {
      slotIds.push(promptId);
    }
  }

  return slotIds;
}

/**
 * 直接复用共享变量引擎分析单条 Prompt 的复制计划：区分系统变量直出与行内填槽。
 *
 * @param prompt - 完整 Prompt 记录
 * @returns 变量定义清单、用户变量列表、是否含剪贴板变量及是否需进入行内填槽
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function resolveQuickPickerCopyPlan(
  prompt: Prompt,
): QuickPickerCopyPlan {
  const resolvedVariables = resolvePromptVariableDefinitions(
    prompt.userPrompt,
    prompt.variables,
  );
  const userVariables: ResolvedPromptVariable[] = [];
  let hasClipboardVariable = false;

  for (const variable of resolvedVariables) {
    if (variable.isSystem) {
      if (variable.name === CLIPBOARD_SYSTEM_VARIABLE) {
        hasClipboardVariable = true;
      }
      continue;
    }
    userVariables.push(variable);
  }

  return {
    resolvedVariables,
    userVariables,
    hasClipboardVariable,
    needsInlineFill: userVariables.length > 0,
  };
}

/**
 * 为模板正文与合并后的变量定义列表生成稳定内容签名，
 * 防止父组件无关重渲染（如列表刷新或状态回写）误重置行内填槽表单或二次触发剪贴板读取。
 *
 * @param template - Prompt 用户提示词模板文本
 * @param resolvedVariables - 合并后的变量定义数组
 * @returns 稳定内容签名字符串
 * @throws {never} 本函数不抛出异常
 */
export function buildQuickPickerVariableSignature(
  template: string,
  resolvedVariables: readonly ResolvedPromptVariable[],
): string {
  return JSON.stringify({
    template,
    variables: resolvedVariables.map((variable) => ({
      name: variable.name,
      label: variable.label ?? null,
      type: variable.type,
      defaultValue: variable.defaultValue ?? null,
      options: variable.options ?? null,
      required: variable.required,
      isSystem: variable.isSystem,
      fullMatch: variable.fullMatch ?? null,
    })),
  });
}

/**
 * 按「有效历史值 > 默认值 > 选项首项 > 空串」优先级计算行内变量填槽初始值映射。
 *
 * @param userVariables - 非系统用户变量定义列表
 * @param history - 本地缓存的历史填值
 * @returns 初始表单键值映射
 * @throws {never} 本函数不抛出异常
 */
export function buildQuickPickerInitialValues(
  userVariables: readonly ResolvedPromptVariable[],
  history: Record<string, string>,
): Record<string, string> {
  const initialValues: Record<string, string> = {};

  for (const variable of userVariables) {
    const historical = history[variable.name];
    const hasOptions = Boolean(variable.options && variable.options.length > 0);
    let value = "";

    if (historical && historical.length > 0) {
      if (!hasOptions || variable.options?.includes(historical)) {
        value = historical;
      }
    }

    if (value.length === 0 && variable.defaultValue) {
      value = variable.defaultValue;
    }

    if (
      value.length === 0 &&
      variable.options &&
      variable.options.length > 0
    ) {
      value = variable.options[0];
    }

    initialValues[variable.name] = value;
  }

  return initialValues;
}

/**
 * 将文本按当前搜索关键词切分为普通与高亮片段，供安全 React 节点渲染。
 *
 * @param text - 待展示文本
 * @param query - 当前搜索词
 * @returns 切分后的片段数组
 * @throws {never} 关键词正则特殊字符已转义，不抛出异常
 */
export function splitHighlightSegments(
  text: string,
  query: string,
): HighlightSegment[] {
  const trimmed = query.trim();
  if (trimmed.length === 0 || text.length === 0) {
    return [{ text, highlighted: false }];
  }

  const terms = Array.from(
    new Set(
      trimmed
        .split(WHITESPACE_SPLIT_PATTERN)
        .filter((term) => term.length > 0),
    ),
  ).sort((left, right) => right.length - left.length);

  if (terms.length === 0) {
    return [{ text, highlighted: false }];
  }

  const pattern = terms
    .map((term) => term.replace(REGEXP_SPECIAL_CHARS_PATTERN, "\\$&"))
    .join("|");
  const regex = new RegExp(`(${pattern})`, "gi");
  const parts = text.split(regex);
  const segments: HighlightSegment[] = [];

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.length === 0) {
      continue;
    }
    segments.push({
      text: part,
      highlighted: index % 2 === 1,
    });
  }

  return segments;
}

/**
 * 将 Prompt 正文切分为普通文本与 `{{...}}` 占位符片段，供轻量预览安全高亮。
 *
 * @param body - Prompt 原始正文
 * @returns 切分后的片段数组
 * @throws {never} 本函数不抛出异常
 */
export function splitTemplateTokenSegments(
  body: string,
): TemplateTokenSegment[] {
  if (body.length === 0) {
    return [];
  }

  const parts = body.split(TEMPLATE_TOKEN_PATTERN);
  const segments: TemplateTokenSegment[] = [];

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part.length === 0) {
      continue;
    }
    segments.push({
      text: part,
      isToken: index % 2 === 1,
    });
  }

  return segments;
}
