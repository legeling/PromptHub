import { AlertTriangleIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

export type MarketRiskBannerVariant = "executable" | "prompt" | "rule";

export interface MarketUnreviewedBannerProps {
  variant?: MarketRiskBannerVariant;
  compact?: boolean;
  className?: string;
  testId?: string;
}

/**
 * 四合一社区商店通用风险与用户自行核验提醒条。
 *
 * 采用项目统一的中性卡片表面与克制图标点缀，区分可执行扩展（Skill / Plugin / MCP）
 * 与纯文本/多模态提示词（Prompt），直白说明社区内容未做人工审核并提醒用户自行核验、谨慎下载。
 *
 * @param {MarketUnreviewedBannerProps} props 提醒条属性
 * @returns {JSX.Element} 提醒条元素
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketUnreviewedBanner({
  variant = "executable",
  compact = false,
  className = "",
  testId = "market-risk-banner",
}: MarketUnreviewedBannerProps): JSX.Element {
  const { t } = useTranslation();

  let spacingClass = "px-3.5 py-2.5 gap-2.5";
  if (compact) {
    spacingClass = "px-3 py-2 gap-2";
  }

  let title = t("marketTrust.riskNoticeTitle", {
    defaultValue: "Community safety notice",
  });
  let body = t("marketTrust.executableRiskNoticeBody", {
    defaultValue:
      "Community-shared items are not manually reviewed, and Skills, Plugins, or MCP servers may include scripts or modify settings. Inspect the contents and scripts before installing, use caution if you are unsure or see reports, and evaluate any risk yourself.",
  });

  if (variant === "prompt") {
    title = t("marketTrust.promptRiskNoticeTitle", {
      defaultValue: "Community notice",
    });
    body = t("marketTrust.promptRiskNoticeBody", {
      defaultValue:
        "Community-shared prompts are not manually reviewed. Check them before use, be cautious if you are unsure or see reports, and use them at your own discretion.",
    });
  } else if (variant === "rule") {
    title = t("marketTrust.ruleRiskNoticeTitle", {
      defaultValue: "Community rules notice",
    });
    body = t("marketTrust.ruleRiskNoticeBody", {
      defaultValue:
        "Community-shared rules are not manually reviewed and directly guide AI coding assistants. Inspect the Markdown content before importing and never overwrite your local rules without checking first.",
    });
  }

  const combinedClass = [
    "flex items-start rounded-xl border border-border/80 bg-muted/40 text-xs text-muted-foreground",
    spacingClass,
    className,
  ]
    .filter((item) => item.length > 0)
    .join(" ");

  return (
    <div
      role="note"
      data-testid={testId}
      data-risk-variant={variant}
      className={combinedClass}
    >
      <AlertTriangleIcon
        aria-hidden="true"
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600/80 dark:text-amber-400/80"
      />
      <p className="m-0 min-w-0 flex-1 leading-relaxed">
        <span className="font-medium text-foreground">{title}</span>
        <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">
          ·
        </span>
        <span>{body}</span>
      </p>
    </div>
  );
}

/**
 * 社区商店风险提醒条语义别名，便于四商店直接按语义引用。
 */
export const MarketRiskNotice = MarketUnreviewedBanner;
