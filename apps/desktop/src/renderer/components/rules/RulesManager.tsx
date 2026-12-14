import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import {
  RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
  isRuleRollbackIncompleteError,
  type RuleFileId,
} from "@prompthub/shared/types";
import {
  AlertCircleIcon,
  BookOpenIcon,
  FolderIcon,
  FolderOpenIcon,
  HistoryIcon,
  MinusIcon,
  PlusIcon,
  SaveIcon,
  Share2Icon,
  SparklesIcon,
  StoreIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { useRulesStore } from "../../stores/rules.store";
import { useToast } from "../ui/Toast";
import { PlatformIcon } from "../ui/PlatformIcon";
import { generateTextDiff } from "../skill/detail-utils";
import { Button } from "../ui/Button";
import { LazyCommunityShareModal } from "../community-share/LazyCommunityShareModals";
import { CommunityShareStatusBadge } from "../community-share/CommunityShareStatusBadge";
import { useCommunityShareRecord } from "../community-share/useCommunityShareState";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Spinner } from "../ui/Spinner";
import { isWebRuntime } from "../../runtime";
import { RuleAiRewriteDialog } from "./RuleAiRewriteDialog";
import { RuleConflictModal } from "./RuleConflictModal";
import { RuleHistoryDialog } from "./RuleHistoryDialog";
import { RuleMarkdownWorkspace } from "./RuleMarkdownWorkspace";
import { RuleOverrideNoticeBanner } from "./RuleOverrideNoticeBanner";
import { revealRuleFile } from "./rule-open-location";

const LazyRulesCommunityStoreView = lazy(() =>
  import("./RulesCommunityStoreView").then((module) => ({
    default: module.RulesCommunityStoreView,
  })),
);

export interface RulesManagerProps {
  embedded?: boolean;
}

