import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import type { ReactNode } from "react";
import { Modal, Button, Select } from "../ui";
import type { SelectOption } from "../ui/Select";
import { useToast } from "../ui/Toast";
import { useTranslation } from "react-i18next";
import {
  AlertCircleIcon,
  BracesIcon,
  CheckIcon,
  ClipboardIcon,
  CopyIcon,
  HistoryIcon,
  ImageIcon,
  Loader2Icon,
  PlayIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import type { Variable } from "@prompthub/shared/types";
import {
  CLIPBOARD_SYSTEM_VARIABLE,
  renderPromptTemplate,
  resolvePromptVariableDefinitions,
  validateRequiredPromptVariables,
  type ResolvedPromptVariable,
} from "@prompthub/shared/utils/prompt-variables";
import type { ChatImageAttachment } from "../../services/ai";
import {
  copyTextToClipboard,
  readTextFromClipboard,
} from "./prompt-copy-utils";
import {
  loadPromptVariableCache,
  savePromptVariableCache,
} from "../../services/prompt-variable-cache";
import styles from "./VariableInputModal.module.css";

type ModalMode = "copy" | "aiTest";

export type OutputFormatType = "text" | "json_object" | "json_schema";
export interface OutputFormatConfig {
  type: OutputFormatType;
  jsonSchema?: {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
  };
}

export interface VariableInputImageAttachment extends ChatImageAttachment {
  id: string;
  name: string;
  size: number;
  dataUrl: string;
}

interface VariableInputModalProps {
  isOpen: boolean;
  onClose: () => void;
  promptId: string;
  systemPrompt?: string;
  userPrompt: string;
  variableDefinitions?: Variable[];
  mode?: ModalMode;
  onCopy?: (filledPrompt: string) => void | boolean | Promise<void | boolean>;
  onAiTest?: (
    filledSystemPrompt: string | undefined,
    filledUserPrompt: string,
    outputFormat?: OutputFormatConfig,
    imageAttachments?: VariableInputImageAttachment[],
  ) => void;
  isAiTesting?: boolean;
}

const MAX_AI_TEST_IMAGES = 8;
const MAX_AI_TEST_IMAGE_BYTES = 10 * 1024 * 1024;
const BYTES_PER_KILOBYTE = 1024;
const BYTES_PER_MEGABYTE = BYTES_PER_KILOBYTE * BYTES_PER_KILOBYTE;
const AUTO_GROW_MAX_HEIGHT_PX = 200;
const COPIED_RESET_DELAY_MS = 2000;
const INLINE_PILL_OPTION_LIMIT = 5;
const DEFAULT_JSON_SCHEMA_NAME = "response";

const SUPPORTED_AI_TEST_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

/**
 * 读取指定 Prompt 的历史变量填槽缓存；读取异常时安全返回空对象。
 *
 * @param promptId - Prompt 唯一标识
 * @returns 变量名到历史值的映射
 * @throws {never} 本地缓存异常被内部收敛为空对象
 */
function getVariableHistory(promptId: string): Record<string, string> {
  try {
    return loadPromptVariableCache(promptId);
  } catch {
    return {};
  }
}

/**
 * 持久化指定 Prompt 的用户变量填槽历史（不含临时剪贴板系统变量）。
 *
 * @param promptId - Prompt 唯一标识
 * @param variables - 用户变量值映射
 * @throws {never} 存储写入失败时静默忽略，不阻断复制与测试
 */
function saveVariableHistory(
  promptId: string,
  variables: Record<string, string>,
): void {
  try {
    savePromptVariableCache(promptId, variables);
  } catch {
    // 忽略本地存储空间受限异常
  }
}

/**
 * 格式化图片体积用于附件卡片和超限提示展示。
 *
 * @param bytes - 文件字节数
 * @returns 人类可读的 KB 或 MB 文本
 * @throws {never} 本函数不抛出异常
 */
function formatImageSize(bytes: number): string {
  if (bytes >= BYTES_PER_MEGABYTE) {
    return `${(bytes / BYTES_PER_MEGABYTE).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / BYTES_PER_KILOBYTE))} KB`;
}

/**
 * 自动调整多行文本输入框高度以贴合内容，最高限制为 `AUTO_GROW_MAX_HEIGHT_PX`。
 *
 * @param textarea - 目标 textarea 元素
 * @throws {never} 本函数不抛出异常
 */
function adjustTextareaHeight(textarea: HTMLTextAreaElement): void {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(textarea.scrollHeight, AUTO_GROW_MAX_HEIGHT_PX)}px`;
}

/**
 * 根据合并后的变量定义与本地历史计算弹窗打开时的初始表单值。
 *
 * 优先级：有效历史值 > 默认值 > 下拉选项首项 > 空串。
 * 当变量存在选项列表且历史值已不在当前选项中时，回退到默认值或首选项，避免下拉框显示非法值。
 *
 * @param userVariables - 当前需展示的用户变量定义列表
 * @param history - 本地缓存的历史输入值
 * @returns 初始表单键值映射
 * @throws {never} 本函数不抛出异常
 */
function buildInitialVariableValues(
  userVariables: readonly ResolvedPromptVariable[],
  history: Record<string, string>,
): Record<string, string> {
  const initialVars: Record<string, string> = {};

  for (const variable of userVariables) {
    const historical = history[variable.name];
    const hasOptions = Boolean(variable.options && variable.options.length > 0);
    let initialValue = "";

    if (historical && historical.length > 0) {
      if (!hasOptions || variable.options?.includes(historical)) {
        initialValue = historical;
      }
    }

    if (initialValue.length === 0 && variable.defaultValue) {
      initialValue = variable.defaultValue;
    }

    if (
      initialValue.length === 0 &&
      variable.options &&
      variable.options.length > 0
    ) {
      initialValue = variable.options[0];
    }

    initialVars[variable.name] = initialValue;
  }

  return initialVars;
}

/**
 * 为模板文本与解析后的变量定义列表生成稳定内容签名，
 * 避免父组件重渲染传入结构等价的新数组引用时误触发弹窗表单重置与剪贴板二次读取。
 *
 * @param combinedTemplate - 当前生效的合并模板文本
 * @param resolvedVariables - 解析后的完整变量定义列表
 * @returns 反映模板与变量定义实质内容的稳定签名字符串
 * @throws {never} 本函数仅做纯结构序列化，不抛出异常
 */
function buildResolvedVariablesSignature(
  combinedTemplate: string,
  resolvedVariables: readonly ResolvedPromptVariable[],
): string {
  return JSON.stringify({
    template: combinedTemplate,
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
 * 构建变量输入框占位提示文本，在存在示例默认值时补充示例后缀。
 *
 * @param basePrompt - 基础输入提示文案
 * @param exampleLabel - 示例前缀文案
 * @param defaultValue - 可选默认值
 * @returns 最终 placeholder 文案
 * @throws {never} 本函数不抛出异常
 */
function buildInputPlaceholder(
  basePrompt: string,
  exampleLabel: string,
  defaultValue?: string,
): string {
  if (defaultValue && defaultValue.length > 0) {
    return `${basePrompt} ${exampleLabel}: ${defaultValue}`;
  }
  return basePrompt;
}

/**
 * Prompt 变量填槽弹窗：支持普通变量、默认值、内联下拉选项（胶囊单选与下拉选择）、
 * `Variable` 元信息必填拦截以及 `{{CLIPBOARD}}` 动态剪贴板自动读取与临时覆写。
 *
 * @param props - 变量填槽弹窗属性
 * @returns 弹窗节点；当模板无用户变量且未引用 `{{CLIPBOARD}}` 时返回 `null`
 * @throws {never} 异步剪贴板与图片读取错误均在组件内收敛为提示
 */
export function VariableInputModal({
  isOpen,
  onClose,
  promptId,
  systemPrompt,
  userPrompt,
  variableDefinitions,
  mode = "copy",
  onCopy,
  onAiTest,
  isAiTesting = false,
}: VariableInputModalProps): JSX.Element | null {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [variables, setVariables] = useState<Record<string, string>>({});
  const [clipboardValue, setClipboardValue] = useState("");
  const [isClipboardLoading, setIsClipboardLoading] = useState(false);
  const [syncedClipboardKey, setSyncedClipboardKey] = useState("");
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const isOpenRef = useRef(isOpen);
  const modalSessionRef = useRef(0);
  const clipboardRequestSeqRef = useRef(0);
  const [outputFormat, setOutputFormat] = useState<OutputFormatType>("text");
  const [jsonSchemaName, setJsonSchemaName] = useState(DEFAULT_JSON_SCHEMA_NAME);
  const [jsonSchemaContent, setJsonSchemaContent] = useState("");
  const [imageAttachments, setImageAttachments] = useState<
    VariableInputImageAttachment[]
  >([]);

  const combinedTemplate = useMemo(() => {
    if (mode === "copy") {
      return userPrompt;
    }
    return `${systemPrompt || ""}\n${userPrompt}`;
  }, [mode, systemPrompt, userPrompt]);

  const resolvedVariables = useMemo(() => {
    return resolvePromptVariableDefinitions(
      combinedTemplate,
      variableDefinitions,
    );
  }, [combinedTemplate, variableDefinitions]);

  const resolvedVariablesSignature = useMemo(() => {
    return buildResolvedVariablesSignature(combinedTemplate, resolvedVariables);
  }, [combinedTemplate, resolvedVariables]);

  const userVariables = useMemo(() => {
    return resolvedVariables.filter((variable) => !variable.isSystem);
  }, [resolvedVariables]);

  const userVariablesRef = useRef<readonly ResolvedPromptVariable[]>(userVariables);
  userVariablesRef.current = userVariables;

  const hasClipboardVariable = useMemo(() => {
    return resolvedVariables.some(
      (variable) => variable.name === CLIPBOARD_SYSTEM_VARIABLE,
    );
  }, [resolvedVariables]);

  const clipboardSessionKey = `${promptId}:${String(hasClipboardVariable)}:${resolvedVariablesSignature}`;
  const isClipboardSynced = syncedClipboardKey === clipboardSessionKey;
  const isClipboardPending =
    isOpen &&
    hasClipboardVariable &&
    (!isClipboardSynced || isClipboardLoading);

  let activeClipboardValue = "";
  if (hasClipboardVariable && isClipboardSynced) {
    activeClipboardValue = clipboardValue;
  }

  const clearCopiedTimer = useCallback(() => {
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, []);

  const canApplyAsyncResult = useCallback((session: number) => {
    return (
      isMountedRef.current &&
      isOpenRef.current &&
      modalSessionRef.current === session
    );
  }, []);

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      isOpenRef.current = false;
      modalSessionRef.current += 1;
      clipboardRequestSeqRef.current += 1;
      clearCopiedTimer();
    };
  }, [clearCopiedTimer]);

  useEffect(() => {
    isOpenRef.current = isOpen;
    modalSessionRef.current += 1;
    clipboardRequestSeqRef.current += 1;

    if (!isOpen) {
      clearCopiedTimer();
      setClipboardValue("");
      setIsClipboardLoading(false);
      setSyncedClipboardKey("");
      setCopied(false);
      setValidationAttempted(false);
      return;
    }

    clearCopiedTimer();
    const history = getVariableHistory(promptId);
    setVariables(buildInitialVariableValues(userVariablesRef.current, history));
    setValidationAttempted(false);
    setCopied(false);
    setImageAttachments([]);
    setClipboardValue("");
    setSyncedClipboardKey(clipboardSessionKey);

    if (!hasClipboardVariable) {
      setIsClipboardLoading(false);
      return;
    }

    const requestSeq = clipboardRequestSeqRef.current;
    setIsClipboardLoading(true);
    void readTextFromClipboard().then((text) => {
      if (
        !isMountedRef.current ||
        !isOpenRef.current ||
        clipboardRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      setClipboardValue(text);
      setIsClipboardLoading(false);
    });
  }, [
    clearCopiedTimer,
    clipboardSessionKey,
    hasClipboardVariable,
    isOpen,
    promptId,
  ]);

  const handleRefreshClipboard = async (): Promise<void> => {
    clipboardRequestSeqRef.current += 1;
    const requestSeq = clipboardRequestSeqRef.current;
    setSyncedClipboardKey(clipboardSessionKey);
    setIsClipboardLoading(true);
    const text = await readTextFromClipboard();
    if (
      !isMountedRef.current ||
      !isOpenRef.current ||
      clipboardRequestSeqRef.current !== requestSeq
    ) {
      return;
    }
    setClipboardValue(text);
    setIsClipboardLoading(false);
  };

  const missingRequiredNames = useMemo(() => {
    return validateRequiredPromptVariables(userVariables, variables, false);
  }, [userVariables, variables]);

  const missingRequiredSet = useMemo(() => {
    return new Set(missingRequiredNames);
  }, [missingRequiredNames]);

  const buildRenderValues = useCallback((): Record<string, string> => {
    const nextValues: Record<string, string> = {};

    for (const variable of userVariables) {
      const rawValue = variables[variable.name] ?? "";
      if (mode === "copy") {
        const trimmed = rawValue.trim();
        if (trimmed.length > 0) {
          nextValues[variable.name] = rawValue;
        } else if (!variable.required) {
          nextValues[variable.name] = variable.name;
        } else {
          nextValues[variable.name] = "";
        }
      } else {
        nextValues[variable.name] = rawValue;
      }
    }

    if (hasClipboardVariable) {
      nextValues[CLIPBOARD_SYSTEM_VARIABLE] = activeClipboardValue;
    }

    return nextValues;
  }, [activeClipboardValue, hasClipboardVariable, mode, userVariables, variables]);

  const renderWithUnifiedEngine = useCallback(
    (text: string): string => {
      return renderPromptTemplate(text, {
        values: buildRenderValues(),
        definitions: variableDefinitions,
        systemContext: {
          now: new Date(),
          clipboardText: activeClipboardValue,
        },
        includeSystemVariables: true,
        unresolvedBehavior: "placeholder",
        treatEmptyValueAsUnset: true,
      });
    },
    [activeClipboardValue, buildRenderValues, variableDefinitions],
  );

  const filledPrompt = useMemo(() => {
    let template = userPrompt;
    if (mode !== "copy" && systemPrompt) {
      template = `[System]\n${systemPrompt}\n\n[User]\n${userPrompt}`;
    }

    return renderWithUnifiedEngine(template);
  }, [mode, renderWithUnifiedEngine, systemPrompt, userPrompt]);

  const readImageFileAsAttachment = (
    file: File,
  ): Promise<VariableInputImageAttachment> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") {
          reject(new Error(t("prompt.aiTestImageReadFailed")));
          return;
        }

        const commaIndex = reader.result.indexOf(",");
        if (commaIndex === -1) {
          reject(new Error(t("prompt.aiTestImageReadFailed")));
          return;
        }

        resolve({
          id: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name,
          mimeType: file.type,
          size: file.size,
          dataUrl: reader.result,
          base64: reader.result.slice(commaIndex + 1),
        });
      };
      reader.onerror = () => {
        reject(new Error(t("prompt.aiTestImageReadFailed")));
      };
      reader.readAsDataURL(file);
    });
  };

  const handleImageSelection = async (
    files: FileList | null,
  ): Promise<void> => {
    if (!files || files.length === 0) {
      return;
    }

    const remainingSlots = MAX_AI_TEST_IMAGES - imageAttachments.length;
    if (remainingSlots <= 0) {
      showToast(
        t("prompt.aiTestImageLimit", { count: MAX_AI_TEST_IMAGES }),
        "error",
      );
      return;
    }

    const selectedFiles = Array.from(files);
    if (selectedFiles.length > remainingSlots) {
      showToast(
        t("prompt.aiTestImageLimit", { count: MAX_AI_TEST_IMAGES }),
        "error",
      );
    }

    const acceptedFiles: File[] = [];
    for (const file of selectedFiles.slice(0, remainingSlots)) {
      if (!SUPPORTED_AI_TEST_IMAGE_MIME_TYPES.has(file.type)) {
        showToast(
          t("prompt.aiTestImageUnsupported", { name: file.name }),
          "error",
        );
        continue;
      }
      if (file.size > MAX_AI_TEST_IMAGE_BYTES) {
        showToast(
          t("prompt.aiTestImageTooLarge", {
            name: file.name,
            size: formatImageSize(MAX_AI_TEST_IMAGE_BYTES),
          }),
          "error",
        );
        continue;
      }
      acceptedFiles.push(file);
    }

    if (acceptedFiles.length === 0) {
      return;
    }

    const selectionSession = modalSessionRef.current;

    try {
      const nextAttachments = await Promise.all(
        acceptedFiles.map(readImageFileAsAttachment),
      );
      if (!canApplyAsyncResult(selectionSession)) {
        return;
      }
      setImageAttachments((prev) =>
        [...prev, ...nextAttachments].slice(0, MAX_AI_TEST_IMAGES),
      );
    } catch {
      // 图片读取失败时静默恢复，允许用户重试选择
    }
  };

  const handleCopy = async (): Promise<void> => {
    if (isClipboardPending) {
      return;
    }

    if (missingRequiredNames.length > 0) {
      setValidationAttempted(true);
      return;
    }

    saveVariableHistory(promptId, variables);

    const result = renderWithUnifiedEngine(userPrompt);
    const copySession = modalSessionRef.current;

    try {
      if (onCopy) {
        const copyResult = await onCopy(result);
        if (copyResult === false) {
          return;
        }
      } else {
        await copyTextToClipboard(result);
      }
    } catch (error) {
      console.error("Failed to copy filled prompt", error);
      if (canApplyAsyncResult(copySession)) {
        showToast(t("prompt.copyFailed"), "error");
      }
      return;
    }

    if (!canApplyAsyncResult(copySession)) {
      return;
    }

    setCopied(true);
    clearCopiedTimer();
    copiedTimerRef.current = setTimeout(() => {
      setCopied(false);
      copiedTimerRef.current = null;
    }, COPIED_RESET_DELAY_MS);
  };

  const handleAiTest = (): void => {
    if (isClipboardPending) {
      return;
    }

    const missingForAiTest = userVariables
      .filter((variable) => {
        const value = variables[variable.name];
        return !value || value.trim().length === 0;
      })
      .map((variable) => variable.name);

    if (missingRequiredNames.length > 0 || missingForAiTest.length > 0) {
      setValidationAttempted(true);
      return;
    }

    saveVariableHistory(promptId, variables);

    const filledUserPrompt = renderWithUnifiedEngine(userPrompt);
    let filledSystemPrompt: string | undefined;
    if (systemPrompt) {
      filledSystemPrompt = renderWithUnifiedEngine(systemPrompt);
    }

    let formatConfig: OutputFormatConfig | undefined;
    if (outputFormat !== "text") {
      formatConfig = { type: outputFormat };
      if (outputFormat === "json_schema" && jsonSchemaContent) {
        try {
          formatConfig.jsonSchema = {
            name: jsonSchemaName || DEFAULT_JSON_SCHEMA_NAME,
            strict: true,
            schema: JSON.parse(jsonSchemaContent),
          };
        } catch {
          // 非法 JSON 时忽略 schema 配置
        }
      }
    }

    onAiTest?.(
      filledSystemPrompt,
      filledUserPrompt,
      formatConfig,
      imageAttachments,
    );
  };

  const updateVariableValue = (name: string, nextValue: string): void => {
    setVariables((prev) => ({
      ...prev,
      [name]: nextValue,
    }));
  };

  const renderVariableControl = (variable: ResolvedPromptVariable): ReactNode => {
    const currentValue = variables[variable.name] || "";
    const isInvalid =
      validationAttempted && missingRequiredSet.has(variable.name);
    const placeholder = buildInputPlaceholder(
      t("prompt.inputVariable", { name: variable.name }),
      t("prompt.exampleHint", "例如"),
      variable.defaultValue,
    );

    if (variable.options && variable.options.length > 0) {
      if (variable.options.length <= INLINE_PILL_OPTION_LIMIT) {
        return (
          <div
            className={styles.optionGroup}
            role="radiogroup"
            aria-label={variable.label || variable.name}
          >
            {variable.options.map((option) => {
              const isSelected = currentValue === option;
              let pillClassName = styles.optionPill;
              if (isSelected) {
                pillClassName = `${styles.optionPill} ${styles.optionPillActive}`;
              }

              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={pillClassName}
                  onClick={() => updateVariableValue(variable.name, option)}
                >
                  {option}
                </button>
              );
            })}
          </div>
        );
      }

      const selectOptions: SelectOption[] = variable.options.map((option) => ({
        value: option,
        label: option,
        labelText: option,
      }));
      return (
        <Select
          value={currentValue}
          onChange={(nextValue) =>
            updateVariableValue(variable.name, nextValue)
          }
          options={selectOptions}
          placeholder={t("prompt.selectOptionPlaceholder", {
            name: variable.name,
            defaultValue: `Select ${variable.name}`,
          })}
          ariaLabel={variable.label || variable.name}
          presentation="form"
          dropdownWidth="trigger"
          triggerClassName={styles.selectTrigger}
        />
      );
    }

    if (variable.type === "number" || variable.type === "text") {
      let inputClassName = styles.textInput;
      if (isInvalid) {
        inputClassName = `${styles.textInput} ${styles.inputError}`;
      }
      return (
        <input
          type={variable.type}
          value={currentValue}
          aria-invalid={isInvalid}
          onChange={(event) =>
            updateVariableValue(variable.name, event.target.value)
          }
          placeholder={placeholder}
          className={inputClassName}
        />
      );
    }

    let textareaClassName = styles.textareaInput;
    if (isInvalid) {
      textareaClassName = `${styles.textareaInput} ${styles.inputError}`;
    }
    return (
      <textarea
        value={currentValue}
        aria-invalid={isInvalid}
        onChange={(event) => {
          updateVariableValue(variable.name, event.target.value);
          adjustTextareaHeight(event.target);
        }}
        placeholder={placeholder}
        rows={1}
        className={textareaClassName}
        style={{ height: "auto" }}
        onFocus={(event) => {
          adjustTextareaHeight(event.target);
        }}
      />
    );
  };

  if (userVariables.length === 0 && !hasClipboardVariable) {
    return null;
  }

  const getFormatButtonClass = (format: OutputFormatType): string => {
    if (outputFormat === format) {
      return `${styles.formatButton} ${styles.formatButtonActive}`;
    }
    return styles.formatButton;
  };

  let footerLeftContent: ReactNode = <div />;
  if (mode === "aiTest") {
    footerLeftContent = (
      <div className={styles.formatSelector}>
        <span className={styles.formatLabel}>{t("prompt.outputFormat")}:</span>
        <div className={styles.formatButtons}>
          <button
            type="button"
            onClick={() => setOutputFormat("text")}
            aria-pressed={outputFormat === "text"}
            className={getFormatButtonClass("text")}
          >
            {t("prompt.outputFormatText")}
          </button>
          <button
            type="button"
            onClick={() => setOutputFormat("json_object")}
            aria-pressed={outputFormat === "json_object"}
            className={getFormatButtonClass("json_object")}
          >
            JSON
          </button>
          <button
            type="button"
            onClick={() => setOutputFormat("json_schema")}
            aria-pressed={outputFormat === "json_schema"}
            className={getFormatButtonClass("json_schema")}
          >
            Schema
          </button>
        </div>
      </div>
    );
  }

  let primaryActionButton: ReactNode;
  if (mode === "copy") {
    let copyButtonContent: ReactNode = (
      <>
        <CopyIcon className={styles.buttonIcon} aria-hidden="true" />
        {t("prompt.copyResult")}
      </>
    );
    if (copied) {
      copyButtonContent = (
        <>
          <CheckIcon className={styles.buttonIcon} aria-hidden="true" />
          {t("prompt.copied")}
        </>
      );
    }

    primaryActionButton = (
      <Button
        variant="primary"
        onClick={() => void handleCopy()}
        disabled={isClipboardPending}
      >
        {copyButtonContent}
      </Button>
    );
  } else {
    let aiTestButtonContent: ReactNode = (
      <>
        <PlayIcon className={styles.buttonIcon} aria-hidden="true" />
        {t("prompt.aiTest")}
      </>
    );
    if (isAiTesting) {
      aiTestButtonContent = (
        <>
          <Loader2Icon className={styles.spinIcon} aria-hidden="true" />
          {t("prompt.testing")}
        </>
      );
    }

    primaryActionButton = (
      <Button
        variant="primary"
        onClick={handleAiTest}
        disabled={isAiTesting || isClipboardPending}
      >
        {aiTestButtonContent}
      </Button>
    );
  }

  const allAiMissingNames = userVariables
    .filter((variable) => {
      const value = variables[variable.name];
      return !value || value.trim().length === 0;
    })
    .map((variable) => variable.name);

  let activeValidationNames = missingRequiredNames;
  if (mode === "aiTest" && activeValidationNames.length === 0) {
    activeValidationNames = allAiMissingNames;
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("prompt.variableInput")}
      size="2xl"
    >
      <div className={styles.container}>
        <div className={styles.scrollArea}>
          {hasClipboardVariable && (
            <div className={styles.clipboardCard}>
              <div className={styles.clipboardHeader}>
                <div className={styles.clipboardTitle}>
                  <ClipboardIcon
                    className={styles.sectionIcon}
                    aria-hidden="true"
                  />
                  <span>
                    {t("prompt.clipboardVariable", "剪贴板动态内容")}
                  </span>
                  <span className={styles.clipboardTag}>
                    {`{{${CLIPBOARD_SYSTEM_VARIABLE}}}`}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.refreshButton}
                  onClick={() => void handleRefreshClipboard()}
                >
                  <RefreshCwIcon
                    className={styles.smallIcon}
                    aria-hidden="true"
                  />
                  {t("prompt.clipboardRefresh", "重新读取")}
                </button>
              </div>
              <textarea
                aria-label={t("prompt.clipboardVariable", "剪贴板动态内容")}
                value={activeClipboardValue}
                onChange={(event) => {
                  clipboardRequestSeqRef.current += 1;
                  setSyncedClipboardKey(clipboardSessionKey);
                  setIsClipboardLoading(false);
                  setClipboardValue(event.target.value);
                  adjustTextareaHeight(event.target);
                }}
                placeholder={t(
                  "prompt.clipboardEmptyHint",
                  "当前剪贴板为空，可在此直接输入临时内容",
                )}
                rows={2}
                className={styles.textareaInput}
              />
            </div>
          )}

          {userVariables.length > 0 && (
            <div className={styles.section}>
              <div className={styles.sectionHeader}>
                <BracesIcon
                  className={styles.sectionIcon}
                  aria-hidden="true"
                />
                <span>{t("prompt.fillVariables")}</span>
              </div>

              <div className={styles.fieldList}>
                {userVariables.map((variable) => {
                  const currentValue = variables[variable.name] || "";
                  const showHistoryBadge =
                    currentValue.length > 0 &&
                    currentValue !== variable.defaultValue &&
                    !(variable.options && variable.options.length > 0);
                  const showFieldError =
                    validationAttempted &&
                    missingRequiredSet.has(variable.name);
                  const displayName = variable.label || variable.name;

                  return (
                    <div key={variable.name} className={styles.fieldGroup}>
                      <div className={styles.fieldLabelRow}>
                        <label className={styles.fieldLabel}>
                          <span>
                            {t("prompt.variableName", "变量名")}:{" "}
                            <span className={styles.variableAccent}>
                              {displayName}
                            </span>
                          </span>
                          {variable.required && (
                            <span className={styles.requiredBadge}>
                              {t("prompt.requiredField", "必填")}
                            </span>
                          )}
                        </label>
                        {showHistoryBadge && (
                          <span className={styles.historyBadge}>
                            <HistoryIcon
                              className={styles.smallIcon}
                              aria-hidden="true"
                            />
                            {t("prompt.fromHistory")}
                          </span>
                        )}
                      </div>

                      {variable.defaultValue &&
                        !(variable.options && variable.options.length > 0) && (
                          <div className={styles.exampleHint}>
                            {t("prompt.exampleValue", "示例值")}:{" "}
                            <span className={styles.exampleValue}>
                              {variable.defaultValue}
                            </span>
                          </div>
                        )}

                      {renderVariableControl(variable)}

                      {showFieldError && (
                        <div className={styles.fieldErrorText}>
                          {t("prompt.fieldRequiredError", "此项为必填项")}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {validationAttempted && activeValidationNames.length > 0 && (
            <div className={styles.validationBanner} role="alert">
              <AlertCircleIcon
                className={styles.sectionIcon}
                aria-hidden="true"
              />
              <span>
                {t("prompt.requiredFieldsMissing", {
                  names: activeValidationNames.join(", "),
                  defaultValue: `Please fill in required variables: ${activeValidationNames.join(", ")}`,
                })}
              </span>
            </div>
          )}

          <div className={styles.previewSection}>
            <div className={styles.previewTitle}>
              {t("prompt.previewResult")}
            </div>
            <div className={styles.previewBox}>{filledPrompt}</div>
          </div>

          {mode === "aiTest" && (
            <div className={styles.attachmentSection}>
              <div className={styles.attachmentHeader}>
                <div>
                  <div className={styles.previewTitle}>
                    {t("prompt.aiTestAttachments")}
                  </div>
                  <p className={styles.attachmentHint}>
                    {t("prompt.aiTestAttachmentHint", {
                      count: MAX_AI_TEST_IMAGES,
                      size: formatImageSize(MAX_AI_TEST_IMAGE_BYTES),
                    })}
                  </p>
                </div>
                <label className={styles.uploadLabel}>
                  <ImageIcon
                    className={styles.sectionIcon}
                    aria-hidden="true"
                  />
                  {t("prompt.aiTestAddImages")}
                  <input
                    type="file"
                    aria-label={t("prompt.aiTestAddImages")}
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    className={styles.hiddenInput}
                    onChange={(event) => {
                      void handleImageSelection(event.currentTarget.files);
                      event.currentTarget.value = "";
                    }}
                  />
                </label>
              </div>

              {imageAttachments.length > 0 && (
                <div className={styles.attachmentGrid}>
                  {imageAttachments.map((attachment) => (
                    <div key={attachment.id} className={styles.attachmentCard}>
                      <img
                        src={attachment.dataUrl}
                        alt={attachment.name}
                        className={styles.attachmentThumb}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setImageAttachments((prev) =>
                            prev.filter((item) => item.id !== attachment.id),
                          )
                        }
                        aria-label={t("prompt.aiTestRemoveImage")}
                        className={styles.removeAttachmentButton}
                        title={t("prompt.aiTestRemoveImage")}
                      >
                        <XIcon
                          className={styles.smallIcon}
                          aria-hidden="true"
                        />
                      </button>
                      <div className={styles.attachmentMeta}>
                        <p
                          className={styles.attachmentName}
                          title={attachment.name}
                        >
                          {attachment.name}
                        </p>
                        <p className={styles.attachmentSize}>
                          {formatImageSize(attachment.size)}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className={styles.footer}>
          {footerLeftContent}
          <div className={styles.footerActions}>
            <Button variant="secondary" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            {primaryActionButton}
          </div>
        </div>

        {mode === "aiTest" && outputFormat === "json_schema" && (
          <div className={styles.schemaPanel}>
            <div className={styles.schemaField}>
              <label className={styles.schemaLabel}>
                {t("prompt.jsonSchemaName")}
              </label>
              <input
                type="text"
                value={jsonSchemaName}
                onChange={(event) => setJsonSchemaName(event.target.value)}
                placeholder={DEFAULT_JSON_SCHEMA_NAME}
                className={styles.schemaInput}
              />
            </div>
            <div className={styles.schemaField}>
              <label className={styles.schemaLabel}>
                {t("prompt.jsonSchemaContent")}
              </label>
              <textarea
                value={jsonSchemaContent}
                onChange={(event) => setJsonSchemaContent(event.target.value)}
                placeholder={t("prompt.jsonSchemaPlaceholder")}
                rows={3}
                className={styles.schemaTextarea}
              />
              <p className={styles.schemaHint}>{t("prompt.jsonSchemaHint")}</p>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
