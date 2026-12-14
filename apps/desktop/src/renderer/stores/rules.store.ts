import type { PreparedWorkspaceRefresh } from "../services/local-data-refresh";
import { useSettingsStore } from "./settings.store";
import { create } from "zustand";
import { scheduleAllSaveSync } from "../services/webdav-save-sync";
import {
  refreshCommunityShareRecordIfShared,
  refreshCommunityShareRecordsIfLoaded,
} from "../components/community-share/useCommunityShareState";
import { getOrderedGlobalRuleFiles } from "../services/rule-platform-order";
import {
  isCompleteRuleAIModel,
  resolveRuleAIModel,
} from "../services/rule-ai-models";
import {
  captureCurrentUnsavedDraft,
  clearUnsavedDraftForRule,
  isUnmanagedExistingFile,
  precheckPendingVerificationBeforeSave,
  refreshRuleStateAfterSaveFailure,
  syncUnsavedDraftMap,
} from "./rules-store-recovery";
import {
  RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
  isRuleRollbackIncompleteError,
  isRuleSaveConflictResult,
  type CreateRuleProjectInput,
  type RuleConflictResolutionStrategy,
  type RuleFileContent,
  type RuleFileDescriptor,
  type RuleFileId,
  type RuleMissingCleanupResult,
  type SaveRuleOptions,
} from "@prompthub/shared/types";

export type RuleConflictDialogMode = "sync" | "save";
export type RuleSaveOutcome = "saved" | "conflict";
export type RulesWorkspaceView = "editor" | "store";

function isOutOfSyncRule(file: RuleFileContent | null | undefined): boolean {
  return (
    file?.syncStatus === "out-of-sync" && typeof file.targetContent === "string"
  );
}