export function RulesManager({ embedded = false }: RulesManagerProps = {}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const activeView = useRulesStore((state) => state.activeView);
  const setActiveView = useRulesStore((state) => state.setActiveView);
  const currentFile = useRulesStore((state) => state.currentFile);
  const draftContent = useRulesStore((state) => state.draftContent);
  const isLoading = useRulesStore((state) => state.isLoading);
  const isSaving = useRulesStore((state) => state.isSaving);
  const isReviewingConflict = useRulesStore(
    (state) => state.isReviewingConflict,
  );
  const isRewriting = useRulesStore((state) => state.isRewriting);
  const error = useRulesStore((state) => state.error);
  const errorCode = useRulesStore((state) => state.errorCode);
  const syncVerificationPendingRuleIds = useRulesStore(
    (state) => state.syncVerificationPendingRuleIds,
  );
  const hasLoadedFiles = useRulesStore((state) => state.hasLoadedFiles);
  const loadFiles = useRulesStore((state) => state.loadFiles);
  const setDraftContent = useRulesStore((state) => state.setDraftContent);
  const deployCurrentRule = useRulesStore((state) => state.deployCurrentRule);
  const reviewCurrentConflict = useRulesStore(
    (state) => state.reviewCurrentConflict,
  );
  const saveCurrentRule = useRulesStore((state) => state.saveCurrentRule);
  const resolveCurrentRuleConflict = useRulesStore(
    (state) => state.resolveCurrentRuleConflict,
  );
  const dismissConflictDialog = useRulesStore(
    (state) => state.dismissConflictDialog,
  );
  const conflictDialogRuleId = useRulesStore(
    (state) => state.conflictDialogRuleId,
  );
  const conflictDialogMode = useRulesStore((state) => state.conflictDialogMode);
  const deleteRuleVersion = useRulesStore((state) => state.deleteRuleVersion);

  const [isAiDialogOpen, setIsAiDialogOpen] = useState(false);
  const [isHistoryDialogOpen, setIsHistoryDialogOpen] = useState(false);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const { record: ruleShareRecord, status: ruleShareStatus } =
    useCommunityShareRecord("rule", currentFile?.id);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    ruleId: string;
    versionId: string;
  } | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isResolvingConflict, setIsResolvingConflict] = useState(false);

  useEffect(() => {
    if (!hasLoadedFiles) {
      void loadFiles();
    }
  }, [hasLoadedFiles, loadFiles]);

  useEffect(() => {
    setIsAiDialogOpen(false);
    setIsHistoryDialogOpen(false);
    setIsShareModalOpen(false);
  }, [currentFile?.id]);

  const isSyncVerificationPending = Boolean(
    currentFile && syncVerificationPendingRuleIds.includes(currentFile.id),
  );
  const canSaveWithoutDraftDiff =
    isSyncVerificationPending || currentFile?.managedExists === false;

  // Dialog visibility is store-controlled (conflictDialogRuleId), not a pure
  // derivation of out-of-sync. Closing only clears the store flag + dismiss list.
  const syncConflictFile =
    currentFile &&
    conflictDialogRuleId === currentFile.id &&
    currentFile.syncStatus === "out-of-sync" &&
    typeof currentFile.targetContent === "string"
      ? currentFile
      : null;

  const handleDismissConflict = () => {
    if (!syncConflictFile || isResolvingConflict || isSaving) {
      return;
    }
    dismissConflictDialog(syncConflictFile.id);
  };

  const hasChanges = currentFile ? draftContent !== currentFile.content : false;
  // The version whose content matches the saved file = "current saved" version
  const currentSavedVersionId = useMemo(() => {
    if (!currentFile?.versions.length) return null;
    return (
      currentFile.versions.find((v) => v.content === currentFile.content)?.id ??
      null
    );
  }, [currentFile]);

  const diffStats = useMemo(() => {
    if (!currentFile) {
      return { added: 0, removed: 0 };
    }
    const diff = generateTextDiff(currentFile.content, draftContent);
    return {
      added: diff.filter((line) => line.type === "add").length,
      removed: diff.filter((line) => line.type === "remove").length,
    };
  }, [currentFile, draftContent]);

  const handleSave = async (forceOverwrite = false) => {
    try {
      const outcome = await saveCurrentRule(
        forceOverwrite ? { forceOverwrite: true } : undefined,
      );
      if (outcome === "conflict") {
        if (forceOverwrite) {
          showToast(
            t(
              "rules.saveConflictExternalUpdated",
              "The external file changed again. Review the updated diff before overwriting.",
            ),
            "warning",
          );
        }
        return;
      }
      if (useRulesStore.getState().currentFile?.syncStatus === "sync-error") {
        showToast(t("rules.targetSyncError"), "error");
        return;
      }
      if (useRulesStore.getState().currentFile?.syncStatus === "out-of-sync") {
        showToast(
          t(
            "rules.saveConflictExternalUpdated",
            "The external file changed again. Review the updated diff before overwriting.",
          ),
          "warning",
        );
        return;
      }
      if (
        useRulesStore.getState().currentFile?.syncStatus === "target-missing"
      ) {
        showToast(
          t(
            "rules.savedTargetMissing",
            "Saved to PromptHub, but the external target file was removed and is not synced.",
          ),
          "warning",
        );
        return;
      }
      showToast(t("toast.saved", "Saved successfully"), "success");
    } catch (saveError) {
      if (isRuleRollbackIncompleteError(saveError)) {
        showToast(
          t(
            "rules.saveRollbackIncomplete",
            "Save failed; the target file may have been updated. Please verify its contents first.",
          ),
          "error",
        );
        return;
      }
      showToast(
        saveError instanceof Error
          ? saveError.message
          : t("common.saveFailed", "Save failed"),
        "error",
      );
    }
  };

  const handleOpenLocation = async () => {
    if (!currentFile?.path) {
      return;
    }

    const result = await revealRuleFile(
      currentFile.path,
      window.electron?.openPath,
    );
    if (!result.success) {
      showToast(
        result.error ||
          t("rules.openLocationFailed", "Failed to open location"),
        "error",
      );
    }
  };

  const handleResolveConflict = async (
    strategy: "use-managed" | "use-target",
  ) => {
    setIsResolvingConflict(true);
    try {
      const outcome = await resolveCurrentRuleConflict(strategy);
      if (outcome === "conflict") {
        showToast(
          t(
            "rules.saveConflictExternalUpdated",
            "The external file changed again. Review the updated diff before overwriting.",
          ),
          "warning",
        );
        return;
      }
      if (useRulesStore.getState().currentFile?.syncStatus === "sync-error") {
        showToast(t("rules.targetSyncError"), "error");
        return;
      }
      if (
        useRulesStore.getState().currentFile?.syncStatus === "target-missing"
      ) {
        showToast(
          t(
            "rules.savedTargetMissing",
            "Saved to PromptHub, but the external target file was removed and is not synced.",
          ),
          "warning",
        );
        return;
      }
      showToast(
        strategy === "use-managed"
          ? t(
              "rules.conflictResolvedUseManaged",
              "Kept the PromptHub version and synced it to the external file",
            )
          : t(
              "rules.conflictResolvedUseTarget",
              "Kept the external file version and synced it to PromptHub",
            ),
        "success",
      );
    } catch (resolveError) {
      if (isRuleRollbackIncompleteError(resolveError)) {
        showToast(
          t(
            "rules.saveRollbackIncomplete",
            "Save failed; the target file may have been updated. Please verify its contents first.",
          ),
          "error",
        );
        return;
      }
      showToast(
        resolveError instanceof Error
          ? resolveError.message
          : t("rules.conflictResolveFailed", "Failed to resolve rule conflict"),
        "error",
      );
    } finally {
      setIsResolvingConflict(false);
    }
  };

  const handleForceOverwriteWithDraft = async () => {
    setIsResolvingConflict(true);
    try {
      await handleSave(true);
    } finally {
      setIsResolvingConflict(false);
    }
  };

  const canShowCommunityStore = !embedded && !isWebRuntime();
  if (canShowCommunityStore && activeView === "store") {
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        }
      >
        <LazyRulesCommunityStoreView />
      </Suspense>
    );
  }

  return (
    <>
      <div className="flex h-full min-h-0 bg-background animate-in fade-in duration-base ease-enter">
        <div className="flex min-w-0 flex-1 flex-col">
          <div
            key={currentFile?.id ?? "rules-empty"}
            className="flex min-h-0 flex-1 flex-col animate-in fade-in slide-in-from-bottom-1 duration-base ease-enter"
          >
            <div className="border-b border-border bg-card px-5 py-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    {currentFile?.platformId === "workspace" ? (
                      <FolderIcon className="h-4 w-4 text-primary" />
                    ) : currentFile ? (
                      <PlatformIcon
                        platformId={currentFile.platformId}
                        size={16}
                        className="h-4 w-4"
                      />
                    ) : (
                      <BookOpenIcon className="h-4 w-4 text-primary" />
                    )}
                    <span className="truncate">
                      {currentFile?.platformName || t("rules.title", "Rules")}
                    </span>
                  </div>
                  <h3
                    className="mt-1.5 truncate text-xl font-semibold text-foreground"
                    title={currentFile?.name}
                  >
                    {currentFile?.name ||
                      t("rules.pathUnknown", "No file selected")}
                  </h3>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  {canShowCommunityStore && (
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="rules-open-store-button"
                      onClick={() => {
                        setActiveView("store");
                      }}
                      className="h-9 rounded-lg font-medium"
                    >
                      <StoreIcon aria-hidden="true" className="h-4 w-4 text-primary" />
                      <span>
                        {t("rules.store.entryShort", {
                          defaultValue: "Community Store",
                        })}
                      </span>
                    </Button>
                  )}
                  <CommunityShareStatusBadge
                    status={ruleShareStatus}
                    version={ruleShareRecord?.version}
                    onClick={() => {
                      setIsShareModalOpen(true);
                    }}
                    testId="rules-detail-share-badge"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="rules-detail-share-button"
                    disabled={!currentFile}
                    onClick={() => {
                      setIsShareModalOpen(true);
                    }}
                    className="h-9 rounded-lg font-medium"
                  >
                    <Share2Icon aria-hidden="true" className="h-4 w-4" />
                    <span>
                      {t("communityShare.entryShort", { defaultValue: "Share" })}
                    </span>
                  </Button>
                  <button
                    type="button"
                    onClick={() => setIsAiDialogOpen(true)}
                    disabled={!currentFile || isRewriting}
                    className="inline-flex h-9 items-center gap-2 rounded-lg border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors hover:border-primary/30 hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <SparklesIcon
                      aria-hidden="true"
                      className="h-4 w-4 text-primary"
                    />
                    {t("rules.aiRewriteAction", "Improve with AI")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsHistoryDialogOpen(true)}
                    disabled={!currentFile}
                    className="inline-flex h-9 items-center gap-2 rounded-lg border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors hover:border-primary/30 hover:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <HistoryIcon
                      aria-hidden="true"
                      className="h-4 w-4 text-primary"
                    />
                    {t("rules.versionTitle", "History")}
                    {currentFile?.versions.length ? (
                      <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                        {currentFile.versions.length}
                      </span>
                    ) : null}
                  </button>
                  {currentFile?.path ? (
                    <button
                      type="button"
                      onClick={() => void handleOpenLocation()}
                      className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      title={t("rules.openLocation", "Open Location")}
                      aria-label={t("rules.openLocation", "Open Location")}
                    >
                      <FolderOpenIcon aria-hidden="true" className="h-4 w-4" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void handleSave()}
                    disabled={
                      !currentFile ||
                      isSaving ||
                      (!hasChanges && !canSaveWithoutDraftDiff)
                    }
                    className="inline-flex h-9 items-center gap-2 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <SaveIcon aria-hidden="true" className="h-4 w-4" />
                    {isSaving
                      ? t("common.saving", "Saving...")
                      : t("rules.saveAndOverwrite", "Save and sync to target")}
                  </button>
                </div>
              </div>

              {currentFile?.path ? (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span
                    className="min-w-0 truncate text-muted-foreground"
                    title={currentFile.path}
                  >
                    {currentFile.path}
                  </span>
                  <span
                    className={
                      hasChanges
                        ? "shrink-0 font-medium text-amber-600 dark:text-amber-400"
                        : "shrink-0 text-muted-foreground"
                    }
                  >
                    {hasChanges
                      ? t(
                          "rules.draftUnsavedStatus",
                          "Draft has unsaved changes",
                        )
                      : t(
                          "rules.draftSyncedStatus",
                          "Draft matches the PromptHub copy",
                        )}
                  </span>
                </div>
              ) : null}

              {currentFile?.syncStatus && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                  <span role="status" className="text-muted-foreground">
                    {isSyncVerificationPending
                      ? t(
                          "rules.targetSyncPendingVerify",
                          "Sync status needs verification",
                        )
                      : t(
                          {
                            "target-missing": "rules.targetMissing",
                            synced: "rules.targetSynced",
                            "out-of-sync": "rules.targetDifferent",
                            "sync-error": "rules.targetSyncError",
                          }[currentFile.syncStatus],
                        )}
                  </span>
                  {currentFile.syncStatus === "target-missing" &&
                    currentFile.path &&
                    currentFile.managedExists && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={hasChanges || isSaving || isLoading}
                        onClick={() => void deployCurrentRule()}
                      >
                        {t("rules.deploySaved")}
                      </Button>
                    )}
                  {currentFile.syncStatus === "out-of-sync" && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={isSaving || isReviewingConflict}
                      onClick={() => void reviewCurrentConflict()}
                    >
                      {t("rules.reviewConflict")}
                    </Button>
                  )}
                  {(isSyncVerificationPending ||
                    currentFile.syncStatus === "sync-error") && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={isSaving || isReviewingConflict}
                      onClick={() => void reviewCurrentConflict()}
                    >
                      {t("rules.recheckSyncStatus", "Recheck status")}
                    </Button>
                  )}
                </div>
              )}

              {currentFile && (
                <RuleOverrideNoticeBanner
                  className="mt-2.5"
                  ruleFileName={currentFile.name}
                  overriddenByFileName={currentFile.overriddenByFileName}
                  overrideRulePath={currentFile.overrideRulePath}
                  onOpenError={(message) => {
                    showToast(message, "error");
                  }}
                />
              )}

              {/* Compact diff stats in middle header when there are changes */}
              {hasChanges ? (
                <div className="mt-3 flex items-center gap-2">
                  <div className="flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                    <PlusIcon className="h-3 w-3" />
                    {diffStats.added} {t("rules.diffAdded", "Added")}
                  </div>
                  <div className="flex items-center gap-1.5 rounded-lg bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive">
                    <MinusIcon className="h-3 w-3" />
                    {diffStats.removed} {t("rules.diffRemoved", "Removed")}
                  </div>
                </div>
              ) : null}
            </div>

            {/* Editor */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
              {error ? (
                <div className="mx-6 mt-4 flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                  <AlertCircleIcon className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    {errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
                      ? t(
                          "rules.saveRollbackIncomplete",
                          "Save failed; the target file may have been updated. Please verify its contents first.",
                        )
                      : error}
                  </div>
                </div>
              ) : null}

              <div className="min-h-0 flex-1">
                {isLoading && !currentFile ? (
                  <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                    {t("common.loading", "Loading...")}
                  </div>
                ) : (
                  <div key="editor" className="h-full min-h-0 overflow-hidden">
                    <RuleMarkdownWorkspace
                      path={currentFile?.path || "RULES.md"}
                      value={draftContent}
                      editable={!isRewriting}
                      isRewriting={isRewriting}
                      onChange={setDraftContent}
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      <LazyCommunityShareModal
        isOpen={isShareModalOpen}
        kind="rule"
        assetId={currentFile?.id ?? null}
        assetTitle={currentFile?.name}
        onClose={() => {
          setIsShareModalOpen(false);
        }}
      />
      <RuleAiRewriteDialog
        isOpen={isAiDialogOpen}
        onClose={() => setIsAiDialogOpen(false)}
      />
      <RuleHistoryDialog
        currentContent={draftContent}
        currentSavedVersionId={currentSavedVersionId}
        isOpen={isHistoryDialogOpen}
        onClose={() => setIsHistoryDialogOpen(false)}
        onDelete={(versionId) => {
          if (!currentFile) return;
          setDeleteConfirm({ ruleId: currentFile.id, versionId });
        }}
        onRestore={(version) => {
          setDraftContent(version.content);
          setIsHistoryDialogOpen(false);
          showToast(
            t("rules.versionRestoreDone", "Snapshot restored to draft"),
            "success",
          );
        }}
        versions={currentFile?.versions ?? []}
      />
      <ConfirmDialog
        isOpen={deleteConfirm !== null}
        onClose={() => setDeleteConfirm(null)}
        onConfirm={() => {
          if (!deleteConfirm) return;
          setIsDeleting(true);
          void (async () => {
            try {
              await deleteRuleVersion(
                deleteConfirm.ruleId as RuleFileId,
                deleteConfirm.versionId,
              );
              showToast(t("rules.versionDeleteDone"), "success");
            } catch {
              showToast(t("common.error"), "error");
            } finally {
              setIsDeleting(false);
              setDeleteConfirm(null);
            }
          })();
        }}
        title={t("rules.versionDeleteAction")}
        message={t("rules.versionDeleteConfirmMessage")}
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        variant="destructive"
        isLoading={isDeleting}
      />
      <RuleConflictModal
        conflictFile={syncConflictFile}
        draftContent={draftContent}
        isBusy={isResolvingConflict || isSaving}
        mode={conflictDialogMode ?? "sync"}
        onDismiss={handleDismissConflict}
        onForceSaveDraft={handleForceOverwriteWithDraft}
        onResolveSyncConflict={handleResolveConflict}
      />
    </>
  );
}
