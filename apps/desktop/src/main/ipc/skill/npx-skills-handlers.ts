/**
 * Desktop 主进程 `npx skills` 扫描、增量导入与反向导出 IPC 处理器。
 *
 * 所有入口在写盘与写库前执行严格白名单与类型校验（fail-closed），
 * 拒绝非法参数并确保原数据库与本地文件系统保持不变。
 */

import { ipcMain } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  ExportNpxSkillsLockRequest,
  ExportNpxSkillsLockResult,
  ImportNpxSkillsRequest,
  ImportNpxSkillsResult,
  ScanNpxSkillsRequest,
  ScanNpxSkillsResult,
} from "@prompthub/shared/types";
import { isValidNpxSkillConflictStrategy } from "@prompthub/shared/utils/npx-skills";
import { exportNpxSkillsLock } from "@prompthub/core/skills/npx-skills-export";
import {
  importNpxSkills,
  scanNpxSkills,
} from "@prompthub/core/skills/npx-skills-import";
import { validatePathSyntax } from "@prompthub/core/skills/npx-skills-fs";
import type { SkillIPCContext } from "./shared";

const MAX_STRING_ARRAY_ITEMS = 500;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/**
 * 判断未知值是否为普通对象。
 *
 * @param value - 待判定值
 * @returns 普通对象返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验可选路径字段：必须为非空安全路径字符串。
 *
 * @param value - 原始字段值
 * @param fieldName - 错误提示中的字段名称
 * @returns 校验通过的路径字符串或 `undefined`
 * @throws {Error} 字段非字符串、为空或含危险控制字符时抛出
 */
