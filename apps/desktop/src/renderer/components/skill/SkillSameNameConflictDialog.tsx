import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArchiveRestoreIcon, Loader2Icon, ShieldCheckIcon } from "lucide-react";
import type {
  ResolveSkillSameNameConflictResult,
  SkillSameNameConflictDecision,
  SkillSameNameConflictInfo,
} from "@prompthub/shared/types";
import { Modal } from "../ui/Modal";
import { PlatformIcon } from "../ui/PlatformIcon";
import { sanitizeMcpUiError } from "../mcp/mcp-address-utils";
import { SkillSameNameComparisonCards } from "./SkillSameNameComparisonCards";
import styles from "./SkillSameNameConflictDialog.module.css";

interface SkillSameNameConflictDialogProps {
  isOpen: boolean;
  conflicts: SkillSameNameConflictInfo[];
  onClose: () => void;
  onResolved: (
    results: ResolveSkillSameNameConflictResult[],
  ) => void | Promise<void>;
}

/**
 * 外部同名 Skill 双向裁决弹窗。
 * 遇到 Agent 侧非托管同名 Skill 时展示双栏对比，强制用户显式选择“保留 Agent 原件”或“备份原件后改用库版”。
 *
 * @param {SkillSameNameConflictDialogProps} props 弹窗入参
 * @returns {JSX.Element | null} 弹窗节点
 * @throws {Error} 本组件捕获并内联展示 IPC 裁决异常，不向渲染树抛出
 */
