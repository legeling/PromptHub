import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import { splitPromptHighlightSegments } from "../../services/prompt-highlight";
import type { PromptSearchExplainSource } from "../../services/prompt-filter";

export { getHighlightTerms } from "../../services/prompt-highlight";

/**
 * 将搜索命中来源枚举映射为当前语言下的简短微标签文案。
 *
 * 使用静态字面量 key 调用 `t(...)`，确保仓内 AST i18n 完整性门禁可准确校验全部 7 语词条。
 *
 * @param source - 非标题搜索命中来源
 * @param t - i18next 翻译函数
 * @returns 面向用户展示的命中来源微标签文案
 * @throws {never} 本函数不主动抛出异常
 */
export function getPromptSearchExplainLabel(
  source: PromptSearchExplainSource,
  t: TFunction,
): string {
  if (source === "content") {
    return t("prompt.searchMatchContent");
  }

  if (source === "tag") {
    return t("prompt.searchMatchTag");
  }

  return t("prompt.searchMatchDescription");
}

const DEFAULT_HIGHLIGHT_CLASS = "bg-primary/15 text-primary rounded px-0.5";

/**
 * 仅为命中的原文添加样式，所有内容都作为文本节点交给 React 转义。
 *
 * @param text - 原始展示内容
 * @param terms - 搜索关键词
 * @param highlightClassName - 命中样式
 * @returns 保留原文字形的内容
 * @throws {RangeError} 搜索位置无法映射回原文时抛出
 */
export function renderHighlightedText(
  text: string,
  terms: string[],
  highlightClassName = DEFAULT_HIGHLIGHT_CLASS,
): ReactNode {
  if (!text || terms.length === 0) {
    return text;
  }

  return splitPromptHighlightSegments(text, terms).map((part, index) => {
    if (!part.highlighted) {
      return part.text;
    }

    return (
      <span key={index} className={highlightClassName}>
        {part.text}
      </span>
    );
  });
}
