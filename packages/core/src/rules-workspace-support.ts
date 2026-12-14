import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";

import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import { KNOWN_RULE_FILE_TEMPLATES } from "@prompthub/shared/constants/rules";
import {
  RULE_OUT_OF_SYNC_ERROR_CODE,
  type CreateRuleProjectInput,
  type CustomRuleFileId,
  type ImportScannedProjectRulesInput,
  type ImportScannedProjectRulesResult,
  type ReadRuleOptions,
  type ResolveRuleConflictOptions,
  type RuleBackupRecord,
  type RuleConflictResolutionStrategy,
  type RuleFileContent,
  type RuleFileDescriptor,
  type RuleFileGroup,
  type RuleFileId,
  type RuleMissingCleanupResult,
  type RuleSyncStatus,
  type RuleVersionSnapshot,
  type ScanProjectRulesResult,
} from "@prompthub/shared/types";

import type { RuleDB } from "./database";

export { RULE_OUT_OF_SYNC_ERROR_CODE };
export const RULE_VERSION_LIMIT = 20;
export const LEGACY_RULE_HISTORY_DIR_NAME = "rule-history";
export const SAFE_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export type ProjectRuleId = `project:${string}`;

/**
 * 读取规则内容时的可选参数。
 */
export type ReadRuleContentOptions = ReadRuleOptions;

/**
 * 解决同步冲突时的可选参数。
 */
export type ResolveRuleConflictContentOptions = ResolveRuleConflictOptions;

/**
 * 保存规则内容时的冲突保护与并发提交选项。
 */
export interface SaveRuleContentOptions {
  /** 为 `true` 时，若外部目标文件已偏离上次托管副本（`out-of-sync`），拒绝静默覆写并抛出 `RuleOutOfSyncError`。 */
  rejectOutOfSync?: boolean;
  /** 将本次保存（含确认覆盖）绑定到调用方已展示的外部版本指纹；落盘前若磁盘内容已再次变化，仍拒绝覆盖并抛出最新 `RuleOutOfSyncError`。 */
  expectedTargetFingerprint?: string;
  /** 仅限内部并发测试注入：在临时文件写入完成、同步临界区校验并替换目标文件前触发。 */
  onBeforeTargetCommit?: () => Promise<void> | void;
}

/**
 * 当外部规则目标文件已发生外部修改（`out-of-sync`）或确认覆盖期间版本漂移时抛出的结构化异常。
 */
export class RuleOutOfSyncError extends Error {
  readonly code = RULE_OUT_OF_SYNC_ERROR_CODE;
  readonly ruleId: RuleFileId;
  readonly targetPath: string;
  readonly syncStatus = "out-of-sync" as const;
  readonly targetContent?: string;
  readonly targetFingerprint?: string;
  readonly descriptor?: RuleFileDescriptor;

  constructor(
    ruleId: RuleFileId,
    targetPath: string,
    targetContent?: string,
    descriptor?: RuleFileDescriptor,
    targetFingerprint?: string,
  ) {
    super(
      `Rule "${ruleId}" target file has external changes (out-of-sync) and cannot be overwritten without explicit confirmation`,
    );
    this.name = "RuleOutOfSyncError";
    this.ruleId = ruleId;
    this.targetPath = targetPath;
    this.targetContent = targetContent;
    this.targetFingerprint = targetFingerprint;
    this.descriptor = descriptor;
  }
}

export interface StoredRuleMeta {
  id: RuleFileId;
  scope: "global" | "project";
  platformId: RuleFileDescriptor["platformId"];
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  canonicalFileName: string;
  description: string;
  managedPath: string;
  targetPath: string;
  projectRootPath?: string | null;
  syncStatus?: RuleSyncStatus;
  createdAt: string;
  updatedAt: string;
}

export interface StoredRuleVersionIndexEntry {
  id: string;
  savedAt: string;
  source: RuleVersionSnapshot["source"];
  fileName: string;
}

export interface RuleSyncInspection {
  exists: boolean;
  syncStatus: RuleSyncStatus;
  targetContent?: string;
  targetFingerprint?: string;
}

