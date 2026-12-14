import {
  RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
  type RuleFileContent,
  type RuleFileDescriptor,
  type RuleFileId,
} from "@prompthub/shared/types";

export interface RulesRecoverySlice {
  availableFiles: RuleFileDescriptor[];
  files: RuleFileDescriptor[];
  selectedRuleId: RuleFileId | null;
  currentFile: RuleFileContent | null;
  draftContent: string;
  isSaving: boolean;
  error: string | null;
  errorCode: typeof RULE_ROLLBACK_INCOMPLETE_ERROR_CODE | null;
  conflictDialogRuleId: RuleFileId | null;
  conflictDialogMode: "sync" | "save" | null;
  dismissedConflictRuleIds: RuleFileId[];
  syncVerificationPendingRuleIds: RuleFileId[];
}

export interface RulesRecoveryHelpers {
  filterVisibleRuleFiles: (files: RuleFileDescriptor[]) => RuleFileDescriptor[];
  updateRuleDescriptor: (
    files: RuleFileDescriptor[],
    updated: RuleFileDescriptor,
  ) => RuleFileDescriptor[];
  getErrorMessage: (error: unknown) => string;
}

/**
 * 按规则 ID 同步未保存草稿映射：草稿与已保存正文一致时自动移除，避免污染脏状态。
 *
 * @param drafts - 当前按规则 ID 存储的未保存草稿映射
 * @param ruleId - 目标规则 ID
 * @param savedContent - 已保存的基线正文
 * @param nextDraft - 最新草稿正文
 * @returns 更新后的未保存草稿映射
 * @throws {never} 本函数不主动抛出异常
 */
export function syncUnsavedDraftMap(
  drafts: Record<string, string>,
  ruleId: RuleFileId | null | undefined,
  savedContent: string | undefined,
  nextDraft: string,
): Record<string, string> {
  if (!ruleId || savedContent === undefined) {
    return drafts;
  }
  if (nextDraft !== savedContent) {
    if (drafts[ruleId] === nextDraft) {
      return drafts;
    }
    return { ...drafts, [ruleId]: nextDraft };
  }
  if (!(ruleId in drafts)) {
    return drafts;
  }
  const next = { ...drafts };
  delete next[ruleId];
  return next;
}

/**
 * 清除指定规则的未保存草稿缓存。
 *
 * @param drafts - 当前按规则 ID 存储的未保存草稿映射
 * @param ruleId - 目标规则 ID
 * @returns 清理后的草稿映射
 * @throws {never} 本函数不主动抛出异常
 */
export function clearUnsavedDraftForRule(
  drafts: Record<string, string>,
  ruleId: RuleFileId | null | undefined,
): Record<string, string> {
  if (!ruleId || !(ruleId in drafts)) {
    return drafts;
  }
  const next = { ...drafts };
  delete next[ruleId];
  return next;
}

/**
 * 在切换规则或刷新列表前快照当前打开规则的未保存草稿，防止切换与刷新静默清空其他规则草稿。
 *
 * @param state - 包含当前规则与草稿的切片状态
 * @returns 已写入当前未保存草稿的映射
 * @throws {never} 本函数不主动抛出异常
 */
export function captureCurrentUnsavedDraft(state: {
  currentFile: RuleFileContent | null;
  draftContent: string;
  unsavedDraftsByRuleId: Record<string, string>;
}): Record<string, string> {
  if (!state.currentFile) {
    return state.unsavedDraftsByRuleId;
  }
  return syncUnsavedDraftMap(
    state.unsavedDraftsByRuleId,
    state.currentFile.id,
    state.currentFile.content,
    state.draftContent,
  );
}

/**
 * 判断规则是否尚未建立托管副本但外部磁盘目标已存在（如首次创建回滚未完成留下的空文件或草稿）。
 *
 * @param file - 只读规则内容快照
 * @returns 是否属于未纳管但已落盘的外部文件
 * @throws {never} 本函数不主动抛出异常
 */
export function isUnmanagedExistingFile(file: RuleFileContent): boolean {
  return file.managedExists === false && file.exists;
}

function buildFallbackUnverifiedRuleFile(
  ruleId: RuleFileId,
  existingDescriptor: RuleFileDescriptor | undefined,
): RuleFileContent {
  if (existingDescriptor) {
    return {
      ...existingDescriptor,
      syncStatus: "sync-error",
      content: "",
      managedExists: false,
      versions: [],
    };
  }
  return {
    id: ruleId,
    platformId: "workspace",
    platformName: ruleId,
    platformIcon: "FileText",
    platformDescription: "",
    name: ruleId,
    description: "",
    path: "",
    exists: false,
    group: "workspace",
    syncStatus: "sync-error",
    content: "",
    managedExists: false,
    versions: [],
  };
}

