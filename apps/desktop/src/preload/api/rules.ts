import { ipcRenderer } from "electron";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CreateRuleProjectInput,
  ImportScannedProjectRulesInput,
  ImportScannedProjectRulesResult,
  RuleBackupRecord,
  RuleConflictResolutionStrategy,
  RuleFileContent,
  RuleFileDescriptor,
  RuleFileId,
  RuleMissingCleanupResult,
  RuleRewriteRequest,
  RuleRewriteResult,
  RuleVersionSnapshot,
  ScanProjectRulesResult,
} from "@prompthub/shared/types";

export const rulesApi = {
  list: (): Promise<RuleFileDescriptor[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_LIST),
  scan: (): Promise<RuleFileDescriptor[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_SCAN),
  read: (ruleId: RuleFileId): Promise<RuleFileContent> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_READ, ruleId),
  save: (ruleId: RuleFileId, content: string): Promise<RuleFileContent> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_SAVE, ruleId, content),
  deploy: (ruleId: RuleFileId): Promise<RuleFileContent> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_DEPLOY, ruleId),
  resolveConflict: (
    ruleId: RuleFileId,
    strategy: RuleConflictResolutionStrategy,
  ): Promise<RuleFileContent> =>
    ipcRenderer.invoke(IPC_CHANNELS.RULES_RESOLVE_CONFLICT, ruleId, strategy),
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
