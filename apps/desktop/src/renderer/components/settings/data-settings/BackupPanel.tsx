import { lazy, Suspense } from "react";
import { useDataSettingsControllerContext } from "./useDataSettingsController";
import { DataSettingsSection } from "./DataSettingsSection";
import {
  InboxIcon,
  Loader2Icon,
  RefreshCwIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from "lucide-react";
import { Checkbox } from "../../ui";
import { BackupGuidanceCard } from "./BackupGuidanceCard";

const BackupExportErrorAlert = lazy(() =>
  import("./FullBackupStatusPanel").then((module) => ({
    default: module.BackupExportErrorAlert,
  })),
);

const FullBackupProgressFeedback = lazy(() =>
  import("./FullBackupStatusPanel").then((module) => ({
    default: module.FullBackupProgressFeedback,
  })),
);

export function BackupPanel() {
  const {
    activeSubsection,
    t,
    webRuntime,
    settings,
    upgradeBackups,
    loadingUpgradeBackups,
    scanningRecoverySources,
    upgradeBackupActionId,
    showAllUpgradeBackups,
    setShowAllUpgradeBackups,
    setRestoreCandidate,
    setDeleteCandidate,
    isBackupDropTargetActive,
    setIsBackupDropTargetActive,
    exportScope,
    setExportScope,
    includeFullBackupMedia,
    setIncludeFullBackupMedia,
    isSelectiveExporting,
    isFullBackingUp,
    fullBackupProgress,
    exportError,
    clearExportError,
    refreshRecoveryBackups,
    formatBytes,
    visibleUpgradeBackups,
    hiddenUpgradeBackupsCount,
    handleSelectiveExport,
    handleFullBackup,
    handleImportBackup,
    backupDropDescription,
    handleBackupDrop,
    exportScopeItems,
    DEFAULT_VISIBLE_UPGRADE_BACKUPS,
    EXPANDED_UPGRADE_BACKUP_MAX_HEIGHT,
  } = useDataSettingsControllerContext();

  return (
    <>
      {webRuntime || activeSubsection === "backup" ? (
        <DataSettingsSection title={t("settings.backup")}>
          {/* v0.6.3 #97/#139: end-to-end migration/rollback path, one glance. */}
          {/* 备份迁移回退三步指引。 */}
          <div className="p-4 pb-0">
            <BackupGuidanceCard />
          </div>
          {/* 选择性导出（只导出） */}
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold">
                  {t("settings.selectiveExport")}
                </div>
              </div>
              <button
                type="button"
                disabled={isSelectiveExporting || isFullBackingUp}
                onClick={() => void handleSelectiveExport()}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isSelectiveExporting && (
                  <Loader2Icon
                    className="h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                )}
                {t("settings.export")}
              </button>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              {exportScopeItems.map((item) => {
                const checked = exportScope[item.key];
                return (
                  <button
                    type="button"
                    key={item.key}
                    aria-pressed={checked}
                    onClick={() =>
                      setExportScope((prev) => {
                        if (item.key === "images") {
                          return {
                            ...prev,
                            images: !checked,
                            videos: !checked,
                          };
                        }

                        return {
                          ...prev,
                          [item.key]: !checked,
                        };
                      })
                    }
                    className={`flex items-center gap-3 px-3 py-2 rounded-lg border text-left transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                      checked
                        ? "border-primary/40 bg-primary/5"
                        : "border-border/60 hover:bg-muted/40"
                    }`}
                  >
                    <div className="pointer-events-none">
                      <div aria-hidden="true">
                        <Checkbox
                          checked={checked}
                          onChange={() => {}}
                          ariaLabel={item.label}
                        />
                      </div>
                    </div>
                    <span className="text-sm">{item.label}</span>
                  </button>
                );
              })}
            </div>

            {exportError !== null && exportError.source === "selective" && (
              <Suspense fallback={null}>
                <BackupExportErrorAlert
                  errorNotice={exportError}
                  onDismiss={clearExportError}
                />
              </Suspense>
            )}
          </div>

          {/* 全量备份/恢复 */}
          <div className="p-4 space-y-3 border-t border-border">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-sm font-semibold">
                  {t("settings.fullBackup")}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isFullBackingUp || isSelectiveExporting}
                  onClick={() => void handleFullBackup()}
                  className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                  title={t("settings.fullBackupExport")}
                >
                  {isFullBackingUp && (
                    <Loader2Icon
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  {isFullBackingUp && t("settings.fullBackupExporting")}
                  {!isFullBackingUp && t("settings.fullBackupExport")}
                </button>
                <button
                  type="button"
                  disabled={isFullBackingUp || isSelectiveExporting}
                  onClick={handleImportBackup}
                  title={t("settings.import")}
                  aria-label={t("settings.import")}
                  className="h-9 px-4 rounded-lg bg-muted text-foreground text-sm font-medium hover:bg-muted/80 transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t("settings.import")}
                </button>
              </div>
            </div>

            <div className="space-y-1 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
              <Checkbox
                checked={includeFullBackupMedia}
                onChange={setIncludeFullBackupMedia}
                disabled={isFullBackingUp || isSelectiveExporting}
                label={t("settings.fullBackupIncludeMedia")}
              />
              <p className="pl-6 text-xs leading-5 text-muted-foreground">
                {t("settings.fullBackupIncludeMediaHint")}
              </p>
            </div>

            {(isFullBackingUp ||
              fullBackupProgress !== null ||
              (exportError !== null && exportError.source === "full")) && (
              <Suspense fallback={null}>
                <FullBackupProgressFeedback
                  isExporting={isFullBackingUp}
                  progress={fullBackupProgress}
                  errorNotice={exportError}
                  onDismissError={clearExportError}
                  formatBytes={formatBytes}
                />
              </Suspense>
            )}

            <div
              onDragOver={(event) => {
                event.preventDefault();
                if (
                  Array.from(event.dataTransfer.items).some(
                    (item) => item.kind === "file",
                  )
                ) {
                  setIsBackupDropTargetActive(true);
                }
              }}
              onDragEnter={(event) => {
                event.preventDefault();
                if (
                  Array.from(event.dataTransfer.items).some(
                    (item) => item.kind === "file",
                  )
                ) {
                  setIsBackupDropTargetActive(true);
                }
              }}
              onDragLeave={(event) => {
                if (
                  !event.currentTarget.contains(
                    event.relatedTarget as Node | null,
                  )
                ) {
                  setIsBackupDropTargetActive(false);
                }
              }}
              onDrop={(event) => {
                void handleBackupDrop(event);
              }}
              className={`rounded-xl border border-dashed px-4 py-5 transition-colors ${
                isBackupDropTargetActive
                  ? "border-primary bg-primary/8"
                  : "border-border bg-muted/15"
              }`}
            >
              <div className="flex items-start gap-3">
                <div
                  className={`mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
                    isBackupDropTargetActive
                      ? "bg-primary text-white"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  <InboxIcon className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm font-medium text-foreground">
                    {t("settings.backupDropRestore")}
                  </div>
                  <div className="text-xs leading-5 text-muted-foreground">
                    {backupDropDescription}
                  </div>
                  <div className="text-[11px] text-muted-foreground/80">
                    {t("settings.backupDropRestoreFormats")}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {!webRuntime ? (
            <div className="p-4 space-y-3 border-t border-border">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold">
                    {t("settings.upgradeBackups")}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshRecoveryBackups()}
                  disabled={loadingUpgradeBackups || scanningRecoverySources}
                  className="h-8 shrink-0 whitespace-nowrap px-3 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors flex items-center gap-2 disabled:opacity-50"
                >
                  <RefreshCwIcon
                    className={`w-4 h-4 shrink-0 ${loadingUpgradeBackups || scanningRecoverySources ? "animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  {t("common.refresh")}
                </button>
              </div>

              {upgradeBackups.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border px-4 py-3 text-sm text-muted-foreground">
                  {loadingUpgradeBackups
                    ? t("settings.upgradeBackupsLoading")
                    : t("settings.upgradeBackupsEmpty")}
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/20 px-3 py-2.5">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="font-medium text-foreground">
                        {t(
                          "settings.upgradeBackupsSummary",
                          "{{count}} rollback snapshot(s)",
                          { count: upgradeBackups.length },
                        )}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {showAllUpgradeBackups
                          ? t("settings.upgradeBackupsSummaryExpanded")
                          : hiddenUpgradeBackupsCount > 0
                            ? t(
                                "settings.upgradeBackupsSummaryCollapsed",
                                "Latest {{count}} shown by default",
                                {
                                  count: DEFAULT_VISIBLE_UPGRADE_BACKUPS,
                                },
                              )
                            : t("settings.upgradeBackupsSummaryCompact")}
                      </span>
                    </div>

                    {hiddenUpgradeBackupsCount > 0 ? (
                      <button
                        type="button"
                        aria-expanded={showAllUpgradeBackups}
                        onClick={() =>
                          setShowAllUpgradeBackups((current) => !current)
                        }
                        className="h-8 px-3 rounded-lg bg-background text-sm hover:bg-accent transition-colors inline-flex items-center gap-2"
                      >
                        {showAllUpgradeBackups ? (
                          <ChevronUpIcon
                            className="w-4 h-4"
                            aria-hidden="true"
                          />
                        ) : (
                          <ChevronDownIcon
                            className="w-4 h-4"
                            aria-hidden="true"
                          />
                        )}
                        {showAllUpgradeBackups
                          ? t("common.collapse")
                          : t(
                              "settings.upgradeBackupsShowAll",
                              "Show all {{count}}",
                              { count: upgradeBackups.length },
                            )}
                      </button>
                    ) : null}
                  </div>

                  <div
                    className="space-y-2 overflow-y-auto pr-1"
                    style={{
                      maxHeight:
                        showAllUpgradeBackups &&
                        upgradeBackups.length > DEFAULT_VISIBLE_UPGRADE_BACKUPS
                          ? `${EXPANDED_UPGRADE_BACKUP_MAX_HEIGHT}px`
                          : undefined,
                    }}
                  >
                    {visibleUpgradeBackups.map((backup) => {
                      const busy = upgradeBackupActionId === backup.backupId;
                      return (
                        <div
                          key={backup.backupId}
                          className="rounded-xl border border-border bg-card/60 p-3 space-y-2"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-medium truncate">
                                {backup.manifest.fromVersion}
                                {backup.manifest.toVersion
                                  ? ` -> ${backup.manifest.toVersion}`
                                  : ""}
                              </div>
                              <div className="text-xs text-muted-foreground mt-1 break-all">
                                {backup.backupId}
                              </div>
                            </div>
                            <div className="text-xs text-muted-foreground shrink-0">
                              {formatBytes(backup.sizeBytes)}
                            </div>
                          </div>

                          <div className="text-xs text-muted-foreground space-y-1">
                            <div>
                              {t("settings.upgradeBackupCreatedAt")}：
                              {new Date(
                                backup.manifest.createdAt,
                              ).toLocaleString()}
                            </div>
                            <div>
                              {t("settings.upgradeBackupItems")}：
                              {backup.manifest.copiedItems
                                .filter((item) =>
                                  [
                                    "prompthub.db",
                                    "data",
                                    "config",
                                    "skills",
                                    "workspace",
                                  ].some((k) => item.includes(k)),
                                )
                                .join("、") ||
                                backup.manifest.copiedItems.join("、")}
                            </div>
                          </div>

                          <div className="flex items-center justify-end gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => setDeleteCandidate(backup)}
                              disabled={busy}
                              className="h-8 px-3 rounded-lg bg-muted text-sm hover:bg-muted/80 transition-colors disabled:opacity-50"
                            >
                              {t("common.delete")}
                            </button>
                            <button
                              type="button"
                              onClick={() => setRestoreCandidate(backup)}
                              disabled={busy}
                              className="h-8 px-3 rounded-lg bg-primary text-white text-sm hover:bg-primary/90 transition-colors disabled:opacity-50 flex items-center gap-2"
                            >
                              {busy ? (
                                <Loader2Icon
                                  className="w-4 h-4 animate-spin"
                                  aria-hidden="true"
                                />
                              ) : null}
                              {t("settings.upgradeBackupRestoreAction")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </DataSettingsSection>
      ) : null}
    </>
  );
}