/**
 * 将指定规则在当前详情与列表中的同步状态标记为 `sync-error`，并按需登记到待核对队列与选中该规则，
 * 防止界面继续展示过时的「目标文件缺失」或「目标文件与 PromptHub 一致」。
 *
 * @param ruleId - 规则 ID
 * @param get - Store 读取函数
 * @param set - Store 更新函数
 * @param helpers - 列表过滤与更新辅助方法
 * @param markVerificationPending - 是否登记待核对状态
 * @param options - 可选控制项（首次创建失败时直接选中只读核对视图）
 * @throws {never} 本函数不主动抛出异常
 */
export function markRuleSyncStatusAsError(
  ruleId: RuleFileId,
  get: () => RulesRecoverySlice,
  set: (partial: Partial<RulesRecoverySlice>) => void,
  helpers: RulesRecoveryHelpers,
  markVerificationPending: boolean,
  options?: { selectOnIncomplete?: boolean },
): void {
  const latest = get();
  const existingDescriptor = latest.availableFiles.find(
    (file) => file.id === ruleId,
  );
  const availableFiles = existingDescriptor
    ? helpers.updateRuleDescriptor(latest.availableFiles, {
        ...existingDescriptor,
        syncStatus: "sync-error",
      })
    : latest.availableFiles;
  const shouldSelect =
    options?.selectOnIncomplete === true || latest.selectedRuleId === ruleId;
  const currentFile = shouldSelect
    ? latest.currentFile?.id === ruleId
      ? {
          ...latest.currentFile,
          syncStatus: "sync-error" as const,
        }
      : buildFallbackUnverifiedRuleFile(ruleId, existingDescriptor)
    : latest.currentFile;
  set({
    availableFiles,
    files: helpers.filterVisibleRuleFiles(availableFiles),
    selectedRuleId: shouldSelect ? ruleId : latest.selectedRuleId,
    currentFile,
    draftContent:
      options?.selectOnIncomplete === true && latest.selectedRuleId !== ruleId
        ? ""
        : latest.draftContent,
    syncVerificationPendingRuleIds: markVerificationPending
      ? Array.from(new Set([...latest.syncVerificationPendingRuleIds, ruleId]))
      : latest.syncVerificationPendingRuleIds,
  });
}

/**
 * 在规则保存/首次创建/冲突覆盖失败后执行严格只读状态刷新，完整保留草稿且绝不自动导入历史：
 * - 回滚未完成且只读读回 `sync-error` 或「无托管副本但磁盘已有空文件」时，标记为待核对并避免误报 `synced`；
 * - 首次创建失败（`selectOnIncomplete: true`）时直接将只读核对结果置为当前规则，阻断外层工作区自动触发普通 `read()` 写入第 1 版历史。
 *
 * @param ruleId - 规则 ID
 * @param rollbackIncomplete - 本次失败是否命中回滚未完成错误
 * @param get - Store 读取函数
 * @param set - Store 更新函数
 * @param helpers - 列表过滤与更新辅助方法
 * @param options - 可选控制项
 * @returns 刷新后是否仍处于待核对态
 * @throws {never} 本函数不主动抛出异常
 */
export async function refreshRuleStateAfterSaveFailure(
  ruleId: RuleFileId,
  rollbackIncomplete: boolean,
  get: () => RulesRecoverySlice,
  set: (partial: Partial<RulesRecoverySlice>) => void,
  helpers: RulesRecoveryHelpers,
  options?: { selectOnIncomplete?: boolean },
): Promise<{ stillPendingVerification: boolean }> {
  const wasPending = get().syncVerificationPendingRuleIds.includes(ruleId);
  const trackVerification = rollbackIncomplete || wasPending;

  if (typeof window.api?.rules?.read !== "function") {
    if (trackVerification) {
      markRuleSyncStatusAsError(ruleId, get, set, helpers, true, options);
    }
    return { stillPendingVerification: trackVerification };
  }

  try {
    const refreshed = await window.api.rules.read(ruleId, { readonly: true });
    const latest = get();
    const isUnmanagedBlankOnDisk =
      isUnmanagedExistingFile(refreshed) && refreshed.syncStatus === "synced";
    const needsVerification =
      trackVerification &&
      (refreshed.syncStatus === "sync-error" || isUnmanagedBlankOnDisk);
    const effectiveFile: RuleFileContent = needsVerification
      ? {
          ...refreshed,
          syncStatus: "sync-error",
        }
      : refreshed;
    const availableFiles = helpers.updateRuleDescriptor(
      latest.availableFiles,
      effectiveFile,
    );
    const shouldSelect =
      latest.selectedRuleId === ruleId ||
      (rollbackIncomplete && options?.selectOnIncomplete === true);
    set({
      availableFiles,
      files: helpers.filterVisibleRuleFiles(availableFiles),
      selectedRuleId: shouldSelect ? ruleId : latest.selectedRuleId,
      currentFile: shouldSelect ? effectiveFile : latest.currentFile,
      draftContent:
        shouldSelect && latest.selectedRuleId !== ruleId
          ? ""
          : latest.draftContent,
      syncVerificationPendingRuleIds: needsVerification
        ? Array.from(
            new Set([...latest.syncVerificationPendingRuleIds, ruleId]),
          )
        : latest.syncVerificationPendingRuleIds.filter((id) => id !== ruleId),
    });
    return { stillPendingVerification: needsVerification };
  } catch {
    if (trackVerification) {
      markRuleSyncStatusAsError(ruleId, get, set, helpers, true, options);
    }
    return { stillPendingVerification: trackVerification };
  }
}

