import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircleIcon,
  FolderOpenIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  AgentLegacyArtifactExecuteResponse,
  AgentLegacyArtifactPreviewRequest,
  AgentLegacyArtifactPreviewResponse,
  AgentLegacyArtifactPublicEntry,
} from "@prompthub/shared/types";
import { Checkbox, ConfirmDialog } from "../../ui";
import { useToast } from "../../ui/Toast";
import {
  formatAgentConfigBackupError,
  formatBackupBytes,
  formatLegacyItemErrorCode,
  getAgentBackupDisplayName,
  getLegacyArtifactReasonText,
  getLegacyArtifactUiGroup,
  type LegacyArtifactUiGroup,
} from "./agent-config-backup-utils";

interface AgentLegacyArtifactTabProps {
  onMigrationSuccess: () => void;
  onSwitchToBackups: () => void;
}

const GROUP_ORDER: LegacyArtifactUiGroup[] = [
  "migrate",
  "cleanup",
  "protected",
  "readonly",
];

function getGroupMeta(
  group: LegacyArtifactUiGroup,
  t: ReturnType<typeof useTranslation>["t"],
): { title: string; badgeClass: string; interactive: boolean } {
  if (group === "migrate") {
    return {
      title: t("settings.agentConfigBackup.groupMigrate"),
      badgeClass: "border-primary/25 bg-primary/10 text-primary",
      interactive: true,
    };
  }
  if (group === "cleanup") {
    return {
      title: t("settings.agentConfigBackup.groupCleanup"),
      badgeClass:
        "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
      interactive: true,
    };
  }
  if (group === "protected") {
    return {
      title: t("settings.agentConfigBackup.groupProtected"),
      badgeClass:
        "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
      interactive: false,
    };
  }
  return {
    title: t("settings.agentConfigBackup.groupReadonly"),
    badgeClass: "border-border bg-muted/60 text-muted-foreground",
    interactive: false,
  };
}

/**
 * 历史 `*.prompthub-*` 残留扫描与安全迁移标签页：
 * 支持一键扫描内置 54 款 Agent 目录与可选单个项目目录，
 * 按四态清晰分组展示，执行前二次确认并仅向主进程传递 `{ previewId, selectedItemIds }`，
 * 执行结果摘要置顶显示于列表上方。
 */
