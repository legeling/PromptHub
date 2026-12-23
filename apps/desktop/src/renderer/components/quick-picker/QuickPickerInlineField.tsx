import { useTranslation } from "react-i18next";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import type { ResolvedPromptVariable } from "@prompthub/shared/utils/prompt-variables";
import { QUICK_PICKER_INLINE_OPTION_LIMIT } from "./quick-picker-utils";
import styles from "./QuickPicker.module.css";

interface QuickPickerInlineFieldProps {
  variable: ResolvedPromptVariable;
  value: string;
  isInvalid: boolean;
  isDropdownOpen: boolean;
  onToggleDropdown: (name: string) => void;
  onCloseDropdown: () => void;
  onChange: (name: string, nextValue: string) => void;
}

/**
 * 渲染 Quick Picker 行内填槽中的单个变量控件。
 *
 * 下拉选项全部使用中性胶囊单选或窗内自绘下拉面板，严禁使用原生 `<select>`，
 * 避免 macOS/Windows 原生下拉弹层抢夺窗口焦点导致浮窗误触发 `blur` 自动隐身。
 *
 * @param props - 单变量控件属性
 * @returns 变量字段块
 * @throws {never} 本组件不抛出异常
 */
export function QuickPickerInlineField({
  variable,
  value,
  isInvalid,
  isDropdownOpen,
  onToggleDropdown,
  onCloseDropdown,
  onChange,
}: QuickPickerInlineFieldProps): JSX.Element {
  const { t } = useTranslation();
  const displayLabel = variable.label || variable.name;
  const hasOptions = Boolean(variable.options && variable.options.length > 0);
  const useRadioPills =
    hasOptions &&
    (variable.options?.length ?? 0) <= QUICK_PICKER_INLINE_OPTION_LIMIT;
  const useCustomDropdown =
    hasOptions &&
    (variable.options?.length ?? 0) > QUICK_PICKER_INLINE_OPTION_LIMIT;

  let placeholder = t("quickPicker.inputPlaceholder", { name: displayLabel });
  if (variable.defaultValue && variable.defaultValue.length > 0) {
    placeholder = variable.defaultValue;
  }

  let textInputClass = styles.fieldInput;
  let textareaClass = styles.fieldTextarea;
  if (isInvalid) {
    textInputClass = `${styles.fieldInput} ${styles.fieldError}`;
    textareaClass = `${styles.fieldTextarea} ${styles.fieldError}`;
  }

  let triggerLabel = t("quickPicker.selectOption");
  if (value.length > 0) {
    triggerLabel = value;
  }

  return (
    <div className={styles.fieldGroup}>
      <div className={styles.fieldLabelRow}>
        <label
          htmlFor={`quick-picker-var-${variable.name}`}
          className={styles.fieldLabel}
        >
          <span>{displayLabel}</span>
          {variable.required && (
            <span className={styles.fieldRequired}>*</span>
          )}
        </label>
        <span className={styles.fieldMeta}>{`{{${variable.name}}}`}</span>
      </div>

      {useRadioPills && variable.options && (
        <div
          className={styles.optionGroup}
          role="radiogroup"
          aria-label={displayLabel}
        >
          {variable.options.map((option) => {
            const isSelected = value === option;
            let pillClass = styles.optionPill;
            if (isSelected) {
              pillClass = `${styles.optionPill} ${styles.optionPillActive}`;
            }

            return (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={pillClass}
                onClick={() => {
                  onChange(variable.name, option);
                }}
              >
                {option}
              </button>
            );
          })}
        </div>
      )}

      {useCustomDropdown && variable.options && (
        <div className={styles.customSelectWrap}>
          <button
            id={`quick-picker-var-${variable.name}`}
            type="button"
            aria-haspopup="listbox"
            aria-expanded={isDropdownOpen}
            aria-label={displayLabel}
            data-var-name={variable.name}
            className={styles.customSelectTrigger}
            onClick={() => {
              onToggleDropdown(variable.name);
            }}
          >
            <span>{triggerLabel}</span>
            <ChevronDownIcon className={styles.iconSm} aria-hidden="true" />
          </button>

          {isDropdownOpen && (
            <div
              role="listbox"
              aria-label={displayLabel}
              className={styles.customSelectMenu}
            >
              {variable.options.map((option) => {
                const isSelected = value === option;
                let optionClass = styles.customSelectOption;
                if (isSelected) {
                  optionClass = `${styles.customSelectOption} ${styles.customSelectOptionActive}`;
                }

                return (
                  <button
                    key={option}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={optionClass}
                    onClick={() => {
                      onChange(variable.name, option);
                      onCloseDropdown();
                    }}
                  >
                    <span>{option}</span>
                    {isSelected && (
                      <CheckIcon className={styles.iconSm} aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!hasOptions &&
        (variable.type === "text" || variable.type === "number") && (
          <input
            id={`quick-picker-var-${variable.name}`}
            type={variable.type}
            data-var-name={variable.name}
            aria-invalid={isInvalid}
            className={textInputClass}
            value={value}
            placeholder={placeholder}
            onChange={(event) => {
              onChange(variable.name, event.target.value);
            }}
          />
        )}

      {!hasOptions &&
        variable.type !== "text" &&
        variable.type !== "number" && (
          <textarea
            id={`quick-picker-var-${variable.name}`}
            rows={2}
            data-var-name={variable.name}
            aria-invalid={isInvalid}
            className={textareaClass}
            value={value}
            placeholder={placeholder}
            onChange={(event) => {
              onChange(variable.name, event.target.value);
            }}
          />
        )}

      {isInvalid && (
        <span className={styles.fieldErrorText} role="alert">
          {t("quickPicker.requiredFieldError", { name: displayLabel })}
        </span>
      )}
    </div>
  );
}
