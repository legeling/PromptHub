import { rewriteRuleWithAi } from "@prompthub/core";
import { isRuleFileId } from "@prompthub/shared";
import { ipcMain } from "electron";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import {
  RULE_OUT_OF_SYNC_ERROR_CODE,
  type CreateRuleProjectInput,
  type ImportScannedProjectRulesInput,
  type ImportScannedProjectRulesResult,
  type ReadRuleOptions,
  type ResolveRuleConflictOptions,
  type RuleBackupRecord,
  type RuleConflictResolutionStrategy,
  type RuleFileContent,
  type RuleFileDescriptor,
  type RuleFileId,
  type RuleMissingCleanupResult,
  type RuleResolveConflictResult,
  type RuleRewriteRequest,
  type RuleRewriteResult,
  type RuleSaveConflictResult,
  type RuleSaveResult,
  type RuleVersionSnapshot,
  type SaveRuleOptions,
  type ScanProjectRulesResult,
} from "@prompthub/shared/types";
import {
  createProjectRule,
  deployRuleContent,
  deleteRuleVersion,
  exportRuleBackupRecords,
  importRuleBackupRecords,
  importScannedProjectRules,
  listCachedRuleDescriptors,
  readRuleContent,
  removeProjectRule,
  removeMissingProjectRules,
  resolveRuleConflict,
  scanProjectRules,
  scanRuleDescriptors,
  saveRuleContent,
} from "../services/rules-workspace";

