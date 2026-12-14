import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { RuleFileDescriptor } from "@prompthub/shared/types";

import styles from "./CommunityShareImportDialog.module.css";

/** 表示由主进程自动创建不冲突的新规则文件。 */
export const AUTO_CREATE_RULE_TARGET = "__auto__";

export interface CommunityShareImportRuleTargetProps {
  ruleFiles: RuleFileDescriptor[];
  selectedTargetId: string;
  existingRuleId?: string;
  showUpdateTarget?: boolean;
  disabled: boolean;
  onChange: (targetId: string) => void;
}

/**
 * Rules 社区分享导入目标选择器：支持自动创建不冲突新副本或显式写入指定规则目标，
 * 在已存在历史导入时明确展示更新目标并阻止另存静默覆盖旧规则。
 *
 * @param {CommunityShareImportRuleTargetProps} props 选择器参数
 * @returns {JSX.Element} 目标规则选择区块
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareImportRuleTarget({
  ruleFiles,
  selectedTargetId,
  existingRuleId,
  showUpdateTarget = false,
  disabled,
  onChange,
}: CommunityShareImportRuleTargetProps): JSX.Element {
  const { t } = useTranslation();
  const selectId = useId();
  const isSaveAsNewOnly = Boolean(existingRuleId);
  const existingRuleFile = existingRuleId
    ? (ruleFiles.find((file) => file.id === existingRuleId) ?? null)
    : null;
  const existingRuleLabel = existingRuleFile
    ? `${existingRuleFile.platformName} (${existingRuleFile.name})`
    : (existingRuleId ?? "");

  const selectableFiles = ruleFiles.filter((file) => {
    if (!isSaveAsNewOnly) {
      return true;
    }
    if (file.id === existingRuleId) {
      return false;
    }
    return !file.exists;
  });

  let helperText = t("communityShare.import.ruleTargetHint", {
    defaultValue:
      "Create a standalone rule file by default, or pick a specific rule target to write into.",
  });
  if (isSaveAsNewOnly) {
    helperText = t("communityShare.import.ruleTargetSaveNewHint", {
      defaultValue:
        "Save as new copy defaults to a new rule file and will never overwrite your existing rule.",
    });
  }

  return (
    <div
      className={styles.ruleTargetBox}
      data-testid="community-share-import-rule-target-section"
    >
      {showUpdateTarget && existingRuleId && (
        <div
          data-testid="community-share-import-update-target"
          className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs leading-5"
        >
          <div className="font-medium text-foreground">
            {t("communityShare.import.ruleUpdateTargetLabel", {
              defaultValue: "Local rule to update",
            })}
          </div>
          <div className="mt-0.5 font-medium text-foreground">
            {existingRuleLabel}
          </div>
          {existingRuleFile?.path && (
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {existingRuleFile.path}
            </div>
          )}
          <p className="mt-1 text-muted-foreground">
            {t("communityShare.import.ruleUpdateTargetHint", {
              defaultValue:
                "Clicking \"Update local copy\" will overwrite this rule file after confirmation.",
            })}
          </p>
        </div>
      )}

      <label htmlFor={selectId} className={styles.ruleTargetLabel}>
        {isSaveAsNewOnly
          ? t("communityShare.import.ruleTargetSaveNewLabel", {
              defaultValue: "Target for Save as new copy",
            })
          : t("communityShare.import.ruleTargetLabel", {
              defaultValue: "Target rule file",
            })}
      </label>
      <select
        id={selectId}
        data-testid="community-share-import-rule-target"
        value={selectedTargetId}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.value);
        }}
        className={styles.ruleTargetSelect}
      >
        <option value={AUTO_CREATE_RULE_TARGET}>
          {t("communityShare.import.ruleTargetAutoNew", {
            defaultValue: "Create new rule file (recommended, no overwrite)",
          })}
        </option>
        {selectableFiles.map((file) => {
          let label = `${file.platformName} (${file.name})`;
          if (file.exists) {
            const existsSuffix = t("communityShare.import.ruleTargetExists", {
              defaultValue: "existing",
            });
            label = `${label} · ${existsSuffix}`;
          }
          return (
            <option key={file.id} value={file.id}>
              {label}
            </option>
          );
        })}
      </select>
      <p className="text-xs leading-5 text-muted-foreground">{helperText}</p>
    </div>
  );
}