function validateOptionalPathField(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a non-empty string`);
  }

  return validatePathSyntax(value, fieldName);
}

/**
 * 校验可选布尔字段。
 *
 * @param value - 原始字段值
 * @param fieldName - 错误提示中的字段名称
 * @returns 布尔值或 `undefined`
 * @throws {Error} 字段非布尔值时抛出
 */
function validateOptionalBooleanField(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "boolean") {
    throw new Error(`${fieldName} must be a boolean`);
  }

  return value;
}

/**
 * 校验可选字符串数组字段（支持有界长度与防控制字符检查）。
 *
 * @param value - 原始字段值
 * @param fieldName - 错误提示中的字段名称
 * @param validateAsPath - 是否按路径语法校验每个元素
 * @returns 校验后的字符串数组或 `undefined`
 * @throws {Error} 字段非数组、超限或元素非法时抛出
 */
function validateOptionalStringArrayField(
  value: unknown,
  fieldName: string,
  validateAsPath: boolean,
  rejectEmpty: boolean,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings`);
  }

  if (rejectEmpty && value.length === 0) {
    throw new Error(`${fieldName} must contain at least one entry`);
  }

  if (value.length > MAX_STRING_ARRAY_ITEMS) {
    throw new Error(`${fieldName} exceeds maximum allowed items`);
  }

  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${fieldName} entries must be non-empty strings`);
    }

    if (validateAsPath) {
      normalized.push(validatePathSyntax(item, `${fieldName} entry`));
      continue;
    }

    if (CONTROL_CHAR_PATTERN.test(item)) {
      throw new Error(`${fieldName} entries must not contain control characters`);
    }

    normalized.push(item.trim());
  }

  return normalized;
}

/**
 * 校验 `skill:scanNpxSkills` 的 IPC 请求对象。
 *
 * @param rawRequest - 渲染层传入的原始参数
 * @returns 校验后的 `ScanNpxSkillsRequest`
 * @throws {Error} 参数结构或字段类型不合法时抛出
 */
export function validateScanNpxSkillsIpcRequest(
  rawRequest: unknown,
): ScanNpxSkillsRequest {
  if (rawRequest === undefined) {
    return {};
  }

  if (!isPlainRecord(rawRequest)) {
    throw new Error("skill:scanNpxSkills request must be an object");
  }

  return {
    lockPath: validateOptionalPathField(rawRequest.lockPath, "lockPath"),
    projectDir: validateOptionalPathField(rawRequest.projectDir, "projectDir"),
    searchDirs: validateOptionalStringArrayField(
      rawRequest.searchDirs,
      "searchDirs",
      true,
      false,
    ),
    includeGlobal: validateOptionalBooleanField(
      rawRequest.includeGlobal,
      "includeGlobal",
    ),
  };
}

/**
 * 校验 `skill:importNpxSkills` 的 IPC 请求对象（写前校验，非法策略或入参直接拒绝）。
 *
 * @param rawRequest - 渲染层传入的原始参数
 * @returns 校验后的 `ImportNpxSkillsRequest`
 * @throws {Error} 参数结构、冲突策略或字段类型不合法时抛出
 */
export function validateImportNpxSkillsIpcRequest(
  rawRequest: unknown,
): ImportNpxSkillsRequest {
  if (rawRequest === undefined) {
    return {};
  }

  if (!isPlainRecord(rawRequest)) {
    throw new Error("skill:importNpxSkills request must be an object");
  }

  const base = validateScanNpxSkillsIpcRequest(rawRequest);
  let strategy: ImportNpxSkillsRequest["strategy"];
  if (rawRequest.strategy !== undefined) {
    if (!isValidNpxSkillConflictStrategy(rawRequest.strategy)) {
      throw new Error("strategy must be skip, overwrite, or rename");
    }
    strategy = rawRequest.strategy;
  }

  return {
    ...base,
    strategy,
    entryIds: validateOptionalStringArrayField(
      rawRequest.entryIds,
      "entryIds",
      false,
      true,
    ),
    skillNames: validateOptionalStringArrayField(
      rawRequest.skillNames,
      "skillNames",
      false,
      true,
    ),
    includeRemote: validateOptionalBooleanField(
      rawRequest.includeRemote,
      "includeRemote",
    ),
    dryRun: validateOptionalBooleanField(rawRequest.dryRun, "dryRun"),
  };
}

/**
 * 校验 `skill:exportNpxSkillsLock` 的 IPC 请求对象。
 *
 * @param rawRequest - 渲染层传入的原始参数
 * @returns 校验后的 `ExportNpxSkillsLockRequest`
 * @throws {Error} 参数结构或字段类型不合法时抛出
 */
export function validateExportNpxSkillsLockIpcRequest(
  rawRequest: unknown,
): ExportNpxSkillsLockRequest {
  if (rawRequest === undefined) {
    return {};
  }

  if (!isPlainRecord(rawRequest)) {
    throw new Error("skill:exportNpxSkillsLock request must be an object");
  }

  return {
    skillIds: validateOptionalStringArrayField(
      rawRequest.skillIds,
      "skillIds",
      false,
      true,
    ),
    skillNames: validateOptionalStringArrayField(
      rawRequest.skillNames,
      "skillNames",
      false,
      true,
    ),
    outputPath: validateOptionalPathField(rawRequest.outputPath, "outputPath"),
    overwrite: validateOptionalBooleanField(rawRequest.overwrite, "overwrite"),
  };
}

/**
 * 注册 `npx skills` 扫描、增量导入与反向导出 IPC 通道。
 *
 * @param context - Skill IPC 共享上下文（包含 SQLite `SkillDB`）
 * @returns 无返回值
 * @throws {never} 本函数注册过程不主动抛出业务异常
 */
export function registerSkillNpxHandlers({ db }: SkillIPCContext): void {
  ipcMain.handle(
    IPC_CHANNELS.SKILL_SCAN_NPX_SKILLS,
    async (_, rawRequest: unknown): Promise<ScanNpxSkillsResult> => {
      const request = validateScanNpxSkillsIpcRequest(rawRequest);
      return scanNpxSkills(db, request);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SKILL_IMPORT_NPX_SKILLS,
    async (_, rawRequest: unknown): Promise<ImportNpxSkillsResult> => {
      const request = validateImportNpxSkillsIpcRequest(rawRequest);
      return importNpxSkills(db, request);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SKILL_EXPORT_NPX_SKILLS_LOCK,
    async (_, rawRequest: unknown): Promise<ExportNpxSkillsLockResult> => {
      const request = validateExportNpxSkillsLockIpcRequest(rawRequest);
      return exportNpxSkillsLock(db, request);
    },
  );
}
