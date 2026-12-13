import { BracesIcon, ShieldAlertIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  PromptSafetyWarning,
  PromptStoreEntryDetail,
} from "@prompthub/shared/types";

import { MarketTrustBadge } from "../ui/MarketTrustBadge";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { PromptStoreDetailMedia } from "./PromptStoreDetailMedia";
import styles from "./PromptStoreDetailModal.module.css";

export interface PromptStoreDetailBodyProps {
  detail: PromptStoreEntryDetail;
  modalTitle: string;
  contentLang: "zh" | "en";
  activeSystemPrompt: string;
  activeUserPrompt: string;
  onContentLangChange: (lang: "zh" | "en") => void;
}

/**
 * 按安全预检严重级别映射样式类。
 *
 * @param {PromptSafetyWarning["severity"]} severity 严重级别
 * @returns {string} 样式类名
 * @throws {Error} 本函数不主动抛出异常
 */
function getSafetyItemClass(severity: PromptSafetyWarning["severity"]): string {
  if (severity === "blocked") {
    return `${styles.safetyItem} ${styles.safetyBlocked}`;
  }

  if (severity === "warning") {
    return `${styles.safetyItem} ${styles.safetyWarning}`;
  }

  return `${styles.safetyItem} ${styles.safetyInfo}`;
}

/**
 * 按安全预检严重级别映射图标色调类名。
 *
 * @param {PromptSafetyWarning["severity"]} severity 严重级别
 * @returns {string} 图标类名
 * @throws {Error} 本函数不主动抛出异常
 */
function getSafetyIconClass(severity: PromptSafetyWarning["severity"]): string {
  if (severity === "warning") {
    return "mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600/80 dark:text-amber-400/80";
  }

  return "mt-0.5 h-3.5 w-3.5 shrink-0";
}

/**
 * 商店详情双栏内容区：左侧展示多模态媒体与元信息，右侧展示双语正文、变量列表与安全提示。
 *
 * @param {PromptStoreDetailBodyProps} props 详情内容属性
 * @returns {JSX.Element} 双栏详情主体
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreDetailBody({
  detail,
  modalTitle,
  contentLang,
  activeSystemPrompt,
  activeUserPrompt,
  onContentLangChange,
}: PromptStoreDetailBodyProps): JSX.Element {
  const { t } = useTranslation();

  let zhTabClass = styles.langTab;
  let enTabClass = styles.langTab;
  if (contentLang === "zh") {
    zhTabClass = `${styles.langTab} ${styles.langTabActive}`;
  } else {
    enTabClass = `${styles.langTab} ${styles.langTabActive}`;
  }

  return (
    <div className={styles.grid}>
      <PromptStoreDetailMedia key={detail.id} detail={detail} title={modalTitle} />

      <div className={styles.column}>
        <div className={styles.langBar}>
          <MarketTrustBadge trust={detail.trust} size="md" />
          <div className={`${styles.langTabs} ml-auto`}>
            <button
              type="button"
              aria-pressed={contentLang === "zh"}
              onClick={() => {
                onContentLangChange("zh");
              }}
              className={zhTabClass}
            >
              {t("promptStore.detailLanguageZh", {
                defaultValue: "中文",
              })}
            </button>
            <button
              type="button"
              aria-pressed={contentLang === "en"}
              onClick={() => {
                onContentLangChange("en");
              }}
              className={enTabClass}
            >
              {t("promptStore.detailLanguageEn", {
                defaultValue: "English",
              })}
            </button>
          </div>
        </div>

        {detail.trust !== "curated" && (
          <MarketUnreviewedBanner
            variant="prompt"
            compact
            testId="prompt-store-detail-risk-banner"
          />
        )}

        {activeSystemPrompt.trim().length > 0 && (
          <div className={styles.promptBlock}>
            <h4 className={styles.sectionTitle}>
              {t("promptStore.detailSystemPrompt", {
                defaultValue: "System Prompt",
              })}
            </h4>
            <pre className={styles.promptText}>{activeSystemPrompt}</pre>
          </div>
        )}

        <div className={styles.promptBlock}>
          <h4 className={styles.sectionTitle}>
            {t("promptStore.detailUserPrompt", {
              defaultValue: "Prompt",
            })}
          </h4>
          <pre className={styles.promptText}>{activeUserPrompt}</pre>
        </div>

        {detail.variables.length > 0 && (
          <div>
            <h4 className={styles.sectionTitle}>
              {t("promptStore.detailVariablesTitle", {
                defaultValue: "Variables",
              })}
            </h4>
            <div className={styles.varList}>
              {detail.variables.map((variable) => (
                <span key={variable.name} className={styles.varChip}>
                  <BracesIcon aria-hidden="true" className="h-3 w-3" />
                  <span>{variable.name}</span>
                </span>
              ))}
            </div>
          </div>
        )}

        {detail.safetyWarnings.length > 0 && (
          <div className={styles.safetyList}>
            {detail.safetyWarnings.map((warning) => (
              <div
                key={`${warning.code}-${warning.message}`}
                className={getSafetyItemClass(warning.severity)}
              >
                <ShieldAlertIcon
                  aria-hidden="true"
                  className={getSafetyIconClass(warning.severity)}
                />
                <span>{warning.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
