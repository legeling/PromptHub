import type { ReactNode } from "react";
import { ArrowUpCircleIcon, GlobeIcon, Link2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { CommunityShareBadgeStatus } from "./useCommunityShareState";

export interface CommunityShareStatusBadgeProps {
  status: CommunityShareBadgeStatus;
  version?: number;
  onClick?: () => void;
  testId?: string;
}

/**
 * 按分享状态返回与项目既有轻量胶囊一致的亮/暗双色语义类名。
 *
 * @param {Exclude<CommunityShareBadgeStatus, "unshared">} status 已分享状态
 * @returns {string} Tailwind 语义样式类
 * @throws {never} 纯函数不抛出异常
 */
function resolveBadgeToneClass(
  status: Exclude<CommunityShareBadgeStatus, "unshared">,
): string {
  if (status === "public") {
    return "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300";
  }

  if (status === "unlisted") {
    return "bg-blue-500/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300";
  }

  return "bg-amber-500/12 text-amber-800 dark:bg-amber-500/18 dark:text-amber-300";
}

/**
 * 按分享状态返回无障碍隐藏图标节点。
 *
 * @param {Exclude<CommunityShareBadgeStatus, "unshared">} status 已分享状态
 * @returns {ReactNode} Lucide 图标节点
 * @throws {never} 纯函数不抛出异常
 */
function renderBadgeIcon(
  status: Exclude<CommunityShareBadgeStatus, "unshared">,
): ReactNode {
  if (status === "public") {
    return <GlobeIcon aria-hidden="true" className="h-3 w-3 shrink-0" />;
  }

  if (status === "unlisted") {
    return <Link2Icon aria-hidden="true" className="h-3 w-3 shrink-0" />;
  }

  return <ArrowUpCircleIcon aria-hidden="true" className="h-3 w-3 shrink-0" />;
}

/**
 * 社区分享状态胶囊：仅在资产已分享时渲染（`已公开` / `仅链接` / `有待同步修改`），未分享态不占位。
 *
 * @param {CommunityShareStatusBadgeProps} props 状态胶囊入参
 * @returns {JSX.Element | null} 状态胶囊或空
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareStatusBadge({
  status,
  version,
  onClick,
  testId,
}: CommunityShareStatusBadgeProps): JSX.Element | null {
  const { t } = useTranslation();

  if (status === "unshared") {
    return null;
  }

  let label = t("communityShare.status.public", { defaultValue: "Public" });
  if (status === "unlisted") {
    label = t("communityShare.status.unlisted", { defaultValue: "Link only" });
  } else if (status === "outdated") {
    label = t("communityShare.status.outdated", {
      defaultValue: "Update available",
    });
  }

  let displayText = label;
  if (typeof version === "number" && version > 0) {
    displayText = `${label} · v${version}`;
  }

  const baseClass = `inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 transition-colors ${resolveBadgeToneClass(status)}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        data-testid={testId}
        title={displayText}
        className={`${baseClass} cursor-pointer hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40`}
      >
        {renderBadgeIcon(status)}
        <span>{displayText}</span>
      </button>
    );
  }

  return (
    <span data-testid={testId} title={displayText} className={baseClass}>
      {renderBadgeIcon(status)}
      <span>{displayText}</span>
    </span>
  );
}
