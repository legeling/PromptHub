import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2Icon, Trash2Icon, UnlinkIcon } from "lucide-react";
import type {
  CleanupSkillDanglingResult,
  SkillDanglingReason,
} from "@prompthub/shared/types";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { sanitizeMcpUiError } from "../mcp/mcp-address-utils";
import styles from "./SkillDanglingBanner.module.css";

export interface SkillDanglingTargetSummary {
  platformId: string;
  platformName: string;
  reason?: SkillDanglingReason;
}

interface SkillDanglingBannerProps {
  skillId: string;
  skillName: string;
  danglingTargets: SkillDanglingTargetSummary[];
  onCleaned: (result: CleanupSkillDanglingResult) => void | Promise<void>;
}

/**
 * 红色「断链已停发」警示徽章，复用于 Skill 卡片、列表行与目标平台行。
 *
 * @param {object} props 徽章入参
 * @returns {JSX.Element} 警示徽章节点
 * @throws {Error} 本组件不主动抛出异常
 */
export function SkillDanglingBadge({
  testId,
  title,
}: {
  testId?: string;
  title?: string;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <span
      data-testid={testId}
      title={title || t("skill.dangling.disabledTooltip")}
      className={styles.badge}
    >
      <UnlinkIcon aria-hidden="true" className="h-3 w-3" />
      <span>{t("skill.dangling.badge")}</span>
    </span>
  );
}

/**
 * Skill 详情页顶部断链自愈横幅。
 * 提示外部源文件已移除并自动停发断链，提供经二次确认的一键清理断链入口。
 *
 * @param {SkillDanglingBannerProps} props 横幅入参
 * @returns {JSX.Element | null} 横幅节点或空
 * @throws {Error} 本组件捕获并内联展示清理失败信息，不向渲染树抛出
 */
export function SkillDanglingBanner({
  skillId,
  skillName,
  danglingTargets,
  onCleaned,
}: SkillDanglingBannerProps): JSX.Element | null {
  const { t } = useTranslation();
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isCleaning, setIsCleaning] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  if (danglingTargets.length === 0) {
    return null;
  }

  const platformNames = danglingTargets
    .map((target) => target.platformName)
    .join("、");

  const handleConfirmCleanup = async () => {
    if (isCleaning) {
      return;
    }

    setIsCleaning(true);
    setErrorMessage("");
    try {
      const result = await window.api.skill.cleanupDangling({
        skillId,
        platformIds: danglingTargets.map((target) => target.platformId),
      });
      setIsConfirmOpen(false);
      await onCleaned(result);
    } catch (error) {
      setErrorMessage(
        sanitizeMcpUiError(error) || t("skill.dangling.cleanupFailed"),
      );
      setIsConfirmOpen(false);
    } finally {
      setIsCleaning(false);
    }
  };

  return (
    <>
      <div
        role="alert"
        data-testid="skill-dangling-banner"
        className={styles.banner}
      >
        <div className={styles.content}>
          <UnlinkIcon aria-hidden="true" className={`h-4 w-4 ${styles.icon}`} />
          <div>
            <h3 className={styles.title}>{t("skill.dangling.bannerTitle")}</h3>
            <p className={styles.description}>
              {t("skill.dangling.bannerDescription", {
                name: skillName,
                platforms: platformNames,
                count: danglingTargets.length,
              })}
            </p>
            {errorMessage && <p className={styles.errorText}>{errorMessage}</p>}
          </div>
        </div>
        <Button
          variant="danger"
          size="sm"
          disabled={isCleaning}
          data-testid="skill-dangling-cleanup-button"
          onClick={() => {
            setIsConfirmOpen(true);
          }}
          className="shrink-0 rounded-lg"
        >
          {isCleaning && (
            <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          )}
          {!isCleaning && <Trash2Icon aria-hidden="true" className="h-3.5 w-3.5" />}
          <span>{t("skill.dangling.cleanupButton")}</span>
        </Button>
      </div>

      <ConfirmDialog
        isOpen={isConfirmOpen}
        onClose={() => {
          if (!isCleaning) {
            setIsConfirmOpen(false);
          }
        }}
        onConfirm={() => {
          void handleConfirmCleanup();
        }}
        variant="destructive"
        isLoading={isCleaning}
        title={t("skill.dangling.confirmTitle")}
        message={t("skill.dangling.confirmMessage", {
          name: skillName,
          count: danglingTargets.length,
        })}
        confirmText={t("skill.dangling.confirmButton")}
        cancelText={t("common.cancel")}
      />
    </>
  );
}
