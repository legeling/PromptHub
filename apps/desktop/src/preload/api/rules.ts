import { ipcRenderer } from "electron";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CreateRuleProjectInput,
  ImportScannedProjectRulesInput,
  ImportScannedProjectRulesResult,
  ReadRuleOptions,
  ResolveRuleConflictOptions,
  RuleBackupRecord,
  RuleConflictResolutionStrategy,
  RuleFileContent,
  RuleFileDescriptor,
  RuleFileId,
  RuleMissingCleanupResult,
  RuleResolveConflictResult,
  RuleRewriteRequest,
  RuleRewriteResult,
  RuleSaveResult,
  RuleVersionSnapshot,
  SaveRuleOptions,
  ScanProjectRulesResult,
} from "@prompthub/shared/types";

export const rulesApi = {
  list: (): Promise<RuleFileDescriptor[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_LIST),
  scan: (): Promise<RuleFileDescriptor[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_SCAN),
  read: (
    ruleId: RuleFileId,
    options?: ReadRuleOptions,
  ): Promise<RuleFileContent> =>
    options === undefined
      ? ipcRenderer.invoke(IPC_CHANNELS.RULES_READ, ruleId)
      : ipcRenderer.invoke(IPC_CHANNELS.RULES_READ, ruleId, options),
  save: (
    ruleId: RuleFileId,
    content: string,
    options?: SaveRuleOptions,
  ): Promise<RuleSaveResult> =>
    options === undefined
      ? ipcRenderer.invoke(IPC_CHANNELS.RULES_SAVE, ruleId, content)
      : ipcRenderer.invoke(IPC_CHANNELS.RULES_SAVE, ruleId, content, options),
  deploy: (ruleId: RuleFileId): Promise<RuleFileContent> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_DEPLOY, ruleId),
  resolveConflict: (
    ruleId: RuleFileId,
    strategy: RuleConflictResolutionStrategy,
    options?: ResolveRuleConflictOptions,
  ): Promise<RuleResolveConflictResult> =>
    options === undefined
      ? ipcRenderer.invoke(
          IPC_CHANNELS.RULES_RESOLVE_CONFLICT,
          ruleId,
          strategy,
        )
      : ipcRenderer.invoke(
          IPC_CHANNELS.RULES_RESOLVE_CONFLICT,
          ruleId,
          strategy,
          options,
        ),
  rewrite: (payload: RuleRewriteRequest): Promise<RuleRewriteResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_REWRITE, payload),
  addProject: (input: CreateRuleProjectInput): Promise<RuleFileDescriptor> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_ADD_PROJECT, input),
  scanProject: (rootPath: string): Promise<ScanProjectRulesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_SCAN_PROJECT, rootPath),
  importScannedProject: (
    input: ImportScannedProjectRulesInput,
  ): Promise<ImportScannedProjectRulesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_IMPORT_SCANNED_PROJECT, input),
  removeProject: (projectId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_REMOVE_PROJECT, projectId),
  removeMissingProjects: (
    ruleIds: string[],
  ): Promise<RuleMissingCleanupResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_REMOVE_MISSING_PROJECTS, ruleIds),
  importRecords: (
    records: RuleBackupRecord[],
    options?: { replace?: boolean },
  ): Promise<{ success: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_IMPORT_RECORDS, records, options),
  deleteVersion: (
    ruleId: RuleFileId,
    versionId: string,
  ): Promise<RuleVersionSnapshot[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_VERSION_DELETE, ruleId, versionId),
};
