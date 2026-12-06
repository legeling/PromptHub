import { useTranslation } from "react-i18next";
import { ArchiveRestoreIcon, Loader2Icon, ShieldCheckIcon } from "lucide-react";
import type {
  SkillSameNameConflictDecision,
  SkillSameNameVariantSummary,
} from "@prompthub/shared/types";
import styles from "./SkillSameNameConflictDialog.module.css";

interface SkillSameNameComparisonCardsProps {
  agentVariant: SkillSameNameVariantSummary;
  libraryVariant: SkillSameNameVariantSummary;
}

/**
 * 格式化同名冲突对比卡中的更新时间；无效时间戳回退为横杠。
 *
 * @param {number} timestamp 毫秒时间戳
 * @returns {string} 本地化日期时间字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function formatVariantTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return "-";
  }
  return new Date(timestamp).toLocaleString();
}

/**
 * 渲染单侧对比信息卡（Agent 原件或 PromptHub 托管库版）。
 *
 * @param {object} props 单侧卡片属性
 * @returns {JSX.Element} 对比卡节点
 * @throws {Error} 本组件不主动抛出异常
 */
function VariantCard({
  title,
  variant,
  isLibrary,
}: {
  title: string;
  variant: SkillSameNameVariantSummary;
  isLibrary: boolean;
}): JSX.Element {
  const { t } = useTranslation();

  let cardClass = styles.variantCard;
  if (isLibrary) {
    cardClass = `${styles.variantCard} ${styles.variantCardLibrary}`;
  }

  return (
    <div className={cardClass}>
      <div className={styles.variantTitle}>{title}</div>
      <div className={styles.metaList}>
        <span>
          {t("skill.sameNameConflict.updatedAt", {
            time: formatVariantTime(variant.updatedAt),
          })}
        </span>
        <span>
          {t("skill.sameNameConflict.fileCount", {
            count: variant.fileCount,
          })}
        </span>
        <span className={styles.metaPath} title={variant.path}>
          {variant.path}
        </span>
      </div>
      <div className={styles.excerptBox}>
        {variant.excerpt.trim() || t("skill.sameNameConflict.emptyExcerpt")}
      </div>
    </div>
  );
}

/**
 * 同名 Skill 双栏对比区（左：Agent 现有原件，右：PromptHub 托管库版）。
 *
 * @param {SkillSameNameComparisonCardsProps} props 两侧对比数据
 * @returns {JSX.Element} 双栏对比网格
 * @throws {Error} 本组件不主动抛出异常
 */
export function SkillSameNameComparisonCards({
  agentVariant,
  libraryVariant,
}: SkillSameNameComparisonCardsProps): JSX.Element {
  const { t } = useTranslation();

  return (
    <div className={styles.compareGrid}>
      <VariantCard
        title={t("skill.sameNameConflict.agentSideTitle")}
        variant={agentVariant}
        isLibrary={false}
      />
      <VariantCard
        title={t("skill.sameNameConflict.librarySideTitle")}
        variant={libraryVariant}
        isLibrary
      />
    </div>
  );
}

/**
 * 同名冲突弹窗底部两枚显式决策按钮（保留 Agent 原件 / 备份原件后改用库版）。
 *
 * @param {object} props 按钮区属性
 * @returns {JSX.Element} 决策动作按钮网格
 * @throws {Error} 本组件不主动抛出异常
 */
export function SkillSameNameDecisionActions({
  isSubmitting,
  onSelectDecision,
}: {
  isSubmitting: boolean;
  onSelectDecision: (decision: SkillSameNameConflictDecision) => void;
}): JSX.Element {
  const { t } = useTranslation();

  return (
    <div className={styles.actionsGrid}>
      <button
        type="button"
        disabled={isSubmitting}
        data-testid="skill-conflict-keep-agent"
        onClick={() => {
          onSelectDecision("keep_agent");
        }}
        className={`${styles.decisionButton} ${styles.keepAgentButton}`}
      >
        <span className={styles.decisionLabel}>
          {isSubmitting && (
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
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
          onSelectDecision("use_library");
        }}
        className={`${styles.decisionButton} ${styles.useLibraryButton}`}
      >
        <span className={styles.decisionLabel}>
          {isSubmitting && (
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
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
  );
}