export function AgentLegacyArtifactTab({
  onMigrationSuccess,
  onSwitchToBackups,
}: AgentLegacyArtifactTabProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [projectDir, setProjectDir] = useState("");
  const [isPickingDir, setIsPickingDir] = useState(false);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [preview, setPreview] =
    useState<AgentLegacyArtifactPreviewResponse | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmExecuteOpen, setConfirmExecuteOpen] = useState(false);
  const [isExecuting, setIsExecuting] = useState(false);
  const [executionResult, setExecutionResult] =
    useState<AgentLegacyArtifactExecuteResponse | null>(null);
  const [executionError, setExecutionError] = useState<string | null>(null);

  const scanSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const runScan = useCallback(
    async (explicitProjectDir?: string) => {
      const api = window.api?.agent;
      if (!api || typeof api.previewLegacyArtifacts !== "function") {
        return;
      }
      scanSeqRef.current += 1;
      const seq = scanSeqRef.current;
      setIsScanning(true);
      setScanError(null);
      setExecutionError(null);

      let dirCandidate = projectDir;
      if (explicitProjectDir !== undefined) {
        dirCandidate = explicitProjectDir;
      }
      const trimmedDir = dirCandidate.trim();
      const request: AgentLegacyArtifactPreviewRequest = {};
      if (trimmedDir.length > 0) {
        request.projectDirs = [trimmedDir];
      }

      try {
        const response = await api.previewLegacyArtifacts(request);
        if (!isMountedRef.current || seq !== scanSeqRef.current) {
          return;
        }
        setPreview(response);
        setExecutionResult(null);
        const defaultSelected = response.entries
          .filter((entry) => {
            const group = getLegacyArtifactUiGroup(entry);
            return group === "migrate" || group === "cleanup";
          })
          .map((entry) => entry.entryId);
        setSelectedIds(defaultSelected);
      } catch (error) {
        if (!isMountedRef.current || seq !== scanSeqRef.current) {
          return;
        }
        setPreview(null);
        setSelectedIds([]);
        setScanError(formatAgentConfigBackupError(error, t));
      } finally {
        if (isMountedRef.current && seq === scanSeqRef.current) {
          setIsScanning(false);
        }
      }
    },
    [projectDir, t],
  );

  const handlePickProjectDir = async () => {
    const picker = window.electron?.selectFolder;
    if (typeof picker !== "function" || isPickingDir || isScanning || isExecuting) {
      return;
    }
    setIsPickingDir(true);
    try {
      const selected = await picker();
      if (!isMountedRef.current) {
        return;
      }
      if (selected) {
        setProjectDir(selected);
        setScanError(null);
      }
    } catch (error) {
      if (isMountedRef.current) {
        showToast(formatAgentConfigBackupError(error, t), "error");
      }
    } finally {
      if (isMountedRef.current) {
        setIsPickingDir(false);
      }
    }
  };

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const groupedEntries = useMemo(() => {
    const groups: Record<LegacyArtifactUiGroup, AgentLegacyArtifactPublicEntry[]> = {
      migrate: [],
      cleanup: [],
      protected: [],
      readonly: [],
    };
    if (!preview) {
      return groups;
    }
    for (const entry of preview.entries) {
      const group = getLegacyArtifactUiGroup(entry);
      groups[group].push(entry);
    }
    return groups;
  }, [preview]);

  const actionableIds = useMemo(() => {
    return [
      ...groupedEntries.migrate.map((entry) => entry.entryId),
      ...groupedEntries.cleanup.map((entry) => entry.entryId),
    ];
  }, [groupedEntries]);

  const selectedStats = useMemo(() => {
    let migrateCount = 0;
    let cleanupCount = 0;
    let hasProjectMigrate = false;
    for (const entry of groupedEntries.migrate) {
      if (selectedIdSet.has(entry.entryId)) {
        migrateCount += 1;
        if (entry.scopeKind === "project") {
          hasProjectMigrate = true;
        }
      }
    }
    for (const entry of groupedEntries.cleanup) {
      if (selectedIdSet.has(entry.entryId)) {
        cleanupCount += 1;
      }
    }
    return { migrateCount, cleanupCount, hasProjectMigrate };
  }, [groupedEntries, selectedIdSet]);

  const toggleEntrySelection = (entryId: string, checked: boolean) => {
    setSelectedIds((previous) => {
      if (checked) {
        if (previous.includes(entryId)) {
          return previous;
        }
        return [...previous, entryId];
      }
      return previous.filter((item) => item !== entryId);
    });
  };

  const handleToggleSelectAll = () => {
    if (selectedIds.length === actionableIds.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(actionableIds);
    }
  };

  const handleConfirmExecute = async () => {
    if (!preview || isExecuting || selectedIds.length === 0) {
      return;
    }
    setIsExecuting(true);
    setExecutionError(null);
    try {
      const response = await window.api.agent.executeLegacyArtifacts({
        previewId: preview.previewId,
        selectedItemIds: selectedIds,
      });
      if (!isMountedRef.current) {
        return;
      }
      setConfirmExecuteOpen(false);
      setExecutionResult(response);
      if (response.migratedCount > 0 || response.deletedCount > 0) {
        onMigrationSuccess();
      }
      showToast(
        t("settings.agentConfigBackup.executeToastDone", {
          migrated: response.migratedCount,
          deleted: response.deletedCount,
        }),
        "success",
      );
    } catch (error) {
      if (!isMountedRef.current) {
        return;
      }
      setConfirmExecuteOpen(false);
      const friendlyMessage = formatAgentConfigBackupError(error, t);
      setExecutionError(friendlyMessage);
      showToast(friendlyMessage, "error");
    } finally {
      if (isMountedRef.current) {
        setIsExecuting(false);
      }
    }
  };

  const hasProjectDirInput = projectDir.trim().length > 0;
  const allActionableSelected =
    actionableIds.length > 0 && selectedIds.length === actionableIds.length;
  let selectAllLabel = t("settings.agentConfigBackup.selectAllActionable");
  if (allActionableSelected) {
    selectAllLabel = t("settings.agentConfigBackup.deselectAllActionable");
  }

  let confirmMessage = (
    <div className="space-y-2.5 text-left">
      <p className="text-sm text-foreground">
        {t("settings.agentConfigBackup.executeConfirmDesc", {
          migrateCount: selectedStats.migrateCount,
          cleanupCount: selectedStats.cleanupCount,
        })}
      </p>
      {selectedStats.hasProjectMigrate && (
        <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("settings.agentConfigBackup.projectArchiveNotice")}
        </p>
      )}
    </div>
  );

  const failedOrRejectedResults = useMemo(() => {
    if (!executionResult) {
      return [];
    }
    return executionResult.results.filter(
      (item) => item.status === "failed" || item.status === "rejected",
    );
  }, [executionResult]);

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card/70 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
            {t("settings.agentConfigBackup.legacyScanIntro")}
          </p>
          <button
            type="button"
            disabled={isScanning || isExecuting}
            onClick={() => void runScan()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isScanning && (
              <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
            )}
            {!isScanning && <SearchIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            {t("settings.agentConfigBackup.scanLegacyAction")}
          </button>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label={t("settings.agentConfigBackup.optionalProjectDirLabel")}
              value={projectDir}
              onChange={(event) => {
                setProjectDir(event.target.value);
                setScanError(null);
              }}
              disabled={isScanning || isExecuting}
              placeholder={t(
                "settings.agentConfigBackup.optionalProjectDirPlaceholder",
              )}
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-60"
            />
            <button
              type="button"
              disabled={isPickingDir || isScanning || isExecuting}
              onClick={() => void handlePickProjectDir()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/80 disabled:opacity-60"
            >
              <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("settings.agentConfigBackup.chooseProjectDir")}
            </button>
            {hasProjectDirInput && (
              <button
                type="button"
                disabled={isScanning || isExecuting}
                onClick={() => {
                  setProjectDir("");
                  setScanError(null);
                }}
                aria-label={t("common.clear")}
                title={t("common.clear")}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground disabled:opacity-60"
              >
                <XIcon aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {hasProjectDirInput && (
            <p
              data-testid="agent-legacy-project-archive-notice"
              className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            >
              {t("settings.agentConfigBackup.projectArchiveNotice")}
            </p>
          )}
        </div>
      </div>

      {scanError !== null && (
        <div
          role="alert"
          data-testid="agent-legacy-scan-error"
          className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>{scanError}</span>
        </div>
      )}

      {executionError !== null && (
        <div
          role="alert"
          data-testid="agent-legacy-execute-error"
          className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>{executionError}</span>
        </div>
      )}

      {executionResult !== null && (
        <div
          data-testid="agent-legacy-execution-summary"
          className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-200">
              <CheckCircleIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              <div className="space-y-1">
                <p className="font-semibold">
                  {t("settings.agentConfigBackup.executeSummaryTitle")}
                </p>
                <p>
                  {t("settings.agentConfigBackup.executeSummaryStats", {
                    migrated: executionResult.migratedCount,
                    deleted: executionResult.deletedCount,
                    freed: formatBackupBytes(executionResult.freedBytes),
                    skipped:
                      executionResult.skippedCount +
                      executionResult.rejectedCount +
                      executionResult.failedCount,
                  })}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                disabled={isScanning || isExecuting}
                onClick={() => void runScan()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60"
              >
                <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
                {t("settings.agentConfigBackup.rescanAction")}
              </button>
              <button
                type="button"
                onClick={onSwitchToBackups}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-white transition-colors hover:bg-primary/90"
              >
                <ArchiveIcon aria-hidden="true" className="h-3.5 w-3.5" />
                {t("settings.agentConfigBackup.viewCentralBackups")}
              </button>
            </div>
          </div>

          {failedOrRejectedResults.length > 0 && (
            <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg border border-border bg-background/80 p-2.5 text-xs text-muted-foreground">
              {failedOrRejectedResults.map((item) => (
                <div key={item.entryId} className="break-all">
                  <span className="font-mono text-foreground">
                    {item.filePath || item.entryId}
                  </span>
                  <span>: {formatLegacyItemErrorCode(item.errorCode, t)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {preview !== null && (
        <div className="space-y-3">
          {preview.truncated && (
            <div
              role="status"
              data-testid="agent-legacy-truncated-banner"
              className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300"
            >
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              <span>{t("settings.agentConfigBackup.truncatedNotice")}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {t("settings.agentConfigBackup.previewStats", {
                roots: preview.scannedRootCount,
                total: preview.entries.length,
                size: formatBackupBytes(preview.summary.totalBytes),
              })}
            </span>
            {actionableIds.length > 0 && (
              <button
                type="button"
                disabled={isExecuting}
                onClick={handleToggleSelectAll}
                className="text-xs font-medium text-primary hover:underline disabled:opacity-50"
              >
                {selectAllLabel}
              </button>
            )}
          </div>

          {preview.entries.length === 0 && (
            <div className="rounded-xl border border-border bg-card/50 px-6 py-8 text-center">
              <ShieldCheckIcon
                aria-hidden="true"
                className="mx-auto mb-2.5 h-7 w-7 text-emerald-600 dark:text-emerald-400"
              />
              <p className="text-sm font-medium text-foreground">
                {t("settings.agentConfigBackup.legacyEmptyTitle")}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("settings.agentConfigBackup.legacyEmptyDesc")}
              </p>
            </div>
          )}

          {preview.entries.length > 0 && (
            <div
              data-testid="agent-legacy-preview-list"
              className="max-h-80 space-y-3 overflow-y-auto pr-1"
            >
              {GROUP_ORDER.map((groupKey) => {
                const groupItems = groupedEntries[groupKey];
                if (groupItems.length === 0) {
                  return null;
                }
                const meta = getGroupMeta(groupKey, t);
                return (
                  <div
                    key={groupKey}
                    data-testid={`agent-legacy-group-${groupKey}`}
                    className="space-y-2"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
                      >
                        {meta.title} ({groupItems.length})
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      {groupItems.map((entry) => {
                        const isChecked =
                          meta.interactive && selectedIdSet.has(entry.entryId);
                        const reasonText = getLegacyArtifactReasonText(entry, t);
                        const agentLabel = getAgentBackupDisplayName(
                          entry.agentId,
                          t,
                        );
                        return (
                          <div
                            key={entry.entryId}
                            data-testid="agent-legacy-entry-row"
                            className="flex items-start gap-3 rounded-xl border border-border bg-card/70 px-3 py-2.5"
                          >
                            <div className="pt-0.5 shrink-0">
                              <Checkbox
                                checked={isChecked}
                                disabled={!meta.interactive || isExecuting}
                                onChange={(checked) =>
                                  toggleEntrySelection(entry.entryId, checked)
                                }
                                ariaLabel={entry.fileName}
                              />
                            </div>
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs font-medium text-foreground break-all">
                                  {entry.fileName}
                                </span>
                                <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                                  <span>{agentLabel}</span>
                                  <span>{formatBackupBytes(entry.sizeBytes)}</span>
                                </div>
                              </div>
                              <div className="break-all font-mono text-[11px] text-muted-foreground">
                                {entry.filePath}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {reasonText}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {actionableIds.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5">
              <span className="text-xs text-muted-foreground">
                {t("settings.agentConfigBackup.selectedSummary", {
                  total: selectedIds.length,
                  migrateCount: selectedStats.migrateCount,
                  cleanupCount: selectedStats.cleanupCount,
                })}
              </span>
              <button
                type="button"
                disabled={selectedIds.length === 0 || isExecuting || isScanning}
                onClick={() => setConfirmExecuteOpen(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isExecuting && (
                  <Loader2Icon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 animate-spin"
                  />
                )}
                {t("settings.agentConfigBackup.executeAction")}
              </button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        isOpen={confirmExecuteOpen}
        onClose={() => {
          if (!isExecuting) {
            setConfirmExecuteOpen(false);
          }
        }}
        onConfirm={() => {
          void handleConfirmExecute();
        }}
        title={t("settings.agentConfigBackup.executeConfirmTitle")}
        message={confirmMessage}
        confirmText={t("settings.agentConfigBackup.executeAction")}
        cancelText={t("common.cancel")}
        isLoading={isExecuting}
      />
    </div>
  );
}
