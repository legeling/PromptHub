import { ipcMain } from "electron";

import { isSafeSegment } from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  AgentConfigBackupDeleteRequest,
  AgentConfigBackupListRequest,
  AgentConfigBackupRestoreRequest,
  AgentLegacyArtifactExecuteRequest,
  AgentLegacyArtifactPreviewRequest,
} from "@prompthub/shared/types";

import {
  ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID,
  ERR_LEGACY_ARTIFACT_INPUT_INVALID,
  ERR_LEGACY_ARTIFACT_OPERATION_FAILED,
  type DesktopAgentConfigBackupService,
} from "../services/agent-config-backup-service";

const ERR_AGENT_CONFIG_BACKUP_OPERATION_FAILED =
  "AGENT_CONFIG_BACKUP_OPERATION_FAILED";

const MAX_IDENTIFIER_LENGTH = 128;
const MAX_BACKUP_ID_LENGTH = 256;
const MAX_PREVIEW_PROJECT_DIRS = 32;
const MAX_PROJECT_DIR_LENGTH = 4096;
const MAX_SELECTED_LEGACY_ITEMS = 10_000;
const BACKUP_ID_PART_COUNT = 2;

const PREVIEW_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/u;
const ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const PUBLIC_CONFIG_BACKUP_ERROR_PATTERN =
  /^AGENT_CONFIG_BACKUP_[A-Z0-9_]+$/u;
const PUBLIC_LEGACY_ARTIFACT_ERROR_PATTERN =
  /^(?:LEGACY_ARTIFACT|AGENT_CONFIG_BACKUP)_[A-Z0-9_]+$/u;

const LIST_BACKUP_ALLOWED_KEYS = new Set(["agentId"]);
const RESTORE_BACKUP_ALLOWED_KEYS = new Set(["backupId"]);
const DELETE_BACKUP_ALLOWED_KEYS = new Set(["backupId", "allowDeleteLatest"]);
const PREVIEW_LEGACY_ALLOWED_KEYS = new Set(["projectDirs"]);
const EXECUTE_LEGACY_ALLOWED_KEYS = new Set([
  "previewId",
  "selectedItemIds",
  "dryRun",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  errorCode: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new Error(errorCode);
    }
  }
}

function requireValidBackupId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_BACKUP_ID_LENGTH ||
    value.trim() !== value
  ) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  const parts = value.split("/");
  if (parts.length !== BACKUP_ID_PART_COUNT) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  if (!isSafeSegment(parts[0]) || !isSafeSegment(parts[1])) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  return value;
}

function parseListBackupsRequest(
  input: unknown,
): AgentConfigBackupListRequest {
  if (input === undefined) {
    return {};
  }
  if (!isPlainRecord(input)) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  assertAllowedKeys(
    input,
    LIST_BACKUP_ALLOWED_KEYS,
    ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID,
  );

  const rawAgentId = input.agentId;
  if (rawAgentId === undefined) {
    return {};
  }
  if (
    typeof rawAgentId !== "string" ||
    rawAgentId.length === 0 ||
    rawAgentId.length > MAX_IDENTIFIER_LENGTH ||
    rawAgentId.trim() !== rawAgentId ||
    !isSafeSegment(rawAgentId)
  ) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  return {
    agentId: rawAgentId,
  };
}

function parseRestoreBackupRequest(
  input: unknown,
): AgentConfigBackupRestoreRequest {
  if (!isPlainRecord(input)) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  // 严禁接受渲染层传入 targetPath 或 allowedTargetPaths，白名单完全由主进程独立推导
  assertAllowedKeys(
    input,
    RESTORE_BACKUP_ALLOWED_KEYS,
    ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID,
  );
  return {
    backupId: requireValidBackupId(input.backupId),
  };
}

function parseDeleteBackupRequest(
  input: unknown,
): AgentConfigBackupDeleteRequest {
  if (!isPlainRecord(input)) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  assertAllowedKeys(
    input,
    DELETE_BACKUP_ALLOWED_KEYS,
    ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID,
  );

  const backupId = requireValidBackupId(input.backupId);
  const rawAllowDeleteLatest = input.allowDeleteLatest;
  if (
    rawAllowDeleteLatest !== undefined &&
    typeof rawAllowDeleteLatest !== "boolean"
  ) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }

  const request: AgentConfigBackupDeleteRequest = {
    backupId,
  };
  if (typeof rawAllowDeleteLatest === "boolean") {
    request.allowDeleteLatest = rawAllowDeleteLatest;
  }
  return request;
}

