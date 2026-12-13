import { ShieldCheckIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { MCP_OFFICIAL_MARKET_SOURCE_ID } from "@prompthub/shared/constants/mcp-market";
import type { MarketTrustLevel } from "@prompthub/shared/types";

const DEFAULT_BADGE_SIZE = "sm" as const;
const MCP_UPSTREAM_REGISTRY_SOURCE_ID = "modelcontextprotocol";

export type MarketTrustBadgeSize = "sm" | "md";

export interface MarketTrustBadgeProps {
  trust: MarketTrustLevel;
  sourceLabel?: string;
  size?: MarketTrustBadgeSize;
  className?: string;
  testId?: string;
}

/**
 * 将 Plugin 市场既有信任枚举归一化到四合一市场信任级别，确保不同市场共享同一视觉语义。
 *
 * @param {string | undefined} trustLevel Plugin 来源或条目的原始信任级别
 * @returns {MarketTrustLevel} 归一化后的四合一信任级别
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizePluginTrustLevel(
  trustLevel?: string,
): MarketTrustLevel {
  if (trustLevel === "official") {
    return "curated";
  }

  if (trustLevel === "verified") {
    return "upstream";
  }

  return "unreviewed";
}

/**
 * 将 MCP 市场来源或模板的信任字段归一化到四合一市场信任级别。
 *
 * 仅 PromptHub 官方内置精选源映射为 `curated`；MCP Registry 等上游聚合注册表映射为 `upstream`；
 * 社区或未审来源统一映射为 `unreviewed`。
 *
 * @param {string | undefined} trustLevel MCP 来源信任字段
 * @param {boolean} isOfficialSource 是否命中官方内置 MCP 商店源
 * @param {string | undefined} sourceId MCP 商店来源标识
 * @returns {MarketTrustLevel} 归一化后的四合一信任级别
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeMcpTrustLevel(
  trustLevel?: string,
  isOfficialSource = false,
  sourceId?: string,
): MarketTrustLevel {
  if (trustLevel === "community" || trustLevel === "unreviewed") {
    return "unreviewed";
  }

  if (isOfficialSource || sourceId === MCP_OFFICIAL_MARKET_SOURCE_ID) {
    return "curated";
  }

  if (
    sourceId === MCP_UPSTREAM_REGISTRY_SOURCE_ID ||
    trustLevel === "official" ||
    trustLevel === "verified"
  ) {
    return "upstream";
  }

  return "unreviewed";
}

/**
 * 将 Skill 商店卡片色调归一化到四合一市场信任级别。
 *
 * @param {"official" | "community" | "git" | "local" | undefined} storeTone Skill 商店来源色调
 * @returns {MarketTrustLevel} 归一化后的四合一信任级别
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeSkillStoreTrustLevel(
  storeTone?: "official" | "community" | "git" | "local",
): MarketTrustLevel {
  if (storeTone === "official") {
    return "curated";
  }

  if (storeTone === "local") {
    return "upstream";
  }

  return "unreviewed";
}

/**
 * 四合一市场（Prompt / Skill / MCP / Plugin）统一精选徽章。
 *
 * 仅当条目为 `curated` 时渲染克制清爽的「精选」徽章；对其余社区或公开来源条目不展示分级徽章。
 *
 * @param {MarketTrustBadgeProps} props 徽章属性
 * @returns {JSX.Element | null} 精选徽章元素；非精选条目返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketTrustBadge({
  trust,
  size = DEFAULT_BADGE_SIZE,
  className = "",
  testId,
}: MarketTrustBadgeProps): JSX.Element | null {
  const { t } = useTranslation();

  if (trust !== "curated") {
    return null;
  }

  const displayLabel = t("marketTrust.curated", {
    defaultValue: "Curated",
  });

  let sizeClass = "px-2 py-0.5 text-[10px]";
  let iconClass = "h-3 w-3 shrink-0";
  if (size === "md") {
    sizeClass = "px-2.5 py-1 text-xs";
    iconClass = "h-3.5 w-3.5 shrink-0";
  }

  const combinedClass = [
    "inline-flex max-w-full items-center gap-1 rounded-full font-medium leading-tight whitespace-nowrap bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    sizeClass,
    className,
  ]
    .filter((item) => item.length > 0)
    .join(" ");

  return (
    <span
      data-testid={testId}
      data-trust-level={trust}
      title={displayLabel}
      className={combinedClass}
    >
      <ShieldCheckIcon aria-hidden="true" className={iconClass} />
      <span className="truncate">{displayLabel}</span>
    </span>
  );
}
