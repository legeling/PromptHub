import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  Loader2Icon,
  LockIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  TrashIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  AgentConfigBackupListRequest,
  AgentConfigBackupPublicEntry,
} from "@prompthub/shared/types";
import { Checkbox, ConfirmDialog } from "../../ui";
import { useToast } from "../../ui/Toast";
import {
  extractAgentConfigBackupErrorCode,
  formatAgentConfigBackupError,
  formatBackupBytes,
  getAgentBackupDisplayName,
  getBackupUnrestorableReason,
  maskUserHomePath,
} from "./agent-config-backup-utils";

interface AgentConfigBackupListTabProps {
  isActive: boolean;
  refreshToken: number;
}

const ALL_AGENTS_FILTER = "all";

/**
 * 集中配置备份管理标签页：支持按 Agent 筛选、脱敏元数据展示、
 * 受白名单约束的安全恢复以及带最新安全点保护的二次确认删除。
 */
export function AgentConfigBackupListTab({
  isActive,
  refreshToken,
}: AgentConfigBackupListTabProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [selectedAgentId, setSelectedAgentId] = useState(ALL_AGENTS_FILTER);
  const [knownAgentIds, setKnownAgentIds] = useState<string[]>([]);
  const [entries, setEntries] = useState<AgentConfigBackupPublicEntry[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [skippedCorruptCount, setSkippedCorruptCount] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyBackupId, setBusyBackupId] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] =
    useState<AgentConfigBackupPublicEntry | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<AgentConfigBackupPublicEntry | null>(null);
  const [confirmDeleteLatestChecked, setConfirmDeleteLatestChecked] =
    useState(false);

  const requestSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadBackups = useCallback(
    async (agentFilter: string) => {
      const api = window.api?.agent;
      if (!api || typeof api.listConfigBackups !== "function") {
        return;
      }
      requestSeqRef.current += 1;
      const seq = requestSeqRef.current;
      setIsLoading(true);
      setLoadError(null);
      try {
        let request: AgentConfigBackupListRequest = {};
        if (agentFilter !== ALL_AGENTS_FILTER) {
          request = { agentId: agentFilter };
        }
        const response = await api.listConfigBackups(request);
        if (!isMountedRef.current || seq !== requestSeqRef.current) {
          return;
        }
        setEntries(response.entries);
        setTotalCount(response.totalCount);
        setTotalBytes(response.totalBytes);
        setSkippedCorruptCount(response.skippedCorruptCount);
        if (agentFilter === ALL_AGENTS_FILTER) {
          const uniqueIds = Array.from(
            new Set(response.entries.map((item) => item.agentId)),
          );
          setKnownAgentIds(uniqueIds);
        } else {
          setKnownAgentIds((previous) => {
            const merged = new Set(previous);
            for (const item of response.entries) {
              merged.add(item.agentId);
            }
            return Array.from(merged);
          });
        }
      } catch (error) {
        if (!isMountedRef.current || seq !== requestSeqRef.current) {
          return;
        }
        setLoadError(formatAgentConfigBackupError(error, t));
      } finally {
        if (isMountedRef.current && seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [t],
  );

  useEffect(() => {
    if (!isActive) {
      return;
    }
    void loadBackups(selectedAgentId);
  }, [isActive, refreshToken, selectedAgentId, loadBackups]);

  const sortedAgentOptions = useMemo(() => {
    return knownAgentIds
      .map((agentId) => ({
        agentId,
        label: getAgentBackupDisplayName(agentId, t),
      }))
      .sort((left, right) => left.label.localeCompare(right.label));
  }, [knownAgentIds, t]);

  const handleConfirmRestore = async () => {
    if (!pendingRestore || busyBackupId) {
      return;
    }
    const targetEntry = pendingRestore;
    setBusyBackupId(targetEntry.backupId);
    try {
      const response = await window.api.agent.restoreConfigBackup({
        backupId: targetEntry.backupId,
      });
      if (!isMountedRef.current) {
        return;
      }
      setPendingRestore(null);
      let successMessage = t("settings.agentConfigBackup.restoreSuccess", {
        fileName: response.restoredFileName,
      });
      if (response.safetyBackupCreated) {
        successMessage = t(
          "settings.agentConfigBackup.restoreSuccessWithSafety",
          {
            fileName: response.restoredFileName,
          },
        );
      }
      showToast(successMessage, "success");
      await loadBackups(selectedAgentId);
    } catch (error) {
      if (isMountedRef.current) {
        showToast(formatAgentConfigBackupError(error, t), "error");
      }
    } finally {
      if (isMountedRef.current) {
        setBusyBackupId(null);
      }
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || busyBackupId) {
      return;
    }
    const targetEntry = pendingDelete;
    if (targetEntry.isLatestForTarget && !confirmDeleteLatestChecked) {
      return;
    }
    setBusyBackupId(targetEntry.backupId);
    try {
      await window.api.agent.deleteConfigBackup({
        backupId: targetEntry.backupId,
        allowDeleteLatest: targetEntry.isLatestForTarget,
      });
      if (!isMountedRef.current) {
        return;
      }
      setPendingDelete(null);
      setConfirmDeleteLatestChecked(false);
      showToast(t("settings.agentConfigBackup.deleteSuccess"), "success");
      await loadBackups(selectedAgentId);
    } catch (error) {
      if (!isMountedRef.current) {
        return;
      }
      const errorCode = extractAgentConfigBackupErrorCode(error);
      showToast(formatAgentConfigBackupError(error, t), "error");
      if (errorCode === "AGENT_CONFIG_BACKUP_LATEST_PROTECTED") {
        setPendingDelete(null);
        setConfirmDeleteLatestChecked(false);
        await loadBackups(selectedAgentId);
      }
    } finally {
      if (isMountedRef.current) {
        setBusyBackupId(null);
      }
    }
  };

  let refreshIconClass = "h-3.5 w-3.5";
  if (isLoading) {
    refreshIconClass = "h-3.5 w-3.5 animate-spin";
  }

  let deleteDialogMessage = null;
  let deleteConfirmDisabled = false;
  if (pendingDelete) {
    const deleteAgentLabel = getAgentBackupDisplayName(
      pendingDelete.agentId,
      t,
    );
    if (pendingDelete.isLatestForTarget) {
      deleteConfirmDisabled = !confirmDeleteLatestChecked;
      deleteDialogMessage = (
        <div className="space-y-3 text-left">
          <p className="text-sm text-foreground">
            {t("settings.agentConfigBackup.deleteLatestWarning", {
              agent: deleteAgentLabel,
              fileName: pendingDelete.targetFileName,
            })}
          </p>
          <label className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/40 p-3 cursor-pointer">
            <Checkbox
              checked={confirmDeleteLatestChecked}
              onChange={(checked) => setConfirmDeleteLatestChecked(checked)}
              ariaLabel={t("settings.agentConfigBackup.deleteLatestCheckbox")}
              className="mt-0.5 shrink-0"
            />
            <span className="text-xs leading-5 text-foreground">
              {t("settings.agentConfigBackup.deleteLatestCheckbox")}
            </span>
          </label>
        </div>
      );
    } else {
      deleteDialogMessage = t("settings.agentConfigBackup.deleteConfirmDesc", {
        agent: deleteAgentLabel,
        fileName: pendingDelete.targetFileName,
      });
    }
  }

  let restoreDialogMessage = "";
  if (pendingRestore) {
    restoreDialogMessage = t("settings.agentConfigBackup.restoreConfirmDesc", {
      agent: getAgentBackupDisplayName(pendingRestore.agentId, t),
      fileName: pendingRestore.targetFileName,
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card/70 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span
            data-testid="agent-config-backup-summary"
            className="font-medium text-foreground"
          >
            {t("settings.agentConfigBackup.summaryCountAndSize", {
              count: totalCount,
              size: formatBackupBytes(totalBytes),
            })}
          </span>
          <select
            aria-label={t("settings.agentConfigBackup.filterByAgent")}
            value={selectedAgentId}
            onChange={(event) => setSelectedAgentId(event.target.value)}
            disabled={isLoading}
            className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-60"
          >
            <option value={ALL_AGENTS_FILTER}>
              {t("settings.agentConfigBackup.allAgents")}
            </option>
            {sortedAgentOptions.map((option) => (
              <option key={option.agentId} value={option.agentId}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => void loadBackups(selectedAgentId)}
          disabled={isLoading}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/80 disabled:opacity-60"
        >
          <RefreshCwIcon aria-hidden="true" className={refreshIconClass} />
          {t("common.refresh")}
        </button>
      </div>

      {skippedCorruptCount > 0 && (
        <div
          role="status"
          data-testid="agent-config-backup-corrupt-banner"
          className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>
            {t("settings.agentConfigBackup.skippedCorruptNotice", {
              count: skippedCorruptCount,
            })}
          </span>
        </div>
      )}

      {loadError !== null && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadBackups(selectedAgentId)}
            className="shrink-0 rounded-md border border-destructive/30 px-2.5 py-1 text-xs font-medium hover:bg-destructive/10"
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      {isLoading && entries.length === 0 && (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
          <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
          <span>{t("common.loading")}</span>
        </div>
      )}

      {!isLoading && loadError === null && entries.length === 0 && (
        <div className="rounded-xl border border-border bg-card/50 px-6 py-10 text-center">
          <ArchiveIcon
            aria-hidden="true"
            className="mx-auto mb-3 h-8 w-8 text-muted-foreground/50"
          />
          <p className="text-sm font-medium text-foreground">
            {t("settings.agentConfigBackup.emptyTitle")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {t("settings.agentConfigBackup.emptyDesc")}
          </p>
        </div>
      )}

      {entries.length > 0 && (
        <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
          {entries.map((entry) => {
            const agentLabel = getAgentBackupDisplayName(entry.agentId, t);
            const isRowBusy = busyBackupId === entry.backupId;
            let unrestorableReason = "";
            if (!entry.restorable) {
              unrestorableReason = getBackupUnrestorableReason(entry, t);
            }
            let encryptionBadge = (
              <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground">
                {t("settings.agentConfigBackup.plaintextBadge")}
              </span>
            );
            if (entry.encrypted) {
              encryptionBadge = (
                <span className="inline-flex items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                  <LockIcon aria-hidden="true" className="h-3 w-3" />
                  {t("settings.agentConfigBackup.encryptedBadge")}
                </span>
              );
            }

            return (
              <div
                key={entry.backupId}
                data-testid="agent-config-backup-row"
                className="rounded-xl border border-border bg-card/70 p-3.5 space-y-2"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">
                        {agentLabel}
                      </span>
                      {entry.isLatestForTarget && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <ShieldCheckIcon
                            aria-hidden="true"
                            className="h-3 w-3"
                          />
                          {t("settings.agentConfigBackup.latestBadge")}
                        </span>
                      )}
                      {encryptionBadge}
                    </div>
                    <div className="break-all font-mono text-xs text-muted-foreground">
                      {maskUserHomePath(entry.sourcePath) || entry.targetFileName}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>{new Date(entry.createdAt).toLocaleString()}</span>
                      <span>{formatBackupBytes(entry.sizeBytes)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={!entry.restorable || isRowBusy}
                      title={
                        unrestorableReason ||
                        t("settings.agentConfigBackup.restoreAction")
                      }
                      onClick={() => setPendingRestore(entry)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-white transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RotateCcwIcon aria-hidden="true" className="h-3.5 w-3.5" />
                      {t("settings.agentConfigBackup.restoreAction")}
                    </button>
                    <button
                      type="button"
                      disabled={isRowBusy}
                      onClick={() => {
                        setConfirmDeleteLatestChecked(false);
                        setPendingDelete(entry);
                      }}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/80 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
                      {t("common.delete")}
                    </button>
                  </div>
                </div>

                {!entry.restorable && (
                  <p className="text-xs text-muted-foreground">
                    {unrestorableReason}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        isOpen={pendingRestore !== null}
        onClose={() => {
          if (!busyBackupId) {
            setPendingRestore(null);
          }
        }}
        onConfirm={() => {
          void handleConfirmRestore();
        }}
        title={t("settings.agentConfigBackup.restoreConfirmTitle")}
        message={restoreDialogMessage}
        confirmText={t("settings.agentConfigBackup.restoreAction")}
        cancelText={t("common.cancel")}
        isLoading={
          pendingRestore !== null && busyBackupId === pendingRestore.backupId
        }
      />

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        onClose={() => {
          if (!busyBackupId) {
            setPendingDelete(null);
            setConfirmDeleteLatestChecked(false);
          }
        }}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        title={t("settings.agentConfigBackup.deleteConfirmTitle")}
        message={deleteDialogMessage}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        variant="destructive"
        isLoading={
          pendingDelete !== null && busyBackupId === pendingDelete.backupId
        }
        confirmDisabled={deleteConfirmDisabled}
      />
    </div>
  );
}
