import type {
  SkillDanglingReason,
  SkillPlatformInstallStatus,
  SkillSameNameConflictInfo,
} from "@prompthub/shared/types";
import { AlertTriangleIcon, CheckIcon } from "lucide-react";
import type { TFunction } from "i18next";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import { PlatformIcon } from "../ui/PlatformIcon";
import { SkillDanglingBadge } from "./SkillDanglingBanner";

export function DistributionCheck({
  checked,
}: {
  checked: boolean;
}): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${checked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40"}`}
    >
      {checked && <CheckIcon className="h-3.5 w-3.5" />}
    </span>
  );
}

export function SkillPlatformTargetRow({
  isBatchInstalling,
  isInstalled,
  contentState,
  isDangling = false,
  danglingReason,
  sameNameConflict,
  isSelected,
  onToggle,
  onResolveConflict,
  platform,
  t,
}: {
  isBatchInstalling: boolean;
  isInstalled: boolean;
  contentState?: SkillPlatformInstallStatus["contentState"];
  isDangling?: boolean;
  danglingReason?: SkillDanglingReason;
  sameNameConflict?: SkillSameNameConflictInfo;
  isSelected: boolean;
  onToggle: () => void;
  onResolveConflict?: (conflict: SkillSameNameConflictInfo) => void;
  platform: SkillPlatform;
  t: TFunction;
}): JSX.Element {
  const pending = isInstalled !== isSelected;
  let status = t("skill.distribution.notInstalled");
  if (pending) {
    if (isSelected) {
      status = t("skill.distribution.pendingInstall");
    } else {
      status = t("skill.distribution.pendingUninstall");
    }
  } else if (isInstalled) {
    status = t("skill.installed");
  }

  let statusLine = status;
  if (isDangling) {
    if (danglingReason === "broken-symlink") {
      statusLine = t("skill.dangling.brokenSymlinkHint");
    } else {
      statusLine = t("skill.dangling.sourceDeletedHint");
    }
  } else if (sameNameConflict) {
    statusLine = t("skill.sameNameConflict.rowHint");
  } else if (isInstalled && !pending && contentState && contentState !== "synced") {
    statusLine = t(`resourceLibrary.content.${contentState}`);
  }

  let rowToneClass = "border-border bg-card hover:bg-accent/40";
  if (isDangling) {
    rowToneClass = "border-destructive/40 bg-destructive/5";
  } else if (sameNameConflict) {
    rowToneClass = "border-amber-500/40 bg-amber-500/5 hover:bg-amber-500/10";
  } else if (isSelected) {
    rowToneClass = "border-primary/60 bg-primary/5";
  }

  let statusTextClass = "text-muted-foreground";
  if (isDangling) {
    statusTextClass = "text-destructive";
  } else if (sameNameConflict) {
    statusTextClass = "text-amber-700 dark:text-amber-300";
  } else if (pending) {
    statusTextClass = "text-primary";
  }

  let buttonTitle: string | undefined;
  if (isDangling) {
    buttonTitle = t("skill.dangling.disabledTooltip");
  }

  const handleClick = () => {
    if (isDangling) {
      return;
    }
    if (sameNameConflict && onResolveConflict) {
      onResolveConflict(sameNameConflict);
      return;
    }
    onToggle();
  };

  return (
    <button
      type="button"
      aria-label={platform.name}
      aria-pressed={isSelected}
      disabled={isBatchInstalling || isDangling}
      title={buttonTitle}
      onClick={handleClick}
      className={`flex w-full min-w-0 items-center gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 ${rowToneClass}`}
    >
      <span
        aria-hidden="true"
        className="flex h-8 w-8 shrink-0 items-center justify-center"
      >
        <PlatformIcon platformId={platform.id} size={28} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-sm font-medium text-foreground">
            {platform.name}
          </span>
          {isDangling && (
            <SkillDanglingBadge testId={`skill-target-dangling-${platform.id}`} />
          )}
          {!isDangling && sameNameConflict && (
            <span
              data-testid={`skill-target-conflict-${platform.id}`}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
            >
              <AlertTriangleIcon aria-hidden="true" className="h-3 w-3" />
              <span>{t("skill.sameNameConflict.rowBadge")}</span>
            </span>
          )}
        </span>
        <span className={`mt-0.5 block text-xs ${statusTextClass}`}>
          {statusLine}
        </span>
        {platform.id === "cherry-studio" && (
          <span className="block text-[11px] text-muted-foreground">
            {t("skill.distribution.copyOnly")}
          </span>
        )}
      </span>
      {!isDangling && sameNameConflict && onResolveConflict && (
        <span className="shrink-0 rounded-md border border-amber-500/40 bg-background/80 px-2 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">
          {t("skill.sameNameConflict.resolveAction")}
        </span>
      )}
      {!isDangling && (!sameNameConflict || !onResolveConflict) && (
        <DistributionCheck checked={isSelected} />
      )}
    </button>
  );
}