function parsePreviewLegacyArtifactsRequest(
  input: unknown,
): AgentLegacyArtifactPreviewRequest {
  if (input === undefined) {
    return {};
  }
  if (!isPlainRecord(input)) {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }
  assertAllowedKeys(
    input,
    PREVIEW_LEGACY_ALLOWED_KEYS,
    ERR_LEGACY_ARTIFACT_INPUT_INVALID,
  );

  const rawProjectDirs = input.projectDirs;
  if (rawProjectDirs === undefined) {
    return {};
  }
  if (
    !Array.isArray(rawProjectDirs) ||
    rawProjectDirs.length > MAX_PREVIEW_PROJECT_DIRS
  ) {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }

  const dedupedDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const candidate of rawProjectDirs) {
    if (
      typeof candidate !== "string" ||
      candidate.length === 0 ||
      candidate.length > MAX_PROJECT_DIR_LENGTH ||
      candidate.trim() !== candidate ||
      candidate.includes("\0")
    ) {
      throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
    }
    if (!seenDirs.has(candidate)) {
      seenDirs.add(candidate);
      dedupedDirs.push(candidate);
    }
  }

  return {
    projectDirs: dedupedDirs,
  };
}

function parseExecuteLegacyArtifactsRequest(
  input: unknown,
): AgentLegacyArtifactExecuteRequest {
  if (!isPlainRecord(input)) {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }
  // 严格只接受 previewId、selectedItemIds、dryRun，拒绝任何渲染层路径、阈值或摘要覆盖
  assertAllowedKeys(
    input,
    EXECUTE_LEGACY_ALLOWED_KEYS,
    ERR_LEGACY_ARTIFACT_INPUT_INVALID,
  );

  const rawPreviewId = input.previewId;
  if (
    typeof rawPreviewId !== "string" ||
    rawPreviewId.trim() !== rawPreviewId ||
    !PREVIEW_ID_PATTERN.test(rawPreviewId)
  ) {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }

  const rawSelectedIds = input.selectedItemIds;
  if (
    !Array.isArray(rawSelectedIds) ||
    rawSelectedIds.length > MAX_SELECTED_LEGACY_ITEMS
  ) {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }

  const selectedItemIds: string[] = [];
  for (const rawId of rawSelectedIds) {
    if (
      typeof rawId !== "string" ||
      rawId.trim() !== rawId ||
      !ITEM_ID_PATTERN.test(rawId)
    ) {
      throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
    }
    selectedItemIds.push(rawId);
  }

  const rawDryRun = input.dryRun;
  if (rawDryRun !== undefined && typeof rawDryRun !== "boolean") {
    throw new Error(ERR_LEGACY_ARTIFACT_INPUT_INVALID);
  }

  const request: AgentLegacyArtifactExecuteRequest = {
    previewId: rawPreviewId,
    selectedItemIds,
  };
  if (typeof rawDryRun === "boolean") {
    request.dryRun = rawDryRun;
  }
  return request;
}

function toPublicConfigBackupError(error: unknown): Error {
  if (
    error instanceof Error &&
    PUBLIC_CONFIG_BACKUP_ERROR_PATTERN.test(error.message)
  ) {
    return new Error(error.message);
  }
  console.error("[agent-config-backup] operation failed");
  return new Error(ERR_AGENT_CONFIG_BACKUP_OPERATION_FAILED);
}

function toPublicLegacyArtifactError(error: unknown): Error {
  if (
    error instanceof Error &&
    PUBLIC_LEGACY_ARTIFACT_ERROR_PATTERN.test(error.message)
  ) {
    return new Error(error.message);
  }
  console.error("[agent-legacy-artifacts] operation failed");
  return new Error(ERR_LEGACY_ARTIFACT_OPERATION_FAILED);
}

/**
 * 注册集中 Agent 配置备份与历史 `*.prompthub-*` 残留治理受控 IPC 通道：
 * - 所有入参均在 IPC 边界执行严格运行时类型与字段白名单校验；
 * - 所有异常统一收敛为规范错误码，严禁向渲染进程泄露堆栈、磁盘内部路径或凭据内容。
 *
 * @param service - 主进程集中配置备份与残留治理服务实例
 * @throws {Error} 重复注册同名通道时由 Electron `ipcMain.handle` 抛出异常
 */
export function registerAgentConfigBackupIPC(
  service: DesktopAgentConfigBackupService,
): void {
  ipcMain.handle(
    IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST,
    async (_event, input: unknown) => {
      try {
        const request = parseListBackupsRequest(input);
        return await service.listBackups(request);
      } catch (error) {
        throw toPublicConfigBackupError(error);
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE,
    async (_event, input: unknown) => {
      try {
        const request = parseRestoreBackupRequest(input);
        return await service.restoreBackup(request);
      } catch (error) {
        throw toPublicConfigBackupError(error);
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE,
    async (_event, input: unknown) => {
      try {
        const request = parseDeleteBackupRequest(input);
        return await service.deleteBackup(request);
      } catch (error) {
        throw toPublicConfigBackupError(error);
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW,
    async (_event, input: unknown) => {
      try {
        const request = parsePreviewLegacyArtifactsRequest(input);
        return await service.previewLegacyArtifacts(request);
      } catch (error) {
        throw toPublicLegacyArtifactError(error);
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE,
    async (_event, input: unknown) => {
      try {
        const request = parseExecuteLegacyArtifactsRequest(input);
        return await service.executeLegacyArtifacts(request);
      } catch (error) {
        throw toPublicLegacyArtifactError(error);
      }
    },
  );
}