interface OutOfSyncErrorShape {
  code: typeof RULE_OUT_OF_SYNC_ERROR_CODE;
  ruleId: RuleFileId;
  targetPath: string;
  targetContent?: string;
  targetFingerprint?: string;
  descriptor?: RuleFileDescriptor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isRuleOutOfSyncErrorLike(
  error: unknown,
): error is OutOfSyncErrorShape {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as Record<string, unknown>;
  return (
    candidate.code === RULE_OUT_OF_SYNC_ERROR_CODE &&
    typeof candidate.ruleId === "string" &&
    typeof candidate.targetPath === "string"
  );
}

function toRuleSaveConflictResult(
  error: OutOfSyncErrorShape,
): RuleSaveConflictResult {
  return {
    conflict: true,
    code: RULE_OUT_OF_SYNC_ERROR_CODE,
    ruleId: error.ruleId,
    targetPath: error.targetPath,
    syncStatus: "out-of-sync",
    targetContent:
      typeof error.targetContent === "string" ? error.targetContent : "",
    ...(typeof error.targetFingerprint === "string"
      ? { targetFingerprint: error.targetFingerprint }
      : {}),
    descriptor: error.descriptor,
  };
}

export function registerRulesIPC(): void {
  ipcMain.handle(
    IPC_CHANNELS.RULES_LIST,
    async (): Promise<RuleFileDescriptor[]> => {
      return listCachedRuleDescriptors();
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_SCAN,
    async (): Promise<RuleFileDescriptor[]> => {
      return scanRuleDescriptors();
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_READ,
    async (
      _event,
      ruleId: RuleFileId,
      options?: ReadRuleOptions,
    ): Promise<RuleFileContent> => {
      if (typeof ruleId !== "string" || !isRuleFileId(ruleId)) {
        throw new Error("rules:read requires a valid ruleId");
      }
      if (options !== undefined) {
        if (!isPlainObject(options)) {
          throw new Error("rules:read options must be an object");
        }
        if (
          options.readonly !== undefined &&
          typeof options.readonly !== "boolean"
        ) {
          throw new Error("rules:read options.readonly must be a boolean");
        }
      }
      return options?.readonly === true
        ? readRuleContent(ruleId, { readonly: true })
        : readRuleContent(ruleId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_DEPLOY,
    async (_event, ruleId: RuleFileId): Promise<RuleFileContent> => {
      if (typeof ruleId !== "string" || !isRuleFileId(ruleId))
        throw new Error("rules:deploy requires a valid ruleId");
      return deployRuleContent(ruleId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_SAVE,
    async (
      _event,
      ruleId: RuleFileId,
      content: string,
      options?: SaveRuleOptions,
    ): Promise<RuleSaveResult> => {
      if (typeof ruleId !== "string" || !isRuleFileId(ruleId)) {
        throw new Error("rules:save requires a valid ruleId");
      }
      if (typeof content !== "string") {
        throw new Error("rules:save requires a string content");
      }
      if (options !== undefined) {
        if (!isPlainObject(options)) {
          throw new Error("rules:save options must be an object");
        }
        if (
          options.forceOverwrite !== undefined &&
          typeof options.forceOverwrite !== "boolean"
        ) {
          throw new Error("rules:save options.forceOverwrite must be a boolean");
        }
        if (
          options.expectedTargetFingerprint !== undefined &&
          (typeof options.expectedTargetFingerprint !== "string" ||
            options.expectedTargetFingerprint.trim().length === 0 ||
            options.expectedTargetFingerprint.includes("\0"))
        ) {
          throw new Error(
            "rules:save options.expectedTargetFingerprint must be a non-empty string",
          );
        }
      }

      const forceOverwrite = options?.forceOverwrite === true;
      const expectedTargetFingerprint =
        typeof options?.expectedTargetFingerprint === "string"
          ? options.expectedTargetFingerprint
          : undefined;
      try {
        return await saveRuleContent(ruleId, content, {
          rejectOutOfSync: !forceOverwrite,
          ...(expectedTargetFingerprint !== undefined
            ? { expectedTargetFingerprint }
            : {}),
        });
      } catch (error) {
        if (isRuleOutOfSyncErrorLike(error)) {
          return toRuleSaveConflictResult(error);
        }
        throw error;
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_RESOLVE_CONFLICT,
    async (
      _event,
      ruleId: RuleFileId,
      strategy: RuleConflictResolutionStrategy,
      options?: ResolveRuleConflictOptions,
    ): Promise<RuleResolveConflictResult> => {
      if (!ruleId || typeof ruleId !== "string") {
        throw new Error("rules:resolveConflict requires a ruleId");
      }
      if (strategy !== "use-managed" && strategy !== "use-target") {
        throw new Error("rules:resolveConflict requires a valid strategy");
      }
      if (options !== undefined) {
        if (!isPlainObject(options)) {
          throw new Error("rules:resolveConflict options must be an object");
        }
        if (
          options.expectedTargetFingerprint !== undefined &&
          (typeof options.expectedTargetFingerprint !== "string" ||
            options.expectedTargetFingerprint.trim().length === 0 ||
            options.expectedTargetFingerprint.includes("\0"))
        ) {
          throw new Error(
            "rules:resolveConflict options.expectedTargetFingerprint must be a non-empty string",
          );
        }
      }

      const expectedTargetFingerprint =
        typeof options?.expectedTargetFingerprint === "string"
          ? options.expectedTargetFingerprint
          : undefined;
      try {
        return expectedTargetFingerprint !== undefined
          ? await resolveRuleConflict(ruleId, strategy, {
              expectedTargetFingerprint,
            })
          : await resolveRuleConflict(ruleId, strategy);
      } catch (error) {
        if (isRuleOutOfSyncErrorLike(error)) {
          return toRuleSaveConflictResult(error);
        }
        throw error;
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_REWRITE,
    async (_event, payload: RuleRewriteRequest): Promise<RuleRewriteResult> => {
      if (!payload || typeof payload.instruction !== "string") {
        throw new Error("rules:rewrite requires an instruction payload");
      }

      return rewriteRuleWithAi(payload);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_ADD_PROJECT,
    async (
      _event,
      input: CreateRuleProjectInput,
    ): Promise<RuleFileDescriptor> => {
      if (
        !input ||
        typeof input.name !== "string" ||
        typeof input.rootPath !== "string"
      ) {
        throw new Error("rules:addProject requires name and rootPath");
      }

      return createProjectRule(input);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_SCAN_PROJECT,
    async (_event, rootPath: string): Promise<ScanProjectRulesResult> => {
      if (typeof rootPath !== "string" || rootPath.trim().length === 0) {
        throw new Error("rules:scanProject requires a non-empty rootPath");
      }

      return scanProjectRules(rootPath);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_IMPORT_SCANNED_PROJECT,
    async (
      _event,
      input: ImportScannedProjectRulesInput,
    ): Promise<ImportScannedProjectRulesResult> => {
      if (
        !input ||
        typeof input !== "object" ||
        typeof input.rootPath !== "string" ||
        input.rootPath.trim().length === 0 ||
        !Array.isArray(input.relativePaths) ||
        input.relativePaths.length === 0 ||
        input.relativePaths.some(
          (relativePath) =>
            typeof relativePath !== "string" ||
            relativePath.trim().length === 0,
        )
      ) {
        throw new Error(
          "rules:importScannedProject requires rootPath and non-empty relativePaths",
        );
      }
      if (
        input.projectName !== undefined &&
        typeof input.projectName !== "string"
      ) {
        throw new Error(
          "rules:importScannedProject projectName must be a string",
        );
      }

      return importScannedProjectRules(input);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_REMOVE_PROJECT,
    async (_event, projectId: string): Promise<{ success: boolean }> => {
      if (!projectId || typeof projectId !== "string") {
        throw new Error("rules:removeProject requires a project id");
      }
      await removeProjectRule(projectId);
      return { success: true };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_REMOVE_MISSING_PROJECTS,
    async (_event, ruleIds: string[]): Promise<RuleMissingCleanupResult> => {
      if (
        !Array.isArray(ruleIds) ||
        ruleIds.some((ruleId) => typeof ruleId !== "string")
      ) {
        throw new Error("rules:removeMissingProjects requires string ids");
      }
      return removeMissingProjectRules(ruleIds);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_IMPORT_RECORDS,
    async (
      _event,
      records: RuleBackupRecord[],
      options?: { replace?: boolean },
    ): Promise<{ success: boolean }> => {
      if (!Array.isArray(records)) {
        throw new Error("rules:importRecords requires an array payload");
      }
      await importRuleBackupRecords(records, {
        replace: options?.replace === true,
      });
      return { success: true };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RULES_VERSION_DELETE,
    async (
      _event,
      ruleId: RuleFileId,
      versionId: string,
    ): Promise<RuleVersionSnapshot[]> => {
      if (!ruleId || typeof ruleId !== "string") {
        throw new Error("rules:version:delete requires a ruleId");
      }
      if (!versionId || typeof versionId !== "string") {
        throw new Error("rules:version:delete requires a versionId");
      }
      return deleteRuleVersion(ruleId, versionId);
    },
  );
}
