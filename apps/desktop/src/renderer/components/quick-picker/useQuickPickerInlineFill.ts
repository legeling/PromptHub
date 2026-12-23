import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Prompt } from "@prompthub/shared/types";
import {
  CLIPBOARD_SYSTEM_VARIABLE,
  renderPromptTemplate,
  validateRequiredPromptVariables,
  type ResolvedPromptVariable,
} from "@prompthub/shared/utils/prompt-variables";
import { readTextFromClipboard } from "../../utils/clipboard";
import {
  loadPromptVariableCache,
  savePromptVariableCache,
} from "../../services/prompt-variable-cache";
import {
  buildQuickPickerInitialValues,
  buildQuickPickerVariableSignature,
  resolveQuickPickerCopyPlan,
} from "./quick-picker-utils";

/**
 * 安全读取本地变量填槽历史，读取失败时返回空对象。
 *
 * @param promptId - Prompt 唯一标识
 * @returns 变量名到历史值的映射
 * @throws {never} 本地存储异常在内部收敛
 */
function safeLoadHistory(promptId: string): Record<string, string> {
  try {
    return loadPromptVariableCache(promptId);
  } catch {
    return {};
  }
}

/**
 * 安全写入用户变量填槽历史（不含临时剪贴板系统变量）。
 *
 * @param promptId - Prompt 唯一标识
 * @param values - 用户变量值映射
 * @throws {never} 本地存储写入失败时静默忽略，不阻断复制
 */
function safeSaveHistory(
  promptId: string,
  values: Record<string, string>,
): void {
  try {
    savePromptVariableCache(promptId, values);
  } catch {
    // 忽略本地存储空间受限异常
  }
}

/**
 * 管理 Quick Picker 行内变量填槽表单状态、剪贴板异步竞态代次隔离、
 * 稳定内容签名初始化守卫以及统一变量引擎校验与渲染。
 *
 * @param options - 目标 Prompt、会话序号及返回/提交回调
 * @returns 行内填槽表单状态与交互方法
 * @throws {never} 异步读取异常在内部收敛
 */