export function SkillSameNameConflictDialog({
  isOpen,
  conflicts,
  onClose,
  onResolved,
}: SkillSameNameConflictDialogProps): JSX.Element | null {
  const { t } = useTranslation();
  const [remaining, setRemaining] = useState<SkillSameNameConflictInfo[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [applyToRemaining, setApplyToRemaining] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [completedResults, setCompletedResults] = useState<
    ResolveSkillSameNameConflictResult[]
  >([]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setRemaining(conflicts);
    setActiveIndex(0);
    setApplyToRemaining(false);
    setErrorMessage("");
    setCompletedResults([]);
  }, [conflicts, isOpen]);

  if (!isOpen || remaining.length === 0) {
    return null;
  }

  const safeIndex = Math.min(activeIndex, remaining.length - 1);
  const activeConflict = remaining[safeIndex];

  const handleDecision = async (decision: SkillSameNameConflictDecision) => {
    if (isSubmitting) {
      return;
    }

    let targets = [activeConflict];
    if (applyToRemaining) {
      targets = remaining;
    }

    setIsSubmitting(true);
    setErrorMessage("");

    const newlyResolved: ResolveSkillSameNameConflictResult[] = [];
    const resolvedKeys = new Set<string>();

    try {
      for (const target of targets) {
        const result = await window.api.skill.resolveSameNameConflict({
          skillId: target.skillId,
          platformId: target.platformId,
          decision,
        });
        newlyResolved.push(result);
        resolvedKeys.add(`${target.skillId}:${target.platformId}`);
      }

      const mergedResults = [...completedResults, ...newlyResolved];
      const nextRemaining = remaining.filter(
        (item) => !resolvedKeys.has(`${item.skillId}:${item.platformId}`),
      );

      setCompletedResults(mergedResults);
      setRemaining(nextRemaining);
      setActiveIndex(0);

      if (nextRemaining.length === 0) {
        await onResolved(mergedResults);
        onClose();
      }
    } catch (error) {
      if (newlyResolved.length > 0) {
        const mergedResults = [...completedResults, ...newlyResolved];
        const nextRemaining = remaining.filter(
          (item) => !resolvedKeys.has(`${item.skillId}:${item.platformId}`),
        );
        setCompletedResults(mergedResults);
        setRemaining(nextRemaining);
        setActiveIndex(0);
      }
      setErrorMessage(
        sanitizeMcpUiError(error) || t("skill.sameNameConflict.resolveFailed"),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (isSubmitting) {
          return;
        }
        if (completedResults.length > 0) {
          void onResolved(completedResults);
        }
        onClose();
      }}
      title={t("skill.sameNameConflict.title")}
      subtitle={t("skill.sameNameConflict.subtitle")}
      size="lg"
      closeOnEscape={!isSubmitting}
      closeOnBackdrop={!isSubmitting}
      showCloseButton={!isSubmitting}
    >
      <div data-testid="skill-same-name-conflict-dialog" className={styles.body}>
        <div className={styles.targetBar}>
          <div className={styles.targetIdentity}>
            <PlatformIcon platformId={activeConflict.platformId} size={24} />
            <div>
              <div className={styles.targetName}>
                {activeConflict.platformName}
              </div>
              <div className={styles.targetSkill}>
                {activeConflict.skillName}
              </div>
            </div>
          </div>

          {remaining.length > 1 && (
            <div className={styles.switcherRow}>
              {remaining.map((item, index) => {
                let tabClass = styles.switcherTab;
                if (index === safeIndex) {
                  tabClass = `${styles.switcherTab} ${styles.switcherTabActive}`;
                }
                return (
                  <button
                    key={`${item.skillId}-${item.platformId}`}
                    type="button"
                    disabled={isSubmitting}
                    aria-pressed={index === safeIndex}
                    onClick={() => {
                      setActiveIndex(index);
                    }}
                    className={tabClass}
                  >
                    <PlatformIcon platformId={item.platformId} size={14} />
                    <span>{item.platformName}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <SkillSameNameComparisonCards
          agentVariant={activeConflict.agentVariant}
          libraryVariant={activeConflict.libraryVariant}
        />

        {remaining.length > 1 && (
          <label className={styles.batchCheckbox}>
            <input
              type="checkbox"
              checked={applyToRemaining}
              disabled={isSubmitting}
              onChange={(event) => {
                setApplyToRemaining(event.target.checked);
              }}
            />
            <span>
              {t("skill.sameNameConflict.applyToRemaining", {
                count: remaining.length,
              })}
            </span>
          </label>
        )}

        {errorMessage && (
          <div role="alert" className={styles.errorBanner}>
            {errorMessage}
          </div>
        )}

        <div className={styles.actionsGrid}>
          <button
            type="button"
            disabled={isSubmitting}
            data-testid="skill-conflict-keep-agent"
            onClick={() => {
              void handleDecision("keep_agent");
            }}
            className={`${styles.decisionButton} ${styles.keepAgentButton}`}
          >
            <span className={styles.decisionLabel}>
              {isSubmitting && (
                <Loader2Icon
                  aria-hidden="true"
                  className="h-4 w-4 animate-spin"
                />
              )}
              {!isSubmitting && (
                <ShieldCheckIcon aria-hidden="true" className="h-4 w-4" />
              )}
              <span>{t("skill.sameNameConflict.keepAgentButton")}</span>
            </span>
            <span className={styles.decisionHint}>
              {t("skill.sameNameConflict.keepAgentHint")}
            </span>
          </button>

          <button
            type="button"
            disabled={isSubmitting}
            data-testid="skill-conflict-use-library"
            onClick={() => {
              void handleDecision("use_library");
            }}
            className={`${styles.decisionButton} ${styles.useLibraryButton}`}
          >
            <span className={styles.decisionLabel}>
              {isSubmitting && (
                <Loader2Icon
                  aria-hidden="true"
                  className="h-4 w-4 animate-spin"
                />
              )}
              {!isSubmitting && (
                <ArchiveRestoreIcon aria-hidden="true" className="h-4 w-4" />
              )}
              <span>{t("skill.sameNameConflict.useLibraryButton")}</span>
            </span>
            <span className={styles.decisionHint}>
              {t("skill.sameNameConflict.useLibraryHint")}
            </span>
          </button>
        </div>
      </div>
    </Modal>
  );
}
