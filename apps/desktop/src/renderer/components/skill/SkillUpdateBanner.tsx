import type { ReactElement } from "react";
import type { TFunction } from "i18next";
import { DownloadIcon, XIcon } from "lucide-react";

export interface SkillUpdateBannerProps {
  updatableCount: number;
  showUpdatesOnly: boolean;
  onToggleShowUpdatesOnly: () => void;
  onDismiss: () => void;
  t: TFunction;
}

/**
 * Proactive top notification strip rendered above the My Skills list when
 * one or more installed Skills have upstream updates available.
 *
 * @param props Updatable count, active filter flag, toggle/dismiss callbacks, and i18n
 * @returns Rendered status banner or `null` when no updates are available
 */
export function SkillUpdateBanner({
  updatableCount,
  showUpdatesOnly,
  onToggleShowUpdatesOnly,
  onDismiss,
  t,
}: SkillUpdateBannerProps): ReactElement | null {
  if (updatableCount <= 0) {
    return null;
  }

  const toggleLabel = showUpdatesOnly
    ? t("skill.showAllSkillsAction", "Show all")
    : t("skill.viewUpdatableSkills", "View updates");
  const dismissLabel = t("skill.dismissUpdateBanner", "Dismiss");

  return (
    <div
      role="status"
      data-testid="skill-update-banner"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-primary/15 bg-primary/[0.06] px-4 py-2 text-xs sm:px-6"
    >
      <div className="flex min-w-0 items-center gap-2 text-foreground">
        <DownloadIcon
          aria-hidden="true"
          className="h-4 w-4 shrink-0 text-primary"
        />
        <span className="min-w-0 break-words font-medium">
          {t("skill.updatesAvailableBanner", {
            count: updatableCount,
            defaultValue: `${updatableCount} Skill updates available`,
          })}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onToggleShowUpdatesOnly}
          aria-pressed={showUpdatesOnly}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
            showUpdatesOnly
              ? "border-primary bg-primary text-white hover:bg-primary/90"
              : "border-primary/30 bg-primary/10 text-primary hover:bg-primary/15"
          }`}
        >
          {toggleLabel}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          title={dismissLabel}
          className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <XIcon aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