export function useQuickPickerInlineFill(options: {
  prompt: Prompt;
  sessionNonce: number;
  onBack: () => void;
  onSubmitCopy: (prompt: Prompt, renderedText: string) => Promise<void> | void;
}) {
  const { prompt, sessionNonce, onBack, onSubmitCopy } = options;

  const [values, setValues] = useState<Record<string, string>>({});
  const [clipboardValue, setClipboardValue] = useState("");
  const [isClipboardLoading, setIsClipboardLoading] = useState(false);
  const [syncedClipboardKey, setSyncedClipboardKey] = useState("");
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [openDropdownName, setOpenDropdownName] = useState<string | null>(null);
  const [isComposing, setIsComposing] = useState(false);

  const isMountedRef = useRef(true);
  const clipboardRequestSeqRef = useRef(0);
  const formContainerRef = useRef<HTMLDivElement>(null);

  const copyPlan = useMemo(() => {
    return resolveQuickPickerCopyPlan(prompt);
  }, [prompt]);

  const { resolvedVariables, userVariables, hasClipboardVariable } = copyPlan;

  const variablesSignature = useMemo(() => {
    return buildQuickPickerVariableSignature(
      prompt.userPrompt,
      resolvedVariables,
    );
  }, [prompt.userPrompt, resolvedVariables]);

  const userVariablesRef =
    useRef<readonly ResolvedPromptVariable[]>(userVariables);
  userVariablesRef.current = userVariables;

  const clipboardSessionKey = `${prompt.id}:${sessionNonce}:${String(hasClipboardVariable)}:${variablesSignature}`;
  const isClipboardSynced = syncedClipboardKey === clipboardSessionKey;
  const isClipboardPending =
    hasClipboardVariable && (!isClipboardSynced || isClipboardLoading);

  let activeClipboardValue = "";
  if (hasClipboardVariable && isClipboardSynced) {
    activeClipboardValue = clipboardValue;
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clipboardRequestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    clipboardRequestSeqRef.current += 1;
    const requestSeq = clipboardRequestSeqRef.current;

    const history = safeLoadHistory(prompt.id);
    setValues(buildQuickPickerInitialValues(userVariablesRef.current, history));
    setValidationAttempted(false);
    setOpenDropdownName(null);
    setIsComposing(false);
    setClipboardValue("");
    setSyncedClipboardKey(clipboardSessionKey);

    if (!hasClipboardVariable) {
      setIsClipboardLoading(false);
      return;
    }

    setIsClipboardLoading(true);
    void readTextFromClipboard().then((text) => {
      if (
        !isMountedRef.current ||
        clipboardRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      setClipboardValue(text);
      setIsClipboardLoading(false);
    });
  }, [clipboardSessionKey, hasClipboardVariable, prompt.id]);

  useEffect(() => {
    const container = formContainerRef.current;
    if (!container) {
      return;
    }
    const firstControl = container.querySelector<HTMLElement>(
      "input, textarea, button[role='radio'], button[aria-haspopup='listbox']",
    );
    firstControl?.focus();
  }, [clipboardSessionKey]);

  const missingRequiredNames = useMemo(() => {
    return validateRequiredPromptVariables(userVariables, values, false);
  }, [userVariables, values]);

  const missingRequiredSet = useMemo(() => {
    return new Set(missingRequiredNames);
  }, [missingRequiredNames]);

  const buildRenderValues = useCallback((): Record<string, string> => {
    const nextValues: Record<string, string> = {};

    for (const variable of userVariables) {
      const rawValue = values[variable.name] ?? "";
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) {
        nextValues[variable.name] = rawValue;
      } else if (!variable.required) {
        nextValues[variable.name] = variable.name;
      } else {
        nextValues[variable.name] = "";
      }
    }

    if (hasClipboardVariable) {
      nextValues[CLIPBOARD_SYSTEM_VARIABLE] = activeClipboardValue;
    }

    return nextValues;
  }, [activeClipboardValue, hasClipboardVariable, userVariables, values]);

  const renderedPreview = useMemo(() => {
    return renderPromptTemplate(prompt.userPrompt, {
      values: buildRenderValues(),
      definitions: prompt.variables,
      systemContext: {
        now: new Date(),
        clipboardText: activeClipboardValue,
      },
      includeSystemVariables: true,
      unresolvedBehavior: "placeholder",
      treatEmptyValueAsUnset: true,
    });
  }, [
    activeClipboardValue,
    buildRenderValues,
    prompt.userPrompt,
    prompt.variables,
  ]);

  const handleClipboardEdit = (nextValue: string): void => {
    // 手动编辑或清空剪贴板框立即递增代次号，阻断迟到旧响应覆盖用户输入
    clipboardRequestSeqRef.current += 1;
    setSyncedClipboardKey(clipboardSessionKey);
    setIsClipboardLoading(false);
    setClipboardValue(nextValue);
  };

  const handleRefreshClipboard = async (): Promise<void> => {
    clipboardRequestSeqRef.current += 1;
    const requestSeq = clipboardRequestSeqRef.current;
    setSyncedClipboardKey(clipboardSessionKey);
    setIsClipboardLoading(true);
    const text = await readTextFromClipboard();
    if (
      !isMountedRef.current ||
      clipboardRequestSeqRef.current !== requestSeq
    ) {
      return;
    }
    setClipboardValue(text);
    setIsClipboardLoading(false);
  };

  const handleUpdateValue = (name: string, nextValue: string): void => {
    setValues((previous) => ({
      ...previous,
      [name]: nextValue,
    }));
  };

  const handleToggleDropdown = (name: string): void => {
    if (openDropdownName === name) {
      setOpenDropdownName(null);
      return;
    }
    setOpenDropdownName(name);
  };

  const handleBackClick = useCallback((): void => {
    clipboardRequestSeqRef.current += 1;
    setClipboardValue("");
    setSyncedClipboardKey("");
    setIsClipboardLoading(false);
    onBack();
  }, [onBack]);

  const handleConfirm = useCallback(async (): Promise<void> => {
    if (isClipboardPending) {
      return;
    }

    if (missingRequiredNames.length > 0) {
      setValidationAttempted(true);
      const firstMissing = missingRequiredNames[0];
      const target = formContainerRef.current?.querySelector<HTMLElement>(
        `[data-var-name="${firstMissing}"]`,
      );
      target?.focus();
      return;
    }

    safeSaveHistory(prompt.id, values);

    const finalRendered = renderPromptTemplate(prompt.userPrompt, {
      values: buildRenderValues(),
      definitions: prompt.variables,
      systemContext: {
        now: new Date(),
        clipboardText: activeClipboardValue,
      },
      includeSystemVariables: true,
      unresolvedBehavior: "placeholder",
      treatEmptyValueAsUnset: true,
    });

    await onSubmitCopy(prompt, finalRendered);
  }, [
    activeClipboardValue,
    buildRenderValues,
    isClipboardPending,
    missingRequiredNames,
    onSubmitCopy,
    prompt,
    values,
  ]);

  return {
    values,
    userVariables,
    hasClipboardVariable,
    activeClipboardValue,
    isClipboardPending,
    validationAttempted,
    missingRequiredSet,
    openDropdownName,
    isComposing,
    renderedPreview,
    formContainerRef,
    setIsComposing,
    setOpenDropdownName,
    handleClipboardEdit,
    handleRefreshClipboard,
    handleUpdateValue,
    handleToggleDropdown,
    handleBackClick,
    handleConfirm,
  };
}