export interface ImportRuleBackupRecordsOptions {
  replace?: boolean;
}

export interface ExtraGlobalRuleTemplate {
  id: CustomRuleFileId;
  platformId: RuleFileDescriptor["platformId"];
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  name: string;
  description: string;
  group: RuleFileGroup;
}

export interface RulesWorkspaceServiceDeps {
  getRulesDir: () => string;
  assertStorageAvailable?: () => void;
  createRuleDb: () => RuleDB;
  getPlatformGlobalRulePath: (platform: SkillPlatform) => string | null;
  getPlatformRootDir: (platform: SkillPlatform) => string;
  getExtraGlobalRuleTemplates?: () => ExtraGlobalRuleTemplate[];
  getExtraGlobalRuleTargetPath?: (template: ExtraGlobalRuleTemplate) => string;
}

export interface RulesWorkspaceService {
  listRuleDescriptors: () => Promise<RuleFileDescriptor[]>;
  listCachedRuleDescriptors: () => Promise<RuleFileDescriptor[]>;
  scanRuleDescriptors: () => Promise<RuleFileDescriptor[]>;
  getProjectMetaById: (ruleId: ProjectRuleId) => Promise<StoredRuleMeta | null>;
  resolveRuleMeta: (ruleId: RuleFileId) => Promise<StoredRuleMeta>;
  readRuleContent: (
    ruleId: RuleFileId,
    options?: ReadRuleContentOptions,
  ) => Promise<RuleFileContent>;
  deployRuleContent: (ruleId: RuleFileId) => Promise<RuleFileContent>;
  saveRuleContent: (
    ruleId: RuleFileId,
    content: string,
    options?: SaveRuleContentOptions,
  ) => Promise<RuleFileContent>;
  resolveRuleConflict: (
    ruleId: RuleFileId,
    strategy: RuleConflictResolutionStrategy,
    options?: ResolveRuleConflictContentOptions,
  ) => Promise<RuleFileContent>;
  deleteRuleVersion: (
    ruleId: RuleFileId,
    versionId: string,
  ) => Promise<RuleVersionSnapshot[]>;
  createProjectRule: (
    input: CreateRuleProjectInput,
  ) => Promise<RuleFileDescriptor>;
  scanProjectRules: (rootPath: string) => Promise<ScanProjectRulesResult>;
  importScannedProjectRules: (
    input: ImportScannedProjectRulesInput,
  ) => Promise<ImportScannedProjectRulesResult>;
  bootstrapRuleWorkspace: () => Promise<void>;
  removeProjectRule: (projectId: string) => Promise<void>;
  removeMissingProjectRules: (
    ruleIds: string[],
  ) => Promise<RuleMissingCleanupResult>;
  exportRuleBackupRecords: () => Promise<RuleBackupRecord[]>;
  importRuleBackupRecords: (
    records: RuleBackupRecord[],
    options?: ImportRuleBackupRecordsOptions,
  ) => Promise<void>;
}

export function isProjectRuleFileId(
  ruleId: RuleFileId,
): ruleId is ProjectRuleId {
  return ruleId.startsWith("project:");
}

export function isCustomRuleFileId(
  ruleId: RuleFileId,
): ruleId is CustomRuleFileId {
  return ruleId.startsWith("custom:");
}

export function assertSafeProjectId(projectId: string): void {
  if (!SAFE_PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error(
      "Invalid rule project id: project id contains unsafe characters",
    );
  }
}

const CASE_INSENSITIVE_PLATFORMS = new Set<NodeJS.Platform>([
  "darwin",
  "win32",
]);

