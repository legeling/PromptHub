import {
  KNOWN_RULE_FILE_TEMPLATES,
  PROJECT_RULE_FILE_TEMPLATES,
  RULE_FILE_GROUPS,
} from "../constants/rules";
import type { AIProtocol } from "./ai";

export type KnownRuleFileId = keyof typeof KNOWN_RULE_FILE_TEMPLATES;
export type CustomRuleFileId = `custom:${string}`;
export type RulePlatformId =
  | (typeof KNOWN_RULE_FILE_TEMPLATES)[keyof typeof KNOWN_RULE_FILE_TEMPLATES]["platformId"]
  | (typeof PROJECT_RULE_FILE_TEMPLATES)[keyof typeof PROJECT_RULE_FILE_TEMPLATES]["platformId"]
  | `custom:${string}`
  | "workspace";
export type RuleProjectKind = keyof typeof PROJECT_RULE_FILE_TEMPLATES;

export type RuleFileId =
  | KnownRuleFileId
  | CustomRuleFileId
  | `project:${string}`;

export type RuleFileGroup = (typeof RULE_FILE_GROUPS)[number];

export type RuleSyncStatus =
  | "synced"
  | "target-missing"
  | "out-of-sync"
  | "sync-error";

export interface RuleVersionSnapshot {
  id: string;
  savedAt: string;
  content: string;
  source: "manual-save" | "ai-rewrite" | "create";
}

export interface RuleFileDescriptor {
  id: RuleFileId;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  name: string;
  description: string;
  path: string;
  exists: boolean;
  group: RuleFileGroup;
  managedPath?: string;
  targetPath?: string;
  projectRootPath?: string | null;
  syncStatus?: RuleSyncStatus;
  /** 同目录下真实存在且优先级更高的只读覆写规则文件绝对路径（如 Codex / Pi 的 `AGENTS.override.md`）。 */
  overrideRulePath?: string;
  /** 同目录下触发覆写提示的覆写规则文件名（如 `"AGENTS.override.md"`）。 */
  overriddenByFileName?: string;
}

export interface RuleFileContent extends RuleFileDescriptor {
  content: string;
  managedExists?: boolean;
  targetContent?: string;
  /** 外部目标规则内容对应的只读版本指纹，用于将桌面端冲突覆盖确认绑定到已展示版本。 */
  targetFingerprint?: string;
  versions: RuleVersionSnapshot[];
}

export type RuleConflictResolutionStrategy = "use-managed" | "use-target";

/**
 * 解决规则同步冲突时的可选控制参数。
 * 当 `strategy === "use-managed"` 且传入 `expectedTargetFingerprint` 时，
 * 若二次确认期间外部文件再次变化或被删除，拒绝覆盖并返回结构化冲突载荷。
 */
export interface ResolveRuleConflictOptions {
  expectedTargetFingerprint?: string;
}

export const RULE_OUT_OF_SYNC_ERROR_CODE = "RULE_OUT_OF_SYNC" as const;
export const RULE_ROLLBACK_INCOMPLETE_ERROR_CODE =
  "RULE_ROLLBACK_INCOMPLETE" as const;

/**
 * 识别规则保存或冲突覆盖失败后「磁盘回滚未完成」的结构化错误（如目标文件不可读 `EACCES` 或隔离目录异常）。
 * 优先匹配结构化 `code` / `rollbackIncomplete` 字段，同时兼容跨 Electron IPC 序列化后的错误消息特征。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为回滚未完成错误
 * @throws {never} 本函数不主动抛出异常
 */
export function isRuleRollbackIncompleteError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as Record<string, unknown>;
  if (
    candidate.code === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE ||
    candidate.rollbackIncomplete === true
  ) {
    return true;
  }
  return (
    typeof candidate.message === "string" &&
    /\bRULE_ROLLBACK_INCOMPLETE\b|\brollback incomplete\b/i.test(
      candidate.message,
    )
  );
}

/**
 * 读取规则详情时的可选控制参数。
 * 当 `readonly: true` 时仅只读检测外部磁盘状态与版本指纹，绝不物化未入库规则或写回数据库。
 */
export interface ReadRuleOptions {
  readonly?: boolean;
}

/**
 * 桌面端保存规则时的冲突保护选项。
 * 默认启用外部修改冲突保护；仅在用户显式确认覆盖外部文件时传入 `forceOverwrite: true`，
 * 并建议附带弹窗当前展示的 `expectedTargetFingerprint`，防止覆盖期间再次产生的未展示外部改动。
 */
export interface SaveRuleOptions {
  forceOverwrite?: boolean;
  expectedTargetFingerprint?: string;
}

