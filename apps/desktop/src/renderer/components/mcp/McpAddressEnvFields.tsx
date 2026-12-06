import { useTranslation } from "react-i18next";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import type { McpResolvedEnvVariable } from "@prompthub/shared/types/mcp";
import { isSensitiveEnvVariable } from "./mcp-address-utils";
import styles from "./McpAddressInstallCard.module.css";

interface McpAddressEnvFieldsProps {
  variables: McpResolvedEnvVariable[];
  values: Record<string, string>;
  revealedKeys: Record<string, boolean>;
  missingRequiredNames?: ReadonlySet<string>;
  disabled: boolean;
  onChangeValue: (name: string, value: string) => void;
  onToggleReveal: (name: string) => void;
}

/**
 * 贴址即装预览卡的环境变量表单区。
 * 对含敏感关键字或 `sensitive: true` 的变量默认启用密文掩码并提供显隐切换按钮。
 *
 * @param {McpAddressEnvFieldsProps} props 表单入参
 * @returns {JSX.Element | null} 环境变量输入网格
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpAddressEnvFields({
  variables,
  values,
  revealedKeys,
  missingRequiredNames,
  disabled,
  onChangeValue,
  onToggleReveal,
}: McpAddressEnvFieldsProps): JSX.Element | null {
  const { t } = useTranslation();

  if (variables.length === 0) {
    return null;
  }

  return (
    <div className={styles.section}>
      <div className={styles.sectionLabel}>
        {t("mcp.addressInstall.envSectionTitle")}
      </div>
      <div className={styles.envGrid}>
        {variables.map((variable) => {
          const sensitive = isSensitiveEnvVariable(variable);
          const isRevealed = Boolean(revealedKeys[variable.name]);
          let inputType = "text";
          if (sensitive && !isRevealed) {
            inputType = "password";
          }

          const inputId = `mcp-address-env-${variable.name}`;
          const isMissingRequired = Boolean(
            missingRequiredNames?.has(variable.name),
          );
          let inputClass = styles.envInput;
          if (isMissingRequired) {
            inputClass = `${styles.envInput} ${styles.envInputInvalid}`;
          }
          let toggleLabel = t("mcp.addressInstall.showSecret");
          if (isRevealed) {
            toggleLabel = t("mcp.addressInstall.hideSecret");
          }

          return (
            <div key={variable.name} className={styles.envField}>
              <label htmlFor={inputId} className={styles.envLabelRow}>
                <span>{variable.name}</span>
                {variable.required && (
                  <span
                    className={styles.requiredDot}
                    title={t("mcp.addressInstall.requiredField")}
                    aria-label={t("mcp.addressInstall.requiredField")}
                  />
                )}
              </label>
              <div className={styles.envInputWrap}>
                <input
                  id={inputId}
                  type={inputType}
                  value={values[variable.name] ?? ""}
                  placeholder={
                    variable.placeholder ||
                    t("mcp.addressInstall.envPlaceholder")
                  }
                  aria-required={variable.required}
                  aria-invalid={isMissingRequired}
                  disabled={disabled}
                  onChange={(event) => {
                    onChangeValue(variable.name, event.target.value);
                  }}
                  className={inputClass}
                />
                {sensitive && (
                  <button
                    type="button"
                    aria-label={`${toggleLabel}: ${variable.name}`}
                    aria-pressed={isRevealed}
                    onClick={() => {
                      onToggleReveal(variable.name);
                    }}
                    className={styles.secretToggle}
                  >
                    {isRevealed && (
                      <EyeOffIcon aria-hidden="true" className="h-3.5 w-3.5" />
                    )}
                    {!isRevealed && (
                      <EyeIcon aria-hidden="true" className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
              {variable.description && (
                <span className={styles.envHint}>{variable.description}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
