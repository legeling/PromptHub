import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "./Button";

export interface MarketUnreviewedBannerProps {
  compact?: boolean;
  className?: string;
  testId?: string;
}

export interface MarketUnreviewedDisclosureProps {
  count: number;
  expanded: boolean;
  onToggle: () => void;
  className?: string;
  testId?: string;
}

/**
 * 四合一市场「社区未审」独立分区与详情页通用轻量提示条。
 *
 * 采用项目统一的中性卡片表面与克制图标点缀，提醒用户当前内容未经人工审核、
 * 安装或收藏前会自动执行本地安全检查且默认不自动更新。
 *
 * @param {MarketUnreviewedBannerProps} props 提示条属性
 * @returns {JSX.Element} 提示条元素
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketUnreviewedBanner({
  compact = false,
  className = "",
  testId = "market-unreviewed-banner",
}: MarketUnreviewedBannerProps): JSX.Element {
  const { t } = useTranslation();

  let spacingClass = "px-3.5 py-2.5 gap-2.5";
  if (compact) {
    spacingClass = "px-3 py-2 gap-2";
  }

  const combinedClass = [
    "flex items-start rounded-xl border border-border/80 bg-muted/40 text-xs text-muted-foreground",
    spacingClass,
    className,
  ]
    .filter((item) => item.length > 0)
    .join(" ");

  return (
    <div role="note" data-testid={testId} className={combinedClass}>
      <AlertTriangleIcon
        aria-hidden="true"
        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600/80 dark:text-amber-400/80"
      />
      <p className="m-0 min-w-0 flex-1 leading-relaxed">
        <span className="font-medium text-foreground">
          {t("marketTrust.unreviewedBannerTitle", {
            defaultValue: "Community submission — not manually reviewed",
          })}
        </span>
        <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">
          ·
        </span>
        <span>
          {t("marketTrust.unreviewedBannerBody", {
            defaultValue:
              "A local safety check runs before saving or installing, and auto-update stays off by default.",
          })}
        </span>
      </p>
    </div>
  );
}

/**
 * 四合一市场「社区未审」默认折叠入口按钮。
 *
 * 复用项目既有 `Button` 组件，强制默认隐藏未审卡片，仅在用户显式点击后展开未审提示与内容。
 *
 * @param {MarketUnreviewedDisclosureProps} props 折叠开关属性
 * @returns {JSX.Element} 显式展开/收起按钮
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketUnreviewedDisclosure({
  count,
  expanded,
  onToggle,
  className = "",
  testId = "market-unreviewed-toggle",
}: MarketUnreviewedDisclosureProps): JSX.Element {
  const { t } = useTranslation();

  let label = t("marketTrust.revealUnreviewed", {
    count,
    defaultValue: "Show community unreviewed items ({{count}})",
  });
  let chevron: ReactNode = (
    <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
  );

  if (expanded) {
    label = t("marketTrust.hideUnreviewed", {
      count,
      defaultValue: "Hide community unreviewed items ({{count}})",
    });
    chevron = (
      <ChevronUpIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
    );
  }

  const combinedClass = [
    "rounded-lg font-medium text-muted-foreground hover:text-foreground",
    className,
  ]
    .filter((item) => item.length > 0)
    .join(" ");

  return (
    <Button
      variant="secondary"
      size="sm"
      data-testid={testId}
      aria-expanded={expanded}
      onClick={onToggle}
      className={combinedClass}
    >
      <span>{label}</span>
      {chevron}
    </Button>
  );
}
