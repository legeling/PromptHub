import {
  AlertTriangleIcon,
  GlobeIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { MarketTrustLevel } from "@prompthub/shared/types";

import styles from "./MarketTrustBadge.module.css";

const DEFAULT_BADGE_SIZE = "sm" as const;

const TRUST_I18N_KEYS: Record<MarketTrustLevel, string> = {
  curated: "marketTrust.curated",
  upstream: "marketTrust.upstream",
  unreviewed: "marketTrust.unreviewed",
};

const TRUST_FALLBACK_LABELS: Record<MarketTrustLevel, string> = {
  curated: "Official Curated",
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
 * @param {string | undefined} trustLevel MCP 来源信任字段
 * @param {boolean} isOfficialSource 是否命中官方内置 MCP 商店源
 * @returns {MarketTrustLevel} 归一化后的四合一信任级别
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeMcpTrustLevel(
  trustLevel?: string,
  isOfficialSource = false,
): MarketTrustLevel {
  if (isOfficialSource || trustLevel === "official") {
    return "curated";
  }

  if (trustLevel === "verified") {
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
 * 根据信任级别返回对应的 CSS Modules 语义类名。
 *
 * @param {MarketTrustLevel} trust 信任级别
 * @returns {string} 对应样式类
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveTrustToneClass(trust: MarketTrustLevel): string {
  if (trust === "curated") {
    return styles.curated;
  }

  if (trust === "upstream") {
    return styles.upstream;
  }

  return styles.unreviewed;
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
  let iconClass = styles.icon;
  if (size === "md") {
    iconClass = styles.iconMd;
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
  if (trust === "upstream" && trimmedSource.length > 0 && trimmedSource !== baseLabel) {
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

  let sizeClass = styles.sizeSm;
  if (size === "md") {
    sizeClass = styles.sizeMd;
  }

  const toneClass = resolveTrustToneClass(trust);
  const combinedClass = [styles.badge, sizeClass, toneClass, className]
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
      <span className={styles.label}>{displayLabel}</span>
    </span>
  );
}