/**
 * 待核对规则重试保存前的严格只读预检：
 * - 若目标文件仍不可读（`sync-error` 或读取异常），阻断本次保存并保留待核对标记与本地化核对提示（绝不静默写托管版本或刷掉提示）；
 * - 若目标已恢复可读且磁盘存在外部差异或未入库文件（且未显式强制覆盖），清除待核对标记并直接打开冲突确认弹窗；
 * - 否则清除待核对标记并放行后续保存流程。
 *
 * @param selectedRuleId - 当前规则 ID
 * @param forceOverwrite - 是否为显式强制覆盖
 * @param get - Store 读取函数
 * @param set - Store 更新函数
 * @param helpers - 列表过滤与更新辅助方法
 * @returns `"proceed"` 继续保存，`"conflict"` 已拉起冲突确认弹窗
 * @throws {Error} 目标仍不可读时抛出带 `RULE_ROLLBACK_INCOMPLETE` 标记的结构化错误
 */
export async function precheckPendingVerificationBeforeSave(
  selectedRuleId: RuleFileId,
  forceOverwrite: boolean,
  get: () => RulesRecoverySlice,
  set: (partial: Partial<RulesRecoverySlice>) => void,
  helpers: RulesRecoveryHelpers,
): Promise<"proceed" | "conflict"> {
  if (typeof window.api?.rules?.read !== "function") {
    markRuleSyncStatusAsError(selectedRuleId, get, set, helpers, true);
    const pendingError = Object.assign(
      new Error(
        "Target file cannot be verified (rollback incomplete: sync status verification pending)",
      ),
      {
        code: RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
        rollbackIncomplete: true,
      },
    );
    set({
      isSaving: false,
      error: helpers.getErrorMessage(pendingError),
      errorCode: RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
    });
    throw pendingError;
  }

  let precheck: RuleFileContent | null = null;
  let precheckError: unknown = null;
  try {
    precheck = await window.api.rules.read(selectedRuleId, { readonly: true });
  } catch (readErr) {
    precheckError = readErr;
  }
  if (!precheck || precheck.syncStatus === "sync-error") {
    markRuleSyncStatusAsError(selectedRuleId, get, set, helpers, true);
    const pendingError = Object.assign(
      new Error(
        precheckError instanceof Error
          ? `${precheckError.message} (rollback incomplete: target still unreadable)`
          : "Target file is still unreadable (rollback incomplete: sync status verification pending)",
      ),
      {
        code: RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
        rollbackIncomplete: true,
      },
    );
    set({
      isSaving: false,
      error: helpers.getErrorMessage(pendingError),
      errorCode: RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
    });
    throw pendingError;
  }

  const latestState = get();
  const unmanagedExisting = isUnmanagedExistingFile(precheck);
  const needsConfirmConflict =
    !forceOverwrite &&
    (precheck.syncStatus === "out-of-sync" || unmanagedExisting);
  if (needsConfirmConflict) {
    const conflictFile: RuleFileContent = {
      ...precheck,
      syncStatus: "out-of-sync",
      targetContent: precheck.targetContent ?? "",
      targetFingerprint: precheck.targetFingerprint,
    };
    const availableFiles = helpers.updateRuleDescriptor(
      latestState.availableFiles,
      conflictFile,
    );
    const isStillSelected = latestState.selectedRuleId === selectedRuleId;
    set({
      availableFiles,
      files: helpers.filterVisibleRuleFiles(availableFiles),
      currentFile: isStillSelected ? conflictFile : latestState.currentFile,
      isSaving: false,
      error: null,
      errorCode: null,
      conflictDialogRuleId: isStillSelected
        ? selectedRuleId
        : latestState.conflictDialogRuleId,
      conflictDialogMode: isStillSelected
        ? "save"
        : latestState.conflictDialogMode,
      dismissedConflictRuleIds: latestState.dismissedConflictRuleIds.filter(
        (id) => id !== selectedRuleId,
      ),
      syncVerificationPendingRuleIds:
        latestState.syncVerificationPendingRuleIds.filter(
          (id) => id !== selectedRuleId,
        ),
    });
    return "conflict";
  }

  const availableFiles = helpers.updateRuleDescriptor(
    latestState.availableFiles,
    precheck,
  );
  set({
    availableFiles,
    files: helpers.filterVisibleRuleFiles(availableFiles),
    currentFile:
      latestState.selectedRuleId === selectedRuleId
        ? precheck
        : latestState.currentFile,
    error: null,
    errorCode: null,
    syncVerificationPendingRuleIds:
      latestState.syncVerificationPendingRuleIds.filter(
        (id) => id !== selectedRuleId,
      ),
  });
  return "proceed";
}
