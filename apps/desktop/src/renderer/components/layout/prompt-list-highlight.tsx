import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import type { PromptSearchExplainSource } from "../../services/prompt-filter";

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

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getHighlightTerms(searchQuery: string): string[] {
  const queryLower = (searchQuery || "").trim().toLowerCase().slice(0, 128);
  if (!queryLower) return [];

  const keywords = queryLower
    .split(/\s+/)
    .filter((keyword) => keyword.length > 0 && keyword.length <= 64);
  const compact = queryLower.replace(/\s+/g, "");
  const terms =
    compact && !keywords.includes(compact) ? [...keywords, compact] : keywords;

  return Array.from(new Set(terms))
    .filter((term) => term.length <= 64)
    .slice(0, 20)
    .sort((left, right) => right.length - left.length);
}

function renderHighlightPart(
  part: string,
  index: number,
  highlightClassName: string,
): ReactNode {
  if (!part) return null;
  if (index % 2 === 1) {
    return (
      <span key={index} className={highlightClassName}>
        {part}
      </span>
    );
  }
  return <span key={index}>{part}</span>;
}

export function renderHighlightedText(
  text: string,
  terms: string[],
  highlightClassName: string,
) {
  if (!text || terms.length === 0) return text;

  const pattern = terms.map(escapeRegExp).join("|");
  if (!pattern) return text;

  const parts = text.split(new RegExp(`(${pattern})`, "gi"));
  if (parts.length <= 1) return text;

  return parts.map((part, index) =>
    renderHighlightPart(part, index, highlightClassName),
  );
}