/**
 * 当保存规则命中外部文件偏离（`out-of-sync`）或确认覆盖时外部版本已再次变化，通过 IPC 返回的结构化冲突载荷。
 */
export interface RuleSaveConflictResult {
  conflict: true;
  code: typeof RULE_OUT_OF_SYNC_ERROR_CODE;
  ruleId: RuleFileId;
  targetPath: string;
  syncStatus: "out-of-sync";
  targetContent: string;
  /** 当前最新外部磁盘内容对应的版本指纹。 */
  targetFingerprint?: string;
  /** 首次保存尚无托管记录时附带只读描述符快照，便于渲染层在不写库的前提下打开冲突对比弹窗。 */
  descriptor?: RuleFileDescriptor;
}

export type RuleSaveResult = RuleFileContent | RuleSaveConflictResult;
export type RuleResolveConflictResult =
  | RuleFileContent
  | RuleSaveConflictResult;

/**
 * 精确判断 `rules:save` 返回值是否为外部改动冲突结构化载荷。
 *
 * @param value - `rules:save` 返回值
 * @returns 命中外部改动冲突时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isRuleSaveConflictResult(
  value: RuleSaveResult | null | undefined,
): value is RuleSaveConflictResult {
  return Boolean(
    value &&
      typeof value === "object" &&
      "conflict" in value &&
      value.conflict === true &&
      value.code === RULE_OUT_OF_SYNC_ERROR_CODE,
  );
}

export interface CreateRuleProjectInput {
  id?: string;
  kind?: RuleProjectKind;
  name: string;
  rootPath: string;
}

export type ScannedProjectRuleFormat =
  | "md"
  | "mdc"
  | "instructions-md"
  | "cursorrules"
  | "windsurfrules";

export type ScannedProjectRuleStatus =
  | "new"
  | "already-managed"
  | "global-conflict";

export interface ScannedProjectRuleCandidate {
  relativePath: string;
  targetPath: string;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  format: ScannedProjectRuleFormat;
  status: ScannedProjectRuleStatus;
  existingRuleId?: RuleFileId;
  conflictingGlobalRuleId?: RuleFileId;
}

export interface ScanProjectRulesResult {
  projectRootPath: string;
  candidates: ScannedProjectRuleCandidate[];
}

export interface ImportScannedProjectRulesInput {
  rootPath: string;
  projectName?: string;
  relativePaths: string[];
}

export interface ImportScannedProjectRulesSkippedItem {
  relativePath: string;
  reason: "already-managed" | "global-conflict";
  ruleId?: RuleFileId;
}

export interface ImportScannedProjectRulesResult {
  projectRootPath: string;
  imported: RuleFileDescriptor[];
  skipped: ImportScannedProjectRulesSkippedItem[];
}

export interface RuleMissingCleanupResult {
  removed: RuleFileId[];
  skipped: string[];
  failed: string[];
}

export interface RuleBackupRecord {
  id: RuleFileId;
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  name: string;
  description: string;
  path: string;
  managedPath?: string;
  targetPath?: string;
  projectRootPath?: string | null;
  syncStatus?: RuleSyncStatus;
  content: string;
  versions: RuleVersionSnapshot[];
}

export interface RuleRecord {
  id: RuleFileId;
  scope: "global" | "project";
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformDescription: string;
  canonicalFileName: string;
  description: string;
  managedPath: string;
  targetPath: string;
  projectRootPath?: string | null;
  syncStatus: RuleSyncStatus;
  currentVersion: number;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface RuleVersionRecord {
  id: string;
  ruleId: RuleFileId;
  version: number;
  filePath: string;
  source: RuleVersionSnapshot["source"];
  createdAt: string;
}

export interface RuleRewriteRequest {
  aiConfig?: {
    apiKey: string;
    apiUrl: string;
    model: string;
    provider: string;
    apiProtocol: AIProtocol;
  };
  instruction: string;
  currentContent: string;
  fileName: string;
  platformName: string;
}

export interface RuleRewriteResult {
  content: string;
  summary: string;
}

export function isRuleFileId(value: string): value is RuleFileId {
  return (
    value.startsWith("project:") ||
    value.startsWith("custom:") ||
    value in KNOWN_RULE_FILE_TEMPLATES
  );
}

export function isRulePlatformId(value: string): value is RulePlatformId {
  if (
    Object.values(PROJECT_RULE_FILE_TEMPLATES).some(
      (template) => template.platformId === value,
    )
  ) {
    return true;
  }

  if (value.startsWith("custom:")) {
    return true;
  }

  return Object.values(KNOWN_RULE_FILE_TEMPLATES).some(
    (template) => template.platformId === value,
  );
}