interface RulesState {
  availableFiles: RuleFileDescriptor[];
  files: RuleFileDescriptor[];
  activeView: RulesWorkspaceView;
  selectedRuleId: RuleFileId | null;
  currentFile: RuleFileContent | null;
  /** Explicit conflict dialog target. Not derived from out-of-sync alone. */
  conflictDialogRuleId: RuleFileId | null;
  /** Distinguishes read/deploy sync conflicts from draft save conflicts. */
  conflictDialogMode: RuleConflictDialogMode | null;
  /** Rules the user closed without resolving; do not auto-prompt again this session. */
  dismissedConflictRuleIds: RuleFileId[];
  /** Rules that hit an external-deletion (v1:missing) conflict and await explicit recreate confirmation. */
  pendingDeletionConfirmRuleIds: RuleFileId[];
  /** Rules whose save/resolve rollback was incomplete and disk status could not be verified yet. */
  syncVerificationPendingRuleIds: RuleFileId[];
  searchQuery: string;
  draftContent: string;
  unsavedDraftsByRuleId: Record<string, string>;
  aiInstruction: string;
  aiSummary: string | null;
  isLoading: boolean;
  isSaving: boolean;
  isReviewingConflict: boolean;
  isRewriting: boolean;
  error: string | null;
  errorCode: typeof RULE_ROLLBACK_INCOMPLETE_ERROR_CODE | null;
  hasLoadedFiles: boolean;
  refreshFromSync: () => Promise<void>;
  prepareWorkspaceRefresh: () => Promise<PreparedWorkspaceRefresh>;
  loadFiles: (options?: {
    force?: boolean;
    selectInitial?: boolean;
  }) => Promise<void>;
  selectRule: (ruleId: RuleFileId) => Promise<void>;
  setActiveView: (view: RulesWorkspaceView) => void;
  setSearchQuery: (query: string) => void;
  setDraftContent: (content: string) => void;
  clearUnsavedDraft: (
    ruleId: RuleFileId,
    options?: { reloadIfSelected?: boolean },
  ) => void;
  setAiInstruction: (instruction: string) => void;
  createRule: (ruleId: RuleFileId) => Promise<RuleSaveOutcome>;
  deployCurrentRule: () => Promise<void>;
  reviewCurrentConflict: () => Promise<void>;
  saveCurrentRule: (options?: SaveRuleOptions) => Promise<RuleSaveOutcome>;
  resolveCurrentRuleConflict: (
    strategy: RuleConflictResolutionStrategy,
  ) => Promise<RuleSaveOutcome>;
  dismissConflictDialog: (ruleId?: RuleFileId | null) => void;
  rewriteCurrentRule: (modelId?: string) => Promise<void>;
  deleteRuleVersion: (ruleId: RuleFileId, versionId: string) => Promise<void>;
  addProjectRule: (input: CreateRuleProjectInput) => Promise<void>;
  removeProjectRule: (projectId: string) => Promise<void>;
  cleanupMissingProjectRules: (
    ruleIds: string[],
  ) => Promise<RuleMissingCleanupResult>;
  getSidebarSections: () => Array<{
    id: "global" | "project";
    title: string;
    items: Array<{
      id: RuleFileId;
      type: "global" | "project";
      platformId: RuleFileDescriptor["platformId"];
      file: RuleFileDescriptor;
      path: string;
      exists: boolean;
      active: boolean;
      canRemove: boolean;
      projectId: string | null;
      description: string;
      icon: string;
      badge: string | null;
      name: string;
    }>;
  }>;
  getProjectRuleCount: () => number;
  getGlobalRuleCount: () => number;
  getProjectRuleItems: () => Array<{
    id: RuleFileId;
    type: "project";
    platformId: RuleFileDescriptor["platformId"];
    file: RuleFileDescriptor;
    path: string;
    exists: boolean;
    active: boolean;
    canRemove: boolean;
    projectId: string | null;
    description: string;
    icon: string;
    badge: string | null;
    name: string;
  }>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function filterVisibleRuleFiles(
  files: RuleFileDescriptor[],
): RuleFileDescriptor[] {
  const settings = useSettingsStore.getState();
  const disabledPlatformIds = settings.disabledPlatformIds ?? [];
  const disabledSet = new Set(disabledPlatformIds);

  return files.filter((file) => {
    if (file.id.startsWith("project:")) {
      return true;
    }

    return !disabledSet.has(file.platformId);
  });
}

/**
 * 更新或追加规则描述符列表中的目标项，确保首次创建尚未在扫描列表里的全局规则后可立即命中并进入编辑器。
 *
 * @param files - 现有规则描述符列表
 * @param updated - 最新保存或部署后的规则描述符
 * @returns 更新后的规则描述符列表
 * @throws {Error} 本函数不主动抛出异常
 */
function updateRuleDescriptor(
  files: RuleFileDescriptor[],
  updated: RuleFileDescriptor,
): RuleFileDescriptor[] {
  const existsInList = files.some((file) => file.id === updated.id);
  if (!existsInList) {
    return [...files, updated];
  }
  return files.map((file) => {
    if (file.id === updated.id) {
      return updated;
    }
    return file;
  });
}

const rulesRecoveryHelpers = {
  filterVisibleRuleFiles,
  updateRuleDescriptor,
  getErrorMessage,
};

let latestLoadFilesRequestId = 0;
let latestSelectRuleRequestId = 0;
let latestReviewConflictRequestId = 0;

export const useRulesStore = create<RulesState>((set, get) => ({
  availableFiles: [],
  files: [],
  activeView: "editor",
  selectedRuleId: null,
  currentFile: null,
  conflictDialogRuleId: null,
  conflictDialogMode: null,
  dismissedConflictRuleIds: [],
  pendingDeletionConfirmRuleIds: [],
  syncVerificationPendingRuleIds: [],
  searchQuery: "",
  draftContent: "",
  unsavedDraftsByRuleId: {},
  aiInstruction: "",
  aiSummary: null,
  isLoading: false,
  isSaving: false,
  isReviewingConflict: false,
  isRewriting: false,
  error: null,
  errorCode: null,
  hasLoadedFiles: false,

  prepareWorkspaceRefresh: async () => {
    const before = get();
    const requestId = latestLoadFilesRequestId;
    const selectionRequestId = latestSelectRuleRequestId;
    const allFiles = await window.api.rules.scan();
    const files = filterVisibleRuleFiles(allFiles);
    const selectedRuleId = files.some(
      (file) => file.id === before.selectedRuleId,
    )
      ? before.selectedRuleId
      : null;
    const currentFile = selectedRuleId
      ? await window.api.rules.read(selectedRuleId)
      : null;
    return {
      isCurrent: () =>
        requestId === latestLoadFilesRequestId &&
        selectionRequestId === latestSelectRuleRequestId &&
        get().selectedRuleId === before.selectedRuleId &&
        get().currentFile === before.currentFile &&
        get().draftContent === before.draftContent,
      commit: () => {
        latestLoadFilesRequestId += 1;
        latestSelectRuleRequestId += 1;
        set({
          availableFiles: allFiles,
          files,
          selectedRuleId,
          currentFile,
          draftContent: currentFile?.content ?? "",
          unsavedDraftsByRuleId: clearUnsavedDraftForRule(
            get().unsavedDraftsByRuleId,
            selectedRuleId,
          ),
          hasLoadedFiles: true,
          isLoading: false,
          error: null,
          errorCode: null,
          conflictDialogRuleId: isOutOfSyncRule(currentFile)
            ? selectedRuleId
            : null,
          conflictDialogMode: isOutOfSyncRule(currentFile) ? "sync" : null,
          pendingDeletionConfirmRuleIds: [],
          syncVerificationPendingRuleIds: [],
        });
        return !!before.selectedRuleId && !selectedRuleId;
      },
    };
  },

  refreshFromSync: async () => {
    const before = get();
    const allFiles = await window.api.rules.list();
    set({availableFiles:allFiles,files:filterVisibleRuleFiles(allFiles),hasLoadedFiles:true});
    if (get().selectedRuleId !== before.selectedRuleId || get().draftContent !== before.draftContent) return;
    // Preserve an unsaved editor draft while refreshing the committed inventory.
    if (before.currentFile && before.draftContent !== before.currentFile.content) return;
    if (before.selectedRuleId && allFiles.some(file => file.id === before.selectedRuleId)) {
      set({currentFile:null});
      await get().selectRule(before.selectedRuleId);
    } else set({selectedRuleId:null,currentFile:null,draftContent:""});
  },

  loadFiles: async (options) => {
    if ((get().hasLoadedFiles || get().isLoading) && !options?.force) {
      return;
    }

    const requestId = ++latestLoadFilesRequestId;
    set({ isLoading: true, error: null });
    try {
      const allFiles = options?.force
        ? await window.api.rules.scan()
        : await window.api.rules.list();
      const files = filterVisibleRuleFiles(allFiles);
      if (requestId !== latestLoadFilesRequestId) {
        return;
      }
      const stateBeforeUpdate = get();
      const capturedDrafts = captureCurrentUnsavedDraft(stateBeforeUpdate);
      const isFreshInitialLoad =
        !stateBeforeUpdate.hasLoadedFiles &&
        stateBeforeUpdate.selectedRuleId === null &&
        stateBeforeUpdate.currentFile === null;
      const nextUnsavedDrafts = isFreshInitialLoad ? {} : capturedDrafts;
      const currentSelectedRuleId = stateBeforeUpdate.selectedRuleId;
      const selectedRuleId =
        currentSelectedRuleId &&
        files.some((file) => file.id === currentSelectedRuleId)
          ? currentSelectedRuleId
          : options?.selectInitial === false
            ? null
            : (files[0]?.id ?? null);
      const keepCurrentRuleUnchanged =
        options?.selectInitial === false &&
        selectedRuleId !== null &&
        stateBeforeUpdate.currentFile?.id === selectedRuleId;
      set({
        availableFiles: allFiles,
        files,
        selectedRuleId,
        unsavedDraftsByRuleId: nextUnsavedDrafts,
        isLoading: false,
        hasLoadedFiles: true,
      });

      if (selectedRuleId && options?.selectInitial !== false) {
        // When force-scanning, clear currentFile so selectRule's early-return guard
        // doesn't skip re-reading the file from disk.
        if (options?.force) {
          set({
            currentFile: null,
            conflictDialogRuleId: null,
            conflictDialogMode: null,
          });
        }
        await get().selectRule(selectedRuleId);
      } else if (!keepCurrentRuleUnchanged) {
        set({
          currentFile: null,
          draftContent: "",
          conflictDialogRuleId: null,
          conflictDialogMode: null,
        });
      }
      if (options?.force) {
        refreshCommunityShareRecordsIfLoaded();
      }
    } catch (error) {
      if (requestId === latestLoadFilesRequestId) {
        set({ isLoading: false, error: getErrorMessage(error) });
      }
    }
  },

  setActiveView: (view) => {
    set({ activeView: view });
  },

  selectRule: async (ruleId) => {
    const currentState = get();
    if (currentState.activeView !== "editor") {
      set({ activeView: "editor" });
    }
    if (
      currentState.selectedRuleId === ruleId &&
      currentState.currentFile?.id === ruleId
    ) {
      return;
    }

    const requestId = ++latestSelectRuleRequestId;
    latestReviewConflictRequestId += 1;
    const isPendingVerification =
      currentState.syncVerificationPendingRuleIds.includes(ruleId);
    const preservedDrafts = captureCurrentUnsavedDraft(currentState);
    set({
      selectedRuleId: ruleId,
      unsavedDraftsByRuleId: preservedDrafts,
      isLoading: true,
      isReviewingConflict: false,
      error: isPendingVerification ? currentState.error : null,
      errorCode: isPendingVerification ? currentState.errorCode : null,
      aiSummary: null,
      // Close any previous rule's conflict dialog while loading the next rule.
      conflictDialogRuleId: null,
      conflictDialogMode: null,
    });
    try {
      // 待核对规则严禁触发普通 read() 自动导入磁盘内容写入历史，必须严格只读检查。
      const file = isPendingVerification
        ? await window.api.rules.read(ruleId, { readonly: true })
        : await window.api.rules.read(ruleId);
      if (
        requestId !== latestSelectRuleRequestId ||
        get().selectedRuleId !== ruleId
      ) {
        return;
      }
      const keepPending =
        isPendingVerification &&
        (file.syncStatus === "sync-error" ||
          (isUnmanagedExistingFile(file) && file.syncStatus === "synced"));
      const effectiveFile: RuleFileContent = keepPending
        ? { ...file, syncStatus: "sync-error" }
        : file;
      const dismissed = get().dismissedConflictRuleIds;
      const shouldPromptConflict =
        !keepPending &&
        isOutOfSyncRule(effectiveFile) &&
        !dismissed.includes(effectiveFile.id);
      const savedDraft = get().unsavedDraftsByRuleId[effectiveFile.id];
      const nextDraftContent =
        savedDraft !== undefined ? savedDraft : effectiveFile.content;
      set({
        currentFile: effectiveFile,
        draftContent: nextDraftContent,
        unsavedDraftsByRuleId: syncUnsavedDraftMap(
          get().unsavedDraftsByRuleId,
          effectiveFile.id,
          effectiveFile.content,
          nextDraftContent,
        ),
        isLoading: false,
        conflictDialogRuleId: shouldPromptConflict ? effectiveFile.id : null,
        conflictDialogMode: shouldPromptConflict ? "sync" : null,
        pendingDeletionConfirmRuleIds: get().pendingDeletionConfirmRuleIds.filter(
          (id) => id !== effectiveFile.id,
        ),
        syncVerificationPendingRuleIds: keepPending
          ? get().syncVerificationPendingRuleIds
          : get().syncVerificationPendingRuleIds.filter(
              (id) => id !== effectiveFile.id,
            ),
        errorCode: keepPending ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE : null,
      });
    } catch (error) {
      if (
        requestId === latestSelectRuleRequestId &&
        get().selectedRuleId === ruleId
      ) {
        set({ isLoading: false, error: getErrorMessage(error) });
      }
    }
  },

  setSearchQuery: (query) => set({ searchQuery: query }),

  setDraftContent: (content) =>
    set((state) => {
      const activeId = state.currentFile?.id ?? state.selectedRuleId;
      const savedContent =
        state.currentFile && state.currentFile.id === activeId
          ? state.currentFile.content
          : undefined;
      return {
        draftContent: content,
        unsavedDraftsByRuleId: syncUnsavedDraftMap(
          state.unsavedDraftsByRuleId,
          activeId,
          savedContent,
          content,
        ),
      };
    }),

  clearUnsavedDraft: (ruleId, options) =>
    set((state) => {
      const nextDrafts = clearUnsavedDraftForRule(
        state.unsavedDraftsByRuleId,
        ruleId,
      );
      const shouldResetCurrent =
        options?.reloadIfSelected === true && state.currentFile?.id === ruleId;
      return {
        unsavedDraftsByRuleId: nextDrafts,
        ...(shouldResetCurrent
          ? {
              currentFile: null,
              draftContent: "",
              conflictDialogRuleId: null,
              conflictDialogMode: null,
            }
          : {}),
      };
    }),

  setAiInstruction: (instruction) => set({ aiInstruction: instruction }),

  createRule: async (ruleId) => {
    set({ isSaving: true, error: null, errorCode: null });
    try {
      const result = await window.api.rules.save(ruleId, "");
      if (isRuleSaveConflictResult(result)) {
        const targetExists =
          result.descriptor?.exists ??
          result.targetFingerprint !== "v1:missing";
        const existingDescriptor =
          get().availableFiles.find((file) => file.id === ruleId) ??
          result.descriptor;
        const conflictDescriptor: RuleFileDescriptor = existingDescriptor
          ? {
              ...existingDescriptor,
              exists: targetExists,
              syncStatus: "out-of-sync",
            }
          : {
              id: ruleId,
              platformId: "workspace",
              platformName: ruleId,
              platformIcon: "FileText",
              platformDescription: "",
              name: result.targetPath.split(/[\\/]/).pop() || ruleId,
              description: "",
              path: result.targetPath,
              targetPath: result.targetPath,
              exists: targetExists,
              group: "workspace",
              syncStatus: "out-of-sync",
            };
        const conflictFile: RuleFileContent = {
          ...conflictDescriptor,
          content: "",
          managedExists: false,
          targetContent: result.targetContent,
          targetFingerprint: result.targetFingerprint,
          versions: [],
        };
        const availableFiles = updateRuleDescriptor(
          get().availableFiles,
          conflictDescriptor,
        );
        set({
          availableFiles,
          files: filterVisibleRuleFiles(availableFiles),
          selectedRuleId: conflictFile.id,
          currentFile: conflictFile,
          draftContent: "",
          isSaving: false,
          conflictDialogRuleId: conflictFile.id,
          conflictDialogMode: "save",
          dismissedConflictRuleIds: get().dismissedConflictRuleIds.filter(
            (id) => id !== conflictFile.id,
          ),
          pendingDeletionConfirmRuleIds: !targetExists
            ? Array.from(
                new Set([
                  ...get().pendingDeletionConfirmRuleIds,
                  conflictFile.id,
                ]),
              )
            : get().pendingDeletionConfirmRuleIds.filter(
                (id) => id !== conflictFile.id,
              ),
        });
        return "conflict";
      }

      const availableFiles = updateRuleDescriptor(
        get().availableFiles,
        result,
      );
      const postSaveConflict = isOutOfSyncRule(result);
      set({
        availableFiles,
        files: filterVisibleRuleFiles(availableFiles),
        selectedRuleId: result.id,
        currentFile: result,
        draftContent: result.content,
        unsavedDraftsByRuleId: clearUnsavedDraftForRule(
          get().unsavedDraftsByRuleId,
          result.id,
        ),
        isSaving: false,
        conflictDialogRuleId: postSaveConflict ? result.id : null,
        conflictDialogMode: postSaveConflict ? "sync" : null,
        dismissedConflictRuleIds: get().dismissedConflictRuleIds.filter(
          (id) => id !== result.id,
        ),
        pendingDeletionConfirmRuleIds: get().pendingDeletionConfirmRuleIds.filter(
          (id) => id !== result.id,
        ),
        syncVerificationPendingRuleIds:
          get().syncVerificationPendingRuleIds.filter((id) => id !== result.id),
      });
      scheduleAllSaveSync("rules:create");
      return "saved";
    } catch (error) {
      const rollbackIncomplete = isRuleRollbackIncompleteError(error);
      const { stillPendingVerification } =
        await refreshRuleStateAfterSaveFailure(
          ruleId,
          rollbackIncomplete,
          get,
          set,
          rulesRecoveryHelpers,
          { selectOnIncomplete: true },
        );
      set({
        isSaving: false,
        error: getErrorMessage(error),
        errorCode:
          rollbackIncomplete || stillPendingVerification
            ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            : null,
      });
      throw error;
    }
  },

  saveCurrentRule: async (options) => {
    const stateBeforeSave = get();
    const selectedRuleId = stateBeforeSave.selectedRuleId;
    if (!selectedRuleId) {
      return "saved";
    }
    const draftAtSave = stateBeforeSave.draftContent;
    const forceOverwrite = options?.forceOverwrite === true;
    const hasPendingVerification =
      stateBeforeSave.syncVerificationPendingRuleIds.includes(selectedRuleId);
    const hasPendingDeletionConfirm =
      !forceOverwrite &&
      stateBeforeSave.pendingDeletionConfirmRuleIds.includes(selectedRuleId);
    const shownFingerprint =
      options?.expectedTargetFingerprint ??
      (forceOverwrite &&
      stateBeforeSave.currentFile?.id === selectedRuleId &&
      typeof stateBeforeSave.currentFile.targetFingerprint === "string"
        ? stateBeforeSave.currentFile.targetFingerprint
        : undefined);
    const saveOptions: SaveRuleOptions | undefined =
      forceOverwrite || shownFingerprint !== undefined
        ? {
            ...(forceOverwrite ? { forceOverwrite: true } : {}),
            ...(shownFingerprint !== undefined
              ? { expectedTargetFingerprint: shownFingerprint }
              : {}),
          }
        : undefined;

    let skippedRefreshOnPrecheck = false;
    set({
      isSaving: true,
      error: hasPendingVerification ? stateBeforeSave.error : null,
      errorCode: hasPendingVerification ? stateBeforeSave.errorCode : null,
    });
    try {
      // 待核对规则重试前必须先严格只读核验磁盘状态：若目标仍不可读，保留待核对标记与本地化提示，绝不静默推进托管版本或覆盖提示。
      if (hasPendingVerification) {
        try {
          const precheckOutcome = await precheckPendingVerificationBeforeSave(
            selectedRuleId,
            forceOverwrite,
            get,
            set,
            rulesRecoveryHelpers,
          );
          if (precheckOutcome === "conflict") {
            return "conflict";
          }
        } catch (precheckError) {
          skippedRefreshOnPrecheck = true;
          throw precheckError;
        }
      }

      if (hasPendingDeletionConfirm) {
        let stillMissing = true;
        let missingFingerprint = "v1:missing";
        if (typeof window.api?.rules?.read === "function") {
          const refreshed = await window.api.rules.read(selectedRuleId, {
            readonly: true,
          });
          if (refreshed.exists && refreshed.syncStatus !== "target-missing") {
            stillMissing = false;
          } else if (typeof refreshed.targetFingerprint === "string") {
            missingFingerprint = refreshed.targetFingerprint;
          }
        }
        if (stillMissing) {
          const latestState = get();
          const existingDescriptor = latestState.availableFiles.find(
            (file) => file.id === selectedRuleId,
          );
          const nextDescriptor: RuleFileDescriptor | null = existingDescriptor
            ? {
                ...existingDescriptor,
                exists: false,
                syncStatus: "out-of-sync",
              }
            : null;
          const availableFiles = nextDescriptor
            ? updateRuleDescriptor(latestState.availableFiles, nextDescriptor)
            : latestState.availableFiles;
          const nextCurrentFile: RuleFileContent | null =
            latestState.currentFile?.id === selectedRuleId
              ? {
                  ...latestState.currentFile,
                  exists: false,
                  syncStatus: "out-of-sync",
                  targetContent: "",
                  targetFingerprint: missingFingerprint,
                }
              : latestState.currentFile;
          const isStillSelected = latestState.selectedRuleId === selectedRuleId;
          set({
            availableFiles,
            files: filterVisibleRuleFiles(availableFiles),
            currentFile: nextCurrentFile,
            isSaving: false,
            error: null,
            conflictDialogRuleId: isStillSelected
              ? selectedRuleId
              : latestState.conflictDialogRuleId,
            conflictDialogMode: isStillSelected
              ? "save"
              : latestState.conflictDialogMode,
            dismissedConflictRuleIds: latestState.dismissedConflictRuleIds.filter(
              (id) => id !== selectedRuleId,
            ),
          });
          return "conflict";
        }
      }

      const result =
        saveOptions !== undefined
          ? await window.api.rules.save(
              selectedRuleId,
              draftAtSave,
              saveOptions,
            )
          : await window.api.rules.save(selectedRuleId, draftAtSave);

      if (isRuleSaveConflictResult(result)) {
        const latestState = get();
        const targetExists =
          result.descriptor?.exists ??
          result.targetFingerprint !== "v1:missing";
        const existingDescriptor =
          latestState.availableFiles.find(
            (file) => file.id === selectedRuleId,
          ) ?? result.descriptor;
        const nextDescriptor: RuleFileDescriptor | null = existingDescriptor
          ? {
              ...existingDescriptor,
              exists: targetExists,
              syncStatus: "out-of-sync",
            }
          : null;
        const availableFiles = nextDescriptor
          ? updateRuleDescriptor(latestState.availableFiles, nextDescriptor)
          : latestState.availableFiles;
        const nextCurrentFile: RuleFileContent | null =
          latestState.currentFile?.id === selectedRuleId
            ? {
                ...latestState.currentFile,
                exists: targetExists,
                syncStatus: "out-of-sync",
                targetContent: result.targetContent,
                targetFingerprint: result.targetFingerprint,
              }
            : nextDescriptor && latestState.selectedRuleId === selectedRuleId
              ? {
                  ...nextDescriptor,
                  content: "",
                  managedExists: false,
                  targetContent: result.targetContent,
                  targetFingerprint: result.targetFingerprint,
                  versions: [],
                }
              : latestState.currentFile;
        const isStillSelected = latestState.selectedRuleId === selectedRuleId;
        set({
          availableFiles,
          files: filterVisibleRuleFiles(availableFiles),
          currentFile: nextCurrentFile,
          isSaving: false,
          error: null,
          conflictDialogRuleId: isStillSelected
            ? selectedRuleId
            : latestState.conflictDialogRuleId,
          conflictDialogMode: isStillSelected
            ? "save"
            : latestState.conflictDialogMode,
          dismissedConflictRuleIds: latestState.dismissedConflictRuleIds.filter(
            (id) => id !== selectedRuleId,
          ),
          pendingDeletionConfirmRuleIds: !targetExists
            ? Array.from(
                new Set([
                  ...latestState.pendingDeletionConfirmRuleIds,
                  selectedRuleId,
                ]),
              )
            : latestState.pendingDeletionConfirmRuleIds.filter(
                (id) => id !== selectedRuleId,
              ),
          syncVerificationPendingRuleIds:
            latestState.syncVerificationPendingRuleIds.filter(
              (id) => id !== selectedRuleId,
            ),
        });
        return "conflict";
      }

      const latestState = get();
      const availableFiles = updateRuleDescriptor(
        latestState.availableFiles,
        result,
      );
      const isStillSelected = latestState.selectedRuleId === result.id;
      const postSaveConflict = isOutOfSyncRule(result);
      const nextDraftContent =
        isStillSelected && latestState.draftContent === draftAtSave
          ? result.content
          : latestState.draftContent;
      set({
        selectedRuleId: isStillSelected
          ? result.id
          : latestState.selectedRuleId,
        currentFile: isStillSelected ? result : latestState.currentFile,
        availableFiles,
        files: filterVisibleRuleFiles(availableFiles),
        draftContent: nextDraftContent,
        unsavedDraftsByRuleId:
          isStillSelected && latestState.draftContent === draftAtSave
            ? clearUnsavedDraftForRule(
                latestState.unsavedDraftsByRuleId,
                result.id,
              )
            : isStillSelected
              ? syncUnsavedDraftMap(
                  latestState.unsavedDraftsByRuleId,
                  result.id,
                  result.content,
                  nextDraftContent,
                )
              : latestState.unsavedDraftsByRuleId[result.id] === draftAtSave
                ? clearUnsavedDraftForRule(
                    latestState.unsavedDraftsByRuleId,
                    result.id,
                  )
                : latestState.unsavedDraftsByRuleId,
        isSaving: false,
        conflictDialogRuleId: isStillSelected
          ? postSaveConflict
            ? result.id
            : null
          : latestState.conflictDialogRuleId,
        conflictDialogMode: isStillSelected
          ? postSaveConflict
            ? "sync"
            : null
          : latestState.conflictDialogMode,
        dismissedConflictRuleIds: latestState.dismissedConflictRuleIds.filter(
          (id) => id !== result.id,
        ),
        pendingDeletionConfirmRuleIds:
          latestState.pendingDeletionConfirmRuleIds.filter(
            (id) => id !== result.id,
          ),
        syncVerificationPendingRuleIds:
          result.syncStatus === "sync-error"
            ? latestState.syncVerificationPendingRuleIds
            : latestState.syncVerificationPendingRuleIds.filter(
                (id) => id !== result.id,
              ),
        errorCode:
          result.syncStatus === "sync-error" &&
          latestState.syncVerificationPendingRuleIds.includes(result.id)
            ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            : null,
      });
      scheduleAllSaveSync("rules:save");
      refreshCommunityShareRecordIfShared("rule", result.id);
      return "saved";
    } catch (error) {
      if (skippedRefreshOnPrecheck) {
        throw error;
      }
      const rollbackIncomplete = isRuleRollbackIncompleteError(error);
      const { stillPendingVerification } =
        await refreshRuleStateAfterSaveFailure(
          selectedRuleId,
          rollbackIncomplete,
          get,
          set,
          rulesRecoveryHelpers,
        );
      set({
        isSaving: false,
        error: getErrorMessage(error),
        errorCode:
          rollbackIncomplete || stillPendingVerification
            ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            : null,
      });
      throw error;
    }
  },

  reviewCurrentConflict: async () => {
    const before = get();
    const targetFile = before.currentFile;
    if (!targetFile) {
      return;
    }

    if (typeof window.api?.rules?.read !== "function") {
      if (isOutOfSyncRule(targetFile)) {
        set({
          conflictDialogRuleId: targetFile.id,
          conflictDialogMode:
            before.draftContent !== targetFile.content ||
            targetFile.managedExists === false
              ? "save"
              : "sync",
        });
      }
      return;
    }

    const requestId = ++latestReviewConflictRequestId;
    const hadPendingVerificationBefore =
      before.syncVerificationPendingRuleIds.includes(targetFile.id);
    set({
      isReviewingConflict: true,
      error: hadPendingVerificationBefore ? before.error : null,
      errorCode: hadPendingVerificationBefore ? before.errorCode : null,
    });
    try {
      const refreshed = await window.api.rules.read(targetFile.id, {
        readonly: true,
      });
      if (
        requestId !== latestReviewConflictRequestId ||
        get().selectedRuleId !== targetFile.id
      ) {
        return;
      }
      const latestState = get();
      const hadPendingDeletion =
        latestState.pendingDeletionConfirmRuleIds.includes(refreshed.id);
      const hadPendingVerification =
        latestState.syncVerificationPendingRuleIds.includes(refreshed.id);
      const preservePendingDeletionConflict =
        hadPendingDeletion &&
        !refreshed.exists &&
        refreshed.syncStatus === "target-missing";
      const promoteUnmanagedDiskConflict =
        hadPendingVerification &&
        isUnmanagedExistingFile(refreshed) &&
        refreshed.syncStatus === "synced";
      const keepPendingVerification =
        hadPendingVerification && refreshed.syncStatus === "sync-error";
      const effectiveFile: RuleFileContent = preservePendingDeletionConflict
        ? {
            ...refreshed,
            exists: false,
            syncStatus: "out-of-sync",
            targetContent: "",
            targetFingerprint: refreshed.targetFingerprint ?? "v1:missing",
          }
        : promoteUnmanagedDiskConflict
          ? {
              ...refreshed,
              syncStatus: "out-of-sync",
              targetContent: refreshed.targetContent ?? "",
              targetFingerprint: refreshed.targetFingerprint,
            }
          : refreshed;
      const availableFiles = updateRuleDescriptor(
        latestState.availableFiles,
        effectiveFile,
      );
      const stillConflicting = isOutOfSyncRule(effectiveFile);
      const mode: RuleConflictDialogMode =
        latestState.draftContent !== effectiveFile.content ||
        effectiveFile.managedExists === false
          ? "save"
          : "sync";
      set({
        availableFiles,
        files: filterVisibleRuleFiles(availableFiles),
        currentFile: effectiveFile,
        isReviewingConflict: false,
        error: keepPendingVerification ? latestState.error : null,
        errorCode: keepPendingVerification
          ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
          : null,
        conflictDialogRuleId: stillConflicting ? effectiveFile.id : null,
        conflictDialogMode: stillConflicting ? mode : null,
        dismissedConflictRuleIds: stillConflicting
          ? latestState.dismissedConflictRuleIds.filter(
              (id) => id !== effectiveFile.id,
            )
          : latestState.dismissedConflictRuleIds,
        pendingDeletionConfirmRuleIds: preservePendingDeletionConflict
          ? latestState.pendingDeletionConfirmRuleIds
          : latestState.pendingDeletionConfirmRuleIds.filter(
              (id) => id !== effectiveFile.id,
            ),
        syncVerificationPendingRuleIds: keepPendingVerification
          ? latestState.syncVerificationPendingRuleIds
          : latestState.syncVerificationPendingRuleIds.filter(
              (id) => id !== effectiveFile.id,
            ),
      });
    } catch (error) {
      if (
        requestId === latestReviewConflictRequestId &&
        get().selectedRuleId === targetFile.id
      ) {
        const stillPending = get().syncVerificationPendingRuleIds.includes(
          targetFile.id,
        );
        set({
          isReviewingConflict: false,
          error: getErrorMessage(error),
          errorCode: stillPending ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE : null,
        });
      }
    }
  },

  deployCurrentRule: async () => {
    const { currentFile, draftContent, isSaving } = get();
    if (!currentFile || isSaving || draftContent !== currentFile.content)
      return;
    set({ isSaving: true, error: null, errorCode: null });
    try {
      const updated = await window.api.rules.deploy(currentFile.id);
      const availableFiles = updateRuleDescriptor(
        get().availableFiles,
        updated,
      );
      set({ availableFiles, files: filterVisibleRuleFiles(availableFiles) });
      if (
        get().selectedRuleId === currentFile.id &&
        get().currentFile === currentFile
      ) {
        const nextDraftContent =
          get().draftContent === draftContent
            ? updated.content
            : get().draftContent;
        set({
          currentFile: updated,
          draftContent: nextDraftContent,
          unsavedDraftsByRuleId: syncUnsavedDraftMap(
            get().unsavedDraftsByRuleId,
            updated.id,
            updated.content,
            nextDraftContent,
          ),
          conflictDialogRuleId: isOutOfSyncRule(updated) ? updated.id : null,
          conflictDialogMode: isOutOfSyncRule(updated) ? "sync" : null,
          pendingDeletionConfirmRuleIds:
            get().pendingDeletionConfirmRuleIds.filter(
              (id) => id !== updated.id,
            ),
          syncVerificationPendingRuleIds:
            get().syncVerificationPendingRuleIds.filter(
              (id) => id !== updated.id,
            ),
        });
      }
    } catch (error) {
      if (get().selectedRuleId === currentFile.id)
        set({ error: getErrorMessage(error) });
    } finally {
      set({ isSaving: false });
    }
  },

  resolveCurrentRuleConflict: async (strategy) => {
    const stateBeforeResolve = get();
    const selectedRuleId = stateBeforeResolve.selectedRuleId;
    if (!selectedRuleId) {
      return "saved";
    }
    const shownFingerprint =
      strategy === "use-managed" &&
      stateBeforeResolve.currentFile?.id === selectedRuleId &&
      typeof stateBeforeResolve.currentFile.targetFingerprint === "string"
        ? stateBeforeResolve.currentFile.targetFingerprint
        : undefined;

    set({ isSaving: true, error: null, errorCode: null });
    try {
      const updated =
        shownFingerprint !== undefined
          ? await window.api.rules.resolveConflict(selectedRuleId, strategy, {
              expectedTargetFingerprint: shownFingerprint,
            })
          : await window.api.rules.resolveConflict(selectedRuleId, strategy);

      if (isRuleSaveConflictResult(updated)) {
        const latestState = get();
        const targetExists =
          updated.descriptor?.exists ??
          updated.targetFingerprint !== "v1:missing";
        const existingDescriptor =
          latestState.availableFiles.find(
            (file) => file.id === selectedRuleId,
          ) ?? updated.descriptor;
        const nextDescriptor: RuleFileDescriptor | null = existingDescriptor
          ? {
              ...existingDescriptor,
              exists: targetExists,
              syncStatus: "out-of-sync",
            }
          : null;
        const availableFiles = nextDescriptor
          ? updateRuleDescriptor(latestState.availableFiles, nextDescriptor)
          : latestState.availableFiles;
        const nextCurrentFile: RuleFileContent | null =
          latestState.currentFile?.id === selectedRuleId
            ? {
                ...latestState.currentFile,
                exists: targetExists,
                syncStatus: "out-of-sync",
                targetContent: updated.targetContent,
                targetFingerprint: updated.targetFingerprint,
              }
            : latestState.currentFile;
        const isStillSelected = latestState.selectedRuleId === selectedRuleId;
        set({
          availableFiles,
          files: filterVisibleRuleFiles(availableFiles),
          currentFile: nextCurrentFile,
          isSaving: false,
          error: null,
          conflictDialogRuleId: isStillSelected
            ? selectedRuleId
            : latestState.conflictDialogRuleId,
          conflictDialogMode: isStillSelected
            ? (latestState.conflictDialogMode ?? "sync")
            : latestState.conflictDialogMode,
          dismissedConflictRuleIds: latestState.dismissedConflictRuleIds.filter(
            (id) => id !== selectedRuleId,
          ),
          pendingDeletionConfirmRuleIds: !targetExists
            ? Array.from(
                new Set([
                  ...latestState.pendingDeletionConfirmRuleIds,
                  selectedRuleId,
                ]),
              )
            : latestState.pendingDeletionConfirmRuleIds.filter(
                (id) => id !== selectedRuleId,
              ),
          syncVerificationPendingRuleIds:
            latestState.syncVerificationPendingRuleIds.filter(
              (id) => id !== selectedRuleId,
            ),
        });
        return "conflict";
      }

      const availableFiles = updateRuleDescriptor(
        get().availableFiles,
        updated,
      );
      const postResolveConflict = isOutOfSyncRule(updated);
      set({
        selectedRuleId: updated.id,
        currentFile: updated,
        availableFiles,
        files: filterVisibleRuleFiles(availableFiles),
        draftContent: updated.content,
        unsavedDraftsByRuleId: clearUnsavedDraftForRule(
          get().unsavedDraftsByRuleId,
          updated.id,
        ),
        isSaving: false,
        conflictDialogRuleId: postResolveConflict ? updated.id : null,
        conflictDialogMode: postResolveConflict ? "sync" : null,
        dismissedConflictRuleIds: get().dismissedConflictRuleIds.filter(
          (id) => id !== updated.id,
        ),
        pendingDeletionConfirmRuleIds: get().pendingDeletionConfirmRuleIds.filter(
          (id) => id !== updated.id,
        ),
        syncVerificationPendingRuleIds:
          updated.syncStatus === "sync-error"
            ? get().syncVerificationPendingRuleIds
            : get().syncVerificationPendingRuleIds.filter(
                (id) => id !== updated.id,
              ),
        errorCode:
          updated.syncStatus === "sync-error" &&
          get().syncVerificationPendingRuleIds.includes(updated.id)
            ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            : null,
      });
      scheduleAllSaveSync("rules:resolve-conflict");
      refreshCommunityShareRecordIfShared("rule", updated.id);
      return postResolveConflict ? "conflict" : "saved";
    } catch (error) {
      const rollbackIncomplete = isRuleRollbackIncompleteError(error);
      const { stillPendingVerification } =
        await refreshRuleStateAfterSaveFailure(
          selectedRuleId,
          rollbackIncomplete,
          get,
          set,
          rulesRecoveryHelpers,
        );
      set({
        isSaving: false,
        error: getErrorMessage(error),
        errorCode:
          rollbackIncomplete || stillPendingVerification
            ? RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            : null,
      });
      throw error;
    }
  },

  dismissConflictDialog: (ruleId) => {
    const targetId =
      ruleId ?? get().conflictDialogRuleId ?? get().currentFile?.id;
    if (!targetId) {
      set({ conflictDialogRuleId: null, conflictDialogMode: null });
      return;
    }

    const dismissed = get().dismissedConflictRuleIds;
    set({
      conflictDialogRuleId: null,
      conflictDialogMode: null,
      dismissedConflictRuleIds: dismissed.includes(targetId)
        ? dismissed
        : [...dismissed, targetId],
    });
  },

  rewriteCurrentRule: async (modelId) => {
    const currentFile = get().currentFile;
    const instruction = get().aiInstruction.trim();
    if (!currentFile || !instruction) {
      return;
    }
    const settings = useSettingsStore.getState();
    const selectedModel = resolveRuleAIModel(settings, modelId);

    if (!selectedModel) {
      throw new Error("RULE_AI_MODEL_UNAVAILABLE");
    }
    if (!isCompleteRuleAIModel(selectedModel)) {
      throw new Error("RULE_AI_MODEL_INCOMPLETE");
    }

    set({ isRewriting: true, error: null, aiSummary: null });
    try {
      const result = await window.api.rules.rewrite({
        instruction,
        currentContent: get().draftContent,
        fileName: currentFile.name,
        platformName: currentFile.platformName,
        aiConfig: {
          apiKey: selectedModel.apiKey,
          apiUrl: selectedModel.apiUrl,
          model: selectedModel.model,
          provider: selectedModel.provider,
          apiProtocol: selectedModel.apiProtocol,
        },
      });
      set({
        draftContent: result.content,
        unsavedDraftsByRuleId: syncUnsavedDraftMap(
          get().unsavedDraftsByRuleId,
          currentFile.id,
          currentFile.content,
          result.content,
        ),
        aiSummary: result.summary || "done",
        isRewriting: false,
      });
    } catch (error) {
      set({ isRewriting: false, error: getErrorMessage(error) });
      throw error;
    }
  },

  addProjectRule: async (input) => {
    set({ isLoading: true, error: null });
    try {
      await window.api.rules.addProject(input);
      const availableFiles = await window.api.rules.list();
      const files = filterVisibleRuleFiles(availableFiles);
      const created = availableFiles.find(
        (file) =>
          file.id.startsWith("project:") &&
          file.platformId ===
            (input.kind === "cursor" ? "cursor" : "workspace") &&
          file.projectRootPath?.toLowerCase() === input.rootPath.toLowerCase(),
      );
      set({
        availableFiles,
        files,
        selectedRuleId: created?.id ?? get().selectedRuleId,
        isLoading: false,
        hasLoadedFiles: true,
      });

      if (created) {
        await get().selectRule(created.id);
      }
      scheduleAllSaveSync("rules:add-project");
    } catch (error) {
      set({ isLoading: false, error: getErrorMessage(error) });
      throw error;
    }
  },

  removeProjectRule: async (projectId) => {
    set({ isLoading: true, error: null });
    try {
      await window.api.rules.removeProject(projectId);
      const availableFiles = await window.api.rules.list();
      const files = filterVisibleRuleFiles(availableFiles);
      const removedRuleId = `project:${projectId}`;
      const nextSelectedRuleId =
        get().selectedRuleId === removedRuleId
          ? (files[0]?.id ?? null)
          : get().selectedRuleId;

      set({
        availableFiles,
        files,
        selectedRuleId: nextSelectedRuleId,
        unsavedDraftsByRuleId: clearUnsavedDraftForRule(
          get().unsavedDraftsByRuleId,
          removedRuleId as RuleFileId,
        ),
        isLoading: false,
        hasLoadedFiles: true,
      });

      if (nextSelectedRuleId) {
        await get().selectRule(nextSelectedRuleId);
      } else {
        set({ currentFile: null, draftContent: "" });
      }
      scheduleAllSaveSync("rules:remove-project");
    } catch (error) {
      set({ isLoading: false, error: getErrorMessage(error) });
      throw error;
    }
  },

  cleanupMissingProjectRules: async (ruleIds) => {
    set({ isLoading: true, error: null });
    try {
      const result = await window.api.rules.removeMissingProjects(ruleIds);
      const availableFiles = await window.api.rules.list();
      const files = filterVisibleRuleFiles(availableFiles);
      const selectedRuleId = files.some(
        (file) => file.id === get().selectedRuleId,
      )
        ? get().selectedRuleId
        : (files[0]?.id ?? null);
      let cleanedDrafts = get().unsavedDraftsByRuleId;
      for (const removedId of result.removed) {
        cleanedDrafts = clearUnsavedDraftForRule(
          cleanedDrafts,
          removedId as RuleFileId,
        );
      }
      set({
        availableFiles,
        files,
        selectedRuleId,
        unsavedDraftsByRuleId: cleanedDrafts,
        currentFile:
          selectedRuleId === get().currentFile?.id ? get().currentFile : null,
        isLoading: false,
        hasLoadedFiles: true,
      });
      if (selectedRuleId && selectedRuleId !== get().currentFile?.id) {
        await get().selectRule(selectedRuleId);
      }
      if (result.removed.length > 0) {
        scheduleAllSaveSync("rules:cleanup-missing-projects");
      }
      return result;
    } catch (error) {
      set({ isLoading: false, error: getErrorMessage(error) });
      throw error;
    }
  },

  deleteRuleVersion: async (ruleId, versionId) => {
    try {
      const updatedVersions = await window.api.rules.deleteVersion(
        ruleId,
        versionId,
      );
      const currentFile = get().currentFile;
      if (currentFile?.id === ruleId) {
        set({ currentFile: { ...currentFile, versions: updatedVersions } });
      }
      scheduleAllSaveSync("rules:delete-version");
    } catch (error) {
      throw error;
    }
  },

  getSidebarSections: () => {
    const { files, selectedRuleId } = get();
    const skillPlatformOrder =
      useSettingsStore.getState().skillPlatformOrder ?? [];
    const globalItems = getOrderedGlobalRuleFiles(
      files,
      skillPlatformOrder,
    ).map((file) => ({
      id: file.id,
      type: "global" as const,
      platformId: file.platformId,
      file,
      path: file.path,
      exists: file.exists,
      active: selectedRuleId === file.id,
      canRemove: true,
      projectId: null,
      description: file.description,
      icon: file.platformIcon,
      badge: null,
      name: file.platformName,
    }));

    const projectItems = files
      .filter((file) => file.id.startsWith("project:"))
      .map((file) => ({
        id: file.id,
        type: "project" as const,
        platformId: file.platformId,
        file,
        path: file.path,
        exists: file.exists,
        active: selectedRuleId === file.id,
        canRemove: file.id.startsWith("project:"),
        projectId: file.id.startsWith("project:")
          ? file.id.slice("project:".length)
          : null,
        description: file.description,
        icon: "FolderRoot",
        badge: null,
        name: file.platformName,
      }));

    return [
      {
        id: "global" as const,
        title: "",
        items: globalItems,
      },
      {
        id: "project" as const,
        title: "",
        items: projectItems,
      },
    ];
  },
  getProjectRuleCount: () =>
    get().files.filter((file) => file.id.startsWith("project:")).length,
  getGlobalRuleCount: () =>
    get().files.filter(
      (file) =>
        file.platformId !== "workspace" && !file.id.startsWith("project:"),
    ).length,
  getProjectRuleItems: () =>
    get()
      .files.filter((file) => file.id.startsWith("project:"))
      .map((file) => ({
        id: file.id,
        type: "project" as const,
        platformId: file.platformId,
        file,
        path: file.path,
        exists: file.exists,
        active: get().selectedRuleId === file.id,
        canRemove: true,
        projectId: file.id.slice("project:".length),
        description: file.description,
        icon: "FolderRoot",
        badge: null,
        name: file.platformName,
      })),
}));
