import {
  AlertTriangleIcon,
  GlobeIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { MCP_OFFICIAL_MARKET_SOURCE_ID } from "@prompthub/shared/constants/mcp-market";
import type { MarketTrustLevel } from "@prompthub/shared/types";

const DEFAULT_BADGE_SIZE = "sm" as const;
const MCP_UPSTREAM_REGISTRY_SOURCE_ID = "modelcontextprotocol";

const TRUST_I18N_KEYS: Record<MarketTrustLevel, string> = {
  curated: "marketTrust.curated",
  upstream: "marketTrust.upstream",
  unreviewed: "marketTrust.unreviewed",
};

const TRUST_FALLBACK_LABELS: Record<MarketTrustLevel, string> = {
  curated: "Community Curated",
  upstream: "Upstream Registry",
  unreviewed: "Community Unreviewed",
};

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
 * 根据信任级别返回与既有卡片徽章一致的无边框轻量色调类。
 *
 * @param {MarketTrustLevel} trust 信任级别
 * @returns {string} 对应样式类
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveTrustToneClass(trust: MarketTrustLevel): string {
  if (trust === "curated") {
    return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }

  if (trust === "upstream") {
    return "bg-blue-500/10 text-blue-700 dark:text-blue-300";
  }

  return "bg-amber-500/10 text-amber-700 dark:text-amber-300";
}

/**
 * 根据信任级别与尺寸渲染语义图标（图标纯装饰，统一隐藏于无障碍树）。
 *
 * @param {MarketTrustLevel} trust 信任级别
 * @param {MarketTrustBadgeSize} size 徽章尺寸
 * @returns {ReactNode} 图标节点
 * @throws {Error} 本函数不主动抛出异常
 */
function renderTrustIcon(
  trust: MarketTrustLevel,
  size: MarketTrustBadgeSize,
): ReactNode {
  let iconClass = "h-3 w-3 shrink-0";
  if (size === "md") {
    iconClass = "h-3.5 w-3.5 shrink-0";
  }

  if (trust === "curated") {
    return <ShieldCheckIcon aria-hidden="true" className={iconClass} />;
  }

  if (trust === "upstream") {
    return <GlobeIcon aria-hidden="true" className={iconClass} />;
  }

  return <AlertTriangleIcon aria-hidden="true" className={iconClass} />;
}

/**
 * 组合徽章主文案与可选上游来源名，仅在 `upstream` 场景追加来源名以免官方与未审文案冗长。
 *
 * @param {MarketTrustLevel} trust 信任级别
 * @param {string} baseLabel 国际化主文案
 * @param {string | undefined} sourceLabel 可选来源名
 * @returns {string} 最终展示文案
 * @throws {Error} 本函数不主动抛出异常
 */
function buildBadgeDisplayLabel(
  trust: MarketTrustLevel,
  baseLabel: string,
  sourceLabel?: string,
): string {
  const trimmedSource = sourceLabel?.trim() ?? "";
  if (
    trust === "upstream" &&
    trimmedSource.length > 0 &&
    trimmedSource !== baseLabel
  ) {
    return `${baseLabel} · ${trimmedSource}`;
  }

  return baseLabel;
}

/**
 * 四合一市场（Prompt / Skill / MCP / Plugin）统一信任分级徽章。
 *
 * @param {MarketTrustBadgeProps} props 徽章属性
 * @returns {JSX.Element} 信任徽章元素
 * @throws {Error} 本函数不主动抛出异常
 */
export function MarketTrustBadge({
  trust,
  sourceLabel,
  size = DEFAULT_BADGE_SIZE,
  className = "",
  testId,
}: MarketTrustBadgeProps): JSX.Element {
  const { t } = useTranslation();

  const baseLabel = t(TRUST_I18N_KEYS[trust], {
    defaultValue: TRUST_FALLBACK_LABELS[trust],
  });
  const displayLabel = buildBadgeDisplayLabel(trust, baseLabel, sourceLabel);

  let sizeClass = "px-2 py-0.5 text-[10px]";
  if (size === "md") {
    sizeClass = "px-2.5 py-1 text-xs";
  }

  const toneClass = resolveTrustToneClass(trust);
  const combinedClass = [
    "inline-flex max-w-full items-center gap-1 rounded-full font-medium leading-tight whitespace-nowrap",
    sizeClass,
    toneClass,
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
      {renderTrustIcon(trust, size)}
      <span className="truncate">{displayLabel}</span>
    </span>
  );
}
