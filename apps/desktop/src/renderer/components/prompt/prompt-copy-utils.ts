import type { Prompt } from "@prompthub/shared/types";
import {
  hasSystemPromptVariables,
  hasUserDefinedPromptVariables as hasSharedUserDefinedPromptVariables,
  renderPromptTemplate,
  usesClipboardPromptVariable,
  type SystemVariableContext,
} from "@prompthub/shared/utils/prompt-variables";
import {
  copyTextToClipboard,
  readTextFromClipboard,
} from "../../utils/clipboard";

export { copyTextToClipboard, readTextFromClipboard };

export interface ResolvedPromptContent {
  systemPrompt?: string;
  userPrompt: string;
}

/**
 * 按当前展示语言解析 Prompt 的系统与用户提示词文本，英文缺失时自动回退主语言。
 *
 * @param prompt - 完整 Prompt 对象
 * @param showEnglish - 是否优先使用英文版本
 * @returns 解析后的系统与用户提示词内容
 * @throws {never} 本函数不抛出异常
 */
export function resolvePromptContentByLanguage(
  prompt: Prompt,
  showEnglish: boolean,
): ResolvedPromptContent {
  if (showEnglish) {
    return {
      systemPrompt: prompt.systemPromptEn || prompt.systemPrompt || undefined,
      userPrompt: prompt.userPromptEn || prompt.userPrompt,
    };
  }

  return {
    systemPrompt: prompt.systemPrompt || undefined,
    userPrompt: prompt.userPrompt,
  };
}

/**
 * 判断模板是否包含除 8 个内置系统变量（含 `CLIPBOARD`）之外的用户自定义变量。
 *
 * @param systemPrompt - 可选系统提示词
 * @param userPrompt - 可选用户提示词
 * @returns 若存在至少一个用户变量则返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function hasUserDefinedPromptVariables(
  systemPrompt?: string,
  userPrompt?: string,
): boolean {
  const combined = `${systemPrompt || ""}\n${userPrompt || ""}`;
  return hasSharedUserDefinedPromptVariables(combined);
}

/**
 * 生成快捷复制最终文本，仅使用用户提示词并在包含系统变量时按统一引擎同步展开。
 *
 * @param content - 已按语言解析的 Prompt 内容
 * @param systemContext - 可选系统变量上下文（时间与剪贴板文本）
 * @returns 可直接写入剪贴板的纯文本
 * @throws {never} 本函数不抛出异常
 */
export function buildPromptCopyText(
  { userPrompt }: ResolvedPromptContent,
  systemContext?: SystemVariableContext,
): string {
  if (!hasSystemPromptVariables(userPrompt)) {
    return userPrompt;
  }

  return renderPromptTemplate(userPrompt, {
    systemContext,
    includeSystemVariables: true,
    unresolvedBehavior: "placeholder",
  });
}

/**
 * 异步解析快捷复制文本：当模板引用 `{{CLIPBOARD}}` 且调用方未显式传入剪贴板文本时，
 * 自动通过 Electron 剪贴板通道读取当前内容并完成系统变量求值。
 *
 * @param content - 已按语言解析的 Prompt 内容
 * @param systemContext - 可选系统变量上下文
 * @returns 展开全部系统变量后的最终复制文本
 * @throws {never} 剪贴板读取失败时安全回退为空串，不抛出异常
 */
export async function resolvePromptCopyText(
  content: ResolvedPromptContent,
  systemContext?: SystemVariableContext,
): Promise<string> {
  if (!hasSystemPromptVariables(content.userPrompt)) {
    return content.userPrompt;
  }

  let effectiveContext: SystemVariableContext | undefined = systemContext;
  if (
    usesClipboardPromptVariable(content.userPrompt) &&
    systemContext?.clipboardText === undefined
  ) {
    const clipboardText = await readTextFromClipboard();
    effectiveContext = {
      ...systemContext,
      clipboardText,
    };
  }

  return buildPromptCopyText(content, effectiveContext);
}
