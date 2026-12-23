import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { CopyIcon, RefreshCwIcon } from "lucide-react";
import type { Prompt } from "@prompthub/shared/types";
import { QuickPickerInlineField } from "./QuickPickerInlineField";
import { isImeComposingEvent } from "./quick-picker-utils";
import { useQuickPickerInlineFill } from "./useQuickPickerInlineFill";
import styles from "./QuickPicker.module.css";

interface QuickPickerInlineFillProps {
  prompt: Prompt;
  sessionNonce: number;
  isMac: boolean;
  onBack: () => void;
  onSubmitCopy: (prompt: Prompt, renderedText: string) => Promise<void> | void;
  isLocalDismissShortcut?: (
    event: Pick<
      KeyboardEvent,
      "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"
    >,
  ) => boolean;
  onLocalToggleHide?: () => void;
  onCompositionChange?: (composing: boolean) => void;
}

/**
 * 悬浮窗内嵌变量填槽视图：左侧展示剪贴板临时覆写与自绘变量控件，右侧展示实时渲染结果。
 *
 * @param props - 行内填槽属性
 * @returns 行内变量填槽视图
 * @throws {never} 异步与表单异常由 `useQuickPickerInlineFill` 内部收敛
 */
export function QuickPickerInlineFill({
  prompt,
  sessionNonce,
  isMac,
  onBack,
  onSubmitCopy,
  isLocalDismissShortcut,
  onLocalToggleHide,
  onCompositionChange,
}: QuickPickerInlineFillProps): JSX.Element {
  const { t } = useTranslation();
  const isComposingRef = useRef(false);
  const fill = useQuickPickerInlineFill({
    prompt,
    sessionNonce,
    onBack,
    onSubmitCopy,
  });

  useEffect(() => {
    isComposingRef.current = false;
  }, [prompt.id, sessionNonce]);

  let submitShortcutText = "Ctrl+Enter";
  if (isMac) {
    submitShortcutText = "⌘+Enter";
  }

  let clipboardPlaceholder = t("quickPicker.clipboardPlaceholder");
  if (fill.isClipboardPending) {
    clipboardPlaceholder = t("quickPicker.clipboardLoading");
  }

  return (
    <div
      className={styles.fillView}
      onCompositionStart={() => {
        isComposingRef.current = true;
        fill.setIsComposing(true);
        onCompositionChange?.(true);
      }}
      onCompositionEnd={() => {
        isComposingRef.current = false;
        fill.setIsComposing(false);
        onCompositionChange?.(false);
      }}
      onKeyDown={(event) => {
        // 第 1 优先：IME 合成期禁止提交与收起
        if (
          isImeComposingEvent(event, isComposingRef.current || fill.isComposing)
        ) {
          return;
        }
        // 第 2 优先：精确匹配应用内本地收起键时直接收起，严禁触发提交/历史/剪贴板/计次
        if (isLocalDismissShortcut && isLocalDismissShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          onLocalToggleHide?.();
          return;
        }
        // 第 3 优先：Escape 关闭自绘下拉或返回列表
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (fill.openDropdownName !== null) {
            fill.setOpenDropdownName(null);
            return;
          }
          fill.handleBackClick();
          return;
        }
        // 第 4 优先：普通填槽提交仅匹配 Cmd/Ctrl + Enter（明确排除 Shift 与 Alt）
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.shiftKey &&
          !event.altKey &&
          event.key === "Enter"
        ) {
          event.preventDefault();
          event.stopPropagation();
          void fill.handleConfirm();
        }
      }}
    >
      <div className={styles.fillTopbar}>
        <button
          type="button"
          className={styles.secondaryBtn}
          onClick={fill.handleBackClick}
        >
          <span>{t("quickPicker.backToList")}</span>
        </button>
        <div className={styles.fillTitle}>{prompt.title}</div>
        <button
          type="button"
          className={styles.primaryBtn}
          disabled={fill.isClipboardPending}
          onClick={() => {
            void fill.handleConfirm();
          }}
        >
          <CopyIcon className={styles.iconSm} aria-hidden="true" />
          <span>
            {t("quickPicker.confirmFillCopy", {
              shortcut: submitShortcutText,
            })}
          </span>
        </button>
      </div>

      <div className={styles.fillContent}>
        <div className={styles.fillFormPane}>
          <div ref={fill.formContainerRef} className={styles.fillScroll}>
            {fill.hasClipboardVariable && (
              <div className={styles.fieldGroup}>
                <div className={styles.fieldLabelRow}>
                  <label
                    htmlFor="quick-picker-clipboard-input"
                    className={styles.fieldLabel}
                  >
                    {t("quickPicker.clipboardFieldLabel")}
                  </label>
                  <button
                    type="button"
                    className={styles.clipboardActionBtn}
                    onClick={() => {
                      void fill.handleRefreshClipboard();
                    }}
                  >
                    <RefreshCwIcon className={styles.iconSm} aria-hidden="true" />
                    <span>{t("quickPicker.refreshClipboard")}</span>
                  </button>
                </div>
                <textarea
                  id="quick-picker-clipboard-input"
                  className={styles.fieldTextarea}
                  aria-label={t("quickPicker.clipboardFieldLabel")}
                  value={fill.activeClipboardValue}
                  placeholder={clipboardPlaceholder}
                  onChange={(event) => {
                    fill.handleClipboardEdit(event.target.value);
                  }}
                />
              </div>
            )}

            {fill.userVariables.map((variable) => (
              <QuickPickerInlineField
                key={variable.name}
                variable={variable}
                value={fill.values[variable.name] ?? ""}
                isInvalid={
                  fill.validationAttempted &&
                  fill.missingRequiredSet.has(variable.name)
                }
                isDropdownOpen={fill.openDropdownName === variable.name}
                onToggleDropdown={fill.handleToggleDropdown}
                onCloseDropdown={() => fill.setOpenDropdownName(null)}
                onChange={fill.handleUpdateValue}
              />
            ))}
          </div>
        </div>

        <aside
          className={styles.fillLivePane}
          aria-label={t("quickPicker.livePreviewTitle")}
        >
          <div className={styles.fillLiveHeader}>
            {t("quickPicker.livePreviewTitle")}
          </div>
          <div className={styles.fillLiveScroll}>
            <pre className={styles.previewCode}>{fill.renderedPreview}</pre>
          </div>
        </aside>
      </div>
    </div>
  );
}