/**
 * 沿最长存在祖先目录解析真实物理路径（还原符号链接与大小写不敏感卷的真实磁盘大小写），
 * 再拼接尚未创建的尾部路径段；若祖先目录不可读则平滑回退到词法规范路径。
 *
 * @param inputPath - 待规范化的文件路径
 * @returns 物理祖先规范化后的绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveCanonicalExistingPath(inputPath: string): string {
  const resolved = path.normalize(path.resolve(inputPath));
  let current = resolved;
  const missingSegments: string[] = [];

  while (true) {
    try {
      const canonicalAncestor = fs.realpathSync.native(current);
      if (missingSegments.length === 0) {
        return path.normalize(canonicalAncestor);
      }
      return path.normalize(
        path.join(canonicalAncestor, ...missingSegments.reverse()),
      );
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingSegments.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 判断两个路径是否指向同一目标：先沿存在祖先做真实路径规范化，
 * 并在大小写不敏感平台（`darwin` / `win32`）上叠加小写归一化，防止改大小写或别名绕过冲突检测。
 *
 * @param left - 左侧路径
 * @param right - 右侧路径
 * @param platform - 用于大小写判定的目标平台（默认当前运行平台）
 * @returns 两个路径是否等价
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeComparableRulePath(
  inputPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const canonical = resolveCanonicalExistingPath(inputPath);
  if (CASE_INSENSITIVE_PLATFORMS.has(platform)) {
    return canonical.toLowerCase();
  }
  return canonical;
}

export function pathsEqual(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    normalizeComparableRulePath(left, platform) ===
    normalizeComparableRulePath(right, platform)
  );
}

export function encodeRuleId(ruleId: RuleFileId): string {
  return encodeURIComponent(ruleId);
}

export function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function hasErrorCode(value: unknown): value is { code?: unknown } {
  return typeof value === "object" && value !== null && "code" in value;
}

const POSIX_PATH_SEPARATOR = "/";
const SCOPED_RULE_PREFIX_GROUPS: ReadonlyArray<{
  readonly prefix: string;
  readonly group: RuleFileGroup;
}> = [
  {
    prefix: "custom:claude-rule:",
    group: "assistant",
  },
  {
    prefix: "custom:cursor-rule:",
    group: "assistant",
  },
  {
    prefix: "custom:kilo-rule:",
    group: "tooling",
  },
  {
    prefix: "custom:cline-rule:",
    group: "tooling",
  },
];

/**
 * 解析规则在列表、详情与备份中的展示名称：
 * - 若 `canonicalFileName` 为相对路径（含 `/`），直接保留完整相对路径，区分同项目或同平台下不同子目录的同名文件；
 * - 若为单文件名，则优先展示真实 `targetPath` 的文件名（兼容 Qoder `context.fileName`、Devin `AGENT.md` 等覆写文件名）。
 *
 * @param canonicalFileName - 规则记录中保存的规范文件名或相对路径
 * @param targetPath - 外部目标文件绝对路径
 * @returns 展示用文件名或相对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveDisplayedRuleFileName(
  canonicalFileName: string,
  targetPath: string,
): string {
  if (canonicalFileName.includes(POSIX_PATH_SEPARATOR)) {
    return canonicalFileName;
  }
  const targetFileName = path.basename(targetPath);
  if (targetFileName) {
    return targetFileName;
  }
  return canonicalFileName;
}

export function getErrorCode(error: unknown): string | undefined {
  if (!hasErrorCode(error)) {
    return undefined;
  }

  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeRuleVersionSource(
  value: unknown,
): RuleVersionSnapshot["source"] {
  if (value === "create" || value === "manual-save" || value === "ai-rewrite") {
    return value;
  }

  if (typeof value === "string" && value.toLowerCase().includes("rewrite")) {
    return "ai-rewrite";
  }

  return "manual-save";
}

export function normalizeLegacySavedAt(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }

  return null;
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function ruleGroupForKnownId(ruleId: RuleFileId): RuleFileGroup {
  if (isProjectRuleFileId(ruleId)) {
    return "workspace";
  }

  if (isCustomRuleFileId(ruleId)) {
    for (const entry of SCOPED_RULE_PREFIX_GROUPS) {
      if (ruleId.startsWith(entry.prefix)) {
        return entry.group;
      }
    }
    return "assistant";
  }

  return KNOWN_RULE_FILE_TEMPLATES[ruleId].group;
}
