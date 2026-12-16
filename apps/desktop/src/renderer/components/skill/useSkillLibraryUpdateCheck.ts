import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { TFunction } from "i18next";
import type { RegistrySkill, Skill } from "@prompthub/shared/types";
import { getRemoteStoreSkills } from "../../services/remote-store-entry";
import {
  checkInstalledSkillsRemoteUpdatesBatch,
  getSkillRemoteUpdateCacheVersion,
  hasStaleTrackableSkills,
  mergeSkillsWithUpdates,
  subscribeSkillRemoteUpdateCache,
} from "../../services/skill-library-batch-update";
import { getSkillsWithStoreUpdates } from "../../services/skill-library-update-status";
import type { SkillState } from "../../stores/skill/skill-store-types";

export interface UseSkillLibraryUpdateCheckOptions {
  skills: Skill[];
  registrySkills: RegistrySkill[];
  remoteStoreEntries: SkillState["remoteStoreEntries"];
  enabled: boolean;
  t: TFunction;
  showToast: (
    message: string,
    type?: "success" | "warning" | "error" | "info",
  ) => void;
  onResetLibraryFilters?: () => void;
}

export interface UseSkillLibraryUpdateCheckResult {
  skillsWithUpdates: Set<string>;
  updatableCount: number;
  isCheckingUpdates: boolean;
  showUpdatesOnly: boolean;
  isBannerVisible: boolean;
  handleManualCheckUpdates: () => Promise<void>;
  handleToggleShowUpdatesOnly: () => void;
  handleDismissBanner: () => void;
  resetShowUpdatesOnly: () => void;
}

/**
 * Coordinate read-only batch Skill upstream update checks, session TTL caching,
 * banner state, and one-click updatable filtering for the My Skills view.
 *
 * @param options Library skills, catalog state, view activation flag, i18n, and toast handler
 * @returns Merged updatable IDs, banner visibility state, and user interaction handlers
 */
export function useSkillLibraryUpdateCheck({
  skills,
  registrySkills,
  remoteStoreEntries,
  enabled,
  t,
  showToast,
  onResetLibraryFilters,
}: UseSkillLibraryUpdateCheckOptions): UseSkillLibraryUpdateCheckResult {
  const cacheVersion = useSyncExternalStore(
    subscribeSkillRemoteUpdateCache,
    getSkillRemoteUpdateCacheVersion,
    getSkillRemoteUpdateCacheVersion,
  );

  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [showUpdatesOnly, setShowUpdatesOnly] = useState(false);
  const [isBannerDismissed, setIsBannerDismissed] = useState(false);
  const manualCheckInFlightRef = useRef(false);
  const prevUpdatableCountRef = useRef(0);

  const allRegistrySkills = useMemo(
    () => [
      ...(registrySkills ?? []),
      ...Object.values(remoteStoreEntries).flatMap((entry) =>
        getRemoteStoreSkills(entry),
      ),
    ],
    [registrySkills, remoteStoreEntries],
  );

  const catalogUpdatableIds = useMemo(
    () => getSkillsWithStoreUpdates(skills, allRegistrySkills),
    [allRegistrySkills, skills],
  );

  const skillsWithUpdates = useMemo(() => {
    void cacheVersion;
    return mergeSkillsWithUpdates(skills, catalogUpdatableIds);
  }, [cacheVersion, catalogUpdatableIds, skills]);

  const updatableCount = skillsWithUpdates.size;
  const effectiveShowUpdatesOnly = showUpdatesOnly && updatableCount > 0;
  const isBannerVisible = enabled && updatableCount > 0 && !isBannerDismissed;

  useEffect(() => {
    if (updatableCount === 0) {
      setShowUpdatesOnly(false);
      setIsBannerDismissed(false);
    } else if (updatableCount > prevUpdatableCountRef.current) {
      setIsBannerDismissed(false);
    }
    prevUpdatableCountRef.current = updatableCount;
  }, [updatableCount]);

  useEffect(() => {
    if (!enabled || skills.length === 0) {
      return;
    }
    const registryState = { registrySkills, remoteStoreEntries };
    if (!hasStaleTrackableSkills(skills, registryState)) {
      return;
    }
    void checkInstalledSkillsRemoteUpdatesBatch(skills, registryState, {
      force: false,
    });
  }, [enabled, registrySkills, remoteStoreEntries, skills]);

  const handleManualCheckUpdates = useCallback(async () => {
    if (manualCheckInFlightRef.current) {
      return;
    }
    manualCheckInFlightRef.current = true;
    setIsCheckingUpdates(true);
    try {
      const registryState = { registrySkills, remoteStoreEntries };
      const summary = await checkInstalledSkillsRemoteUpdatesBatch(
        skills,
        registryState,
        { force: true },
      );
      const latestMergedCount = mergeSkillsWithUpdates(
        skills,
        catalogUpdatableIds,
      ).size;

      if (latestMergedCount > 0) {
        setIsBannerDismissed(false);
        if (summary.unavailableCount > 0) {
          showToast(
            t("skill.batchCheckUpdatesFoundWithUnavailable", {
              count: latestMergedCount,
              unavailable: summary.unavailableCount,
              defaultValue:
                "{{count}} Skill updates available ({{unavailable}} sources unavailable)",
            }),
            "info",
          );
        } else {
          showToast(
            t("skill.batchCheckUpdatesFound", {
              count: latestMergedCount,
              defaultValue: "{{count}} Skill updates available",
            }),
            "info",
          );
        }
        return;
      }

      if (summary.unavailableCount > 0) {
        showToast(
          t("skill.batchCheckUpdatesPartialUnavailable", {
            unavailable: summary.unavailableCount,
            defaultValue:
              "No updates found; {{unavailable}} sources could not be reached",
          }),
          "warning",
        );
        return;
      }

      const hasAnyCatalogTracked = skills.some(
        (skill) =>
          skill.source_binding_state !== "detached" &&
          Boolean(skill.registry_slug),
      );
      if (summary.trackableCount === 0 && !hasAnyCatalogTracked) {
        showToast(
          t(
            "skill.batchCheckUpdatesNoneTrackable",
            "No installed Skills have a tracked remote source",
          ),
          "info",
        );
        return;
      }

      showToast(
        t(
          "skill.batchCheckUpdatesAllUpToDate",
          "All tracked Skills are up to date",
        ),
        "success",
      );
    } finally {
      manualCheckInFlightRef.current = false;
      setIsCheckingUpdates(false);
    }
  }, [catalogUpdatableIds, registrySkills, remoteStoreEntries, showToast, skills, t]);

  const handleToggleShowUpdatesOnly = useCallback(() => {
    if (effectiveShowUpdatesOnly) {
      setShowUpdatesOnly(false);
      return;
    }
    if (updatableCount > 0) {
      onResetLibraryFilters?.();
      setShowUpdatesOnly(true);
    }
  }, [effectiveShowUpdatesOnly, onResetLibraryFilters, updatableCount]);

  const handleDismissBanner = useCallback(() => {
    setIsBannerDismissed(true);
    setShowUpdatesOnly(false);
  }, []);

  const resetShowUpdatesOnly = useCallback(() => {
    setShowUpdatesOnly(false);
  }, []);

  return {
    skillsWithUpdates,
    updatableCount,
    isCheckingUpdates,
    showUpdatesOnly: effectiveShowUpdatesOnly,
    isBannerVisible,
    handleManualCheckUpdates,
    handleToggleShowUpdatesOnly,
    handleDismissBanner,
    resetShowUpdatesOnly,
  };
}
