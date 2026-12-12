import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  getPlatformMcpRelativePath,
  SKILL_PLATFORMS,
} from "@prompthub/shared/constants/platforms";

import {
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
} from "../platform-paths";
import {
  assertInsideBackupRoot,
  assertSafeSegment,
  isCanonicalAbsolutePath,
  isSafeSegment,
  lstatOrNull,
  normalizeTargetKey,
  sha256HexBuffer,
} from "./agent-config-backup-fs";
import {
  createManagedAgentConfigBackup,
  verifyManagedAgentConfigBackupIntegrity,
  type AgentConfigEncryption,
} from "./agent-config-backup-store";
import {
  classifyPromptHubArtifactFile,
  DEFAULT_LEGACY_SCAN_MAX_DEPTH,
  DEFAULT_LEGACY_SCAN_MAX_ENTRIES,
  DEFAULT_STALE_TEMP_AGE_MS,
  EXCLUDED_LEGACY_SCAN_DIR_NAMES,
  MAX_LEGACY_SCAN_DEPTH,
  MAX_LEGACY_SCAN_ENTRIES,
  MAX_MIGRATABLE_ARTIFACT_BYTES,
  type LegacyPromptHubArtifactAction,
  type LegacyPromptHubArtifactCategory,
  type LegacyPromptHubArtifactReason,
} from "./agent-legacy-artifact-classification";

const PROJECT_SCOPE_AGENT_ID = "project";
const ENTRY_ID_HEX_LENGTH = 24;
const SIBLING_PREFIX_CONNECTOR = ".prompthub-";

export const ERR_LEGACY_ARTIFACT_PATH_INVALID =
  "LEGACY_ARTIFACT_PATH_INVALID";
export const ERR_LEGACY_ARTIFACT_PROTECTED = "LEGACY_ARTIFACT_PROTECTED";
export const ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS =
  "LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS";
export const ERR_LEGACY_ARTIFACT_NOT_FOUND = "LEGACY_ARTIFACT_NOT_FOUND";
export const ERR_LEGACY_ARTIFACT_MISSING = "LEGACY_ARTIFACT_MISSING";
export const ERR_LEGACY_ARTIFACT_MODIFIED = "LEGACY_ARTIFACT_MODIFIED";
export const ERR_LEGACY_ARTIFACT_SIZE_INVALID =
  "LEGACY_ARTIFACT_SIZE_INVALID";
export const ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED =
  "LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED";
export const ERR_LEGACY_ARTIFACT_DELETE_FAILED =
  "LEGACY_ARTIFACT_DELETE_FAILED";
export const ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH =
  "LEGACY_ARTIFACT_CATEGORY_MISMATCH";

export type LegacyArtifactScopeKind = "builtin-agent" | "project";

export interface AgentLegacyScanRootInput {
  agentId: string;
  rootPath: string;
  externalMcpPaths?: string[];
}

export interface LegacyArtifactScanTarget {
  agentId: string;
  rootPath: string;
  scopeKind: LegacyArtifactScopeKind;
  siblingFilePrefix?: string;
}

export interface ScanLegacyPromptHubArtifactsOptions {
  agentRoots?: AgentLegacyScanRootInput[];
  projectDirs?: string[];
  homeDir?: string;
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  staleTempAgeMs?: number;
  maxDepth?: number;
  maxEntries?: number;
  now?: Date;
}

export interface LegacyPromptHubArtifactEntry {
  entryId: string;
  agentId: string;
  scopeKind: LegacyArtifactScopeKind;
  filePath: string;
  scanRoot: string;
  fileName: string;
  category: LegacyPromptHubArtifactCategory;
  recommendedAction: LegacyPromptHubArtifactAction;
  actionable: boolean;
  reason: LegacyPromptHubArtifactReason;
  sizeBytes: number;
  mtimeMs: number;
  modifiedAt: string;
  sha256: string | null;
  derivedSourcePath: string | null;
}

export interface LegacyPromptHubArtifactCategorySummary {
  count: number;
  totalBytes: number;
  actionableCount: number;
  actionableBytes: number;
}

export interface LegacyPromptHubArtifactPreviewResult {
  scannedAt: string;
  staleTempAgeMs: number;
  scannedRootCount: number;
  scannedEntryCount: number;
  truncated: boolean;
  skippedUnsafeCount: number;
  entries: LegacyPromptHubArtifactEntry[];
  summary: {
    totalCount: number;
    totalBytes: number;
    byCategory: Record<
      LegacyPromptHubArtifactCategory,
      LegacyPromptHubArtifactCategorySummary
    >;
  };
}

export interface ExecuteLegacyPromptHubArtifactPlanOptions {
  preview: LegacyPromptHubArtifactPreviewResult;
  backupRoot: string;
  selectedEntryIds?: string[];
  allowedScanRoots?: string[];
  allowedExternalMcpPaths?: string[];
  migrationBackupMode?: "plain" | "encrypted";
  encryption?: AgentConfigEncryption;
  staleTempAgeMs?: number;
  dryRun?: boolean;
  now?: Date;
}

export type LegacyArtifactExecutionStatus =
  | "migrated"
  | "deleted"
  | "planned"
  | "rejected"
  | "skipped"
  | "failed";

export interface LegacyArtifactExecutionItemResult {
  entryId: string;
  filePath: string | null;
  agentId: string | null;
  category: LegacyPromptHubArtifactCategory | null;
  status: LegacyArtifactExecutionStatus;
  freedBytes: number;
  centralBackupId: string | null;
  centralBackupPath: string | null;
  centralBackupDeduplicated: boolean;
  sha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ExecuteLegacyPromptHubArtifactPlanResult {
  dryRun: boolean;
  executedAt: string;
  migratedCount: number;
  deletedCount: number;
  plannedCount: number;
  rejectedCount: number;
  skippedCount: number;
  failedCount: number;
  freedBytes: number;
  results: LegacyArtifactExecutionItemResult[];
}

function requireBoundedNonNegativeInteger(
  value: number,
  name: string,
  maxValue: number,
): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maxValue) {
    throw new Error(`${name} must be a safe integer between 0 and ${maxValue}`);
  }
  return value;
}

function requireBoundedPositiveInteger(
  value: number,
  name: string,
  maxValue: number,
): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxValue) {
    throw new Error(`${name} must be a safe integer between 1 and ${maxValue}`);
  }
  return value;
}

function requireNonNegativeSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function isFilesystemRootPath(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  return path.dirname(resolved) === resolved;
}

function assertValidScanDirectoryPath(candidate: string): string {
  if (!isCanonicalAbsolutePath(candidate) || isFilesystemRootPath(candidate)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }
  return candidate;
}

function buildEntryId(agentId: string, canonicalFilePath: string): string {
  const normalizedKey = `${agentId}\0${normalizeTargetKey(canonicalFilePath)}`;
  return createHash("sha256")
    .update(normalizedKey, "utf8")
    .digest("hex")
    .slice(0, ENTRY_ID_HEX_LENGTH);
}

function emptyCategorySummary(): LegacyPromptHubArtifactCategorySummary {
  return {
    count: 0,
    totalBytes: 0,
    actionableCount: 0,
    actionableBytes: 0,
  };
}

function buildSummary(entries: LegacyPromptHubArtifactEntry[]): {
  totalCount: number;
  totalBytes: number;
  byCategory: Record<
    LegacyPromptHubArtifactCategory,
    LegacyPromptHubArtifactCategorySummary
  >;
} {
  const byCategory: Record<
    LegacyPromptHubArtifactCategory,
    LegacyPromptHubArtifactCategorySummary
  > = {
    "protected-marker": emptyCategorySummary(),
    "migrate-to-central": emptyCategorySummary(),
    "cleanup-stale-temp": emptyCategorySummary(),
    "active-in-progress": emptyCategorySummary(),
  };

  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.sizeBytes;
    const bucket = byCategory[entry.category];
    bucket.count += 1;
    bucket.totalBytes += entry.sizeBytes;
    if (entry.actionable) {
      bucket.actionableCount += 1;
      bucket.actionableBytes += entry.sizeBytes;
    }
  }

  return {
    totalCount: entries.length,
    totalBytes,
    byCategory,
  };
}

function formatIsoFromMs(timeMs: number): string {
  if (!Number.isFinite(timeMs)) {
    return new Date(0).toISOString();
  }
  const date = new Date(timeMs);
  if (Number.isNaN(date.getTime())) {
    return new Date(0).toISOString();
  }
  return date.toISOString();
}

function addExternalMcpSiblingTargets(
  targets: LegacyArtifactScanTarget[],
  agentId: string,
  rootPath: string,
  externalMcpPaths: string[] | undefined,
): void {
  if (!externalMcpPaths || externalMcpPaths.length === 0) {
    return;
  }
  for (const mcpPath of externalMcpPaths) {
    if (!isCanonicalAbsolutePath(mcpPath)) {
      throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    }
    const mcpDir = path.dirname(mcpPath);
    if (isFilesystemRootPath(mcpDir)) {
      continue;
    }
    // 已经包含在平台根目录内部的路径无需另建同级扫描目标
    if (
      mcpDir === rootPath ||
      mcpDir.startsWith(`${rootPath}${path.sep}`)
    ) {
      continue;
    }
    const mcpBaseName = path.basename(mcpPath);
    if (!mcpBaseName || mcpBaseName === "." || mcpBaseName === "..") {
      continue;
    }
    // 对位于平台目录之外的 MCP 配置文件（如 ~/.claude.json），仅做非递归同级前缀扫描，绝不递归扫描主目录
    targets.push({
      agentId,
      rootPath: mcpDir,
      scopeKind: "builtin-agent",
      siblingFilePrefix: `${mcpBaseName}${SIBLING_PREFIX_CONNECTOR}`,
    });
  }
}

/**
 * 解析内置 Agent 平台的默认受控白名单扫描目标集合：
 * - 为每个内置平台加入其专属根目录；
 * - 若平台 MCP 配置文件落在根目录之外（例如 `~/.claude.json`），仅添加非递归同级前缀目标，绝不递归扫描用户主目录。
 *
 * @param options - 可选主目录、环境变量与目标操作系统
 * @returns 白名单扫描目标列表
 * @throws {never} 非法外部路径自动跳过
 */
export function resolveDefaultBuiltinAgentScanTargets(options?: {
  homeDir?: string;
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
}): LegacyArtifactScanTarget[] {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const environment = options?.environment ?? process.env;
  const targetPlatform = options?.targetPlatform ?? process.platform;
  const targets: LegacyArtifactScanTarget[] = [];

  for (const platform of SKILL_PLATFORMS) {
    const rawRoot = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
    );
    const resolvedRoot = path.resolve(rawRoot);
    if (
      !isCanonicalAbsolutePath(resolvedRoot) ||
      isFilesystemRootPath(resolvedRoot) ||
      normalizeTargetKey(resolvedRoot) === normalizeTargetKey(homeDir)
    ) {
      continue;
    }
    targets.push({
      agentId: platform.id,
      rootPath: resolvedRoot,
      scopeKind: "builtin-agent",
    });

    const mcpRelative = getPlatformMcpRelativePath(platform, false);
    if (mcpRelative) {
      const resolvedMcp = path.resolve(resolvedRoot, mcpRelative);
      if (isCanonicalAbsolutePath(resolvedMcp)) {
        addExternalMcpSiblingTargets(targets, platform.id, resolvedRoot, [
          resolvedMcp,
        ]);
      }
    }
  }

  return targets;
}

function buildScanTargets(
  options: ScanLegacyPromptHubArtifactsOptions,
): LegacyArtifactScanTarget[] {
  const targets: LegacyArtifactScanTarget[] = [];

  if (options.agentRoots !== undefined) {
    for (const rootInput of options.agentRoots) {
      const agentId = assertSafeSegment(rootInput.agentId);
      const validRoot = assertValidScanDirectoryPath(rootInput.rootPath);
      targets.push({
        agentId,
        rootPath: validRoot,
        scopeKind: "builtin-agent",
      });
      addExternalMcpSiblingTargets(
        targets,
        agentId,
        validRoot,
        rootInput.externalMcpPaths,
      );
    }
  } else {
    targets.push(
      ...resolveDefaultBuiltinAgentScanTargets({
        homeDir: options.homeDir,
        environment: options.environment,
        targetPlatform: options.targetPlatform,
      }),
    );
  }

  if (options.projectDirs !== undefined) {
    for (const projectDir of options.projectDirs) {
      const validDir = assertValidScanDirectoryPath(projectDir);
      if (hasUnsafeEnvironmentRootSymlink(validDir)) {
        throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
      }
      targets.push({
        agentId: PROJECT_SCOPE_AGENT_ID,
        rootPath: validDir,
        scopeKind: "project",
      });
    }
  }

  return targets;
}

function comparePreviewEntries(
  left: LegacyPromptHubArtifactEntry,
  right: LegacyPromptHubArtifactEntry,
): number {
  const agentDiff = left.agentId.localeCompare(right.agentId);
  if (agentDiff !== 0) {
    return agentDiff;
  }
  return left.filePath.localeCompare(right.filePath);
}

/**
 * 严格只读扫描受控白名单目录中的历史 `*.prompthub-*` 残留文件并产出四态分类预览：
 * - 仅扫描已知内置 Agent 平台目录及调用方显式提供的受控项目目录，绝不执行全盘无界递归；
 * - 固定跳过 `node_modules`、`.git` 及所有符号链接文件/目录，受 `maxDepth` 与 `maxEntries` 双重边界保护；
 * - 预览过程零写盘、零删文件。
 *
 * @param options - 扫描范围、深度/数量上限、静止时间阈值与参考时钟
 * @returns 结构化只读预览清单与分类统计汇总
 * @throws {Error} 参数越界或调用方显式传入非规范/根路径/含软链的项目目录时抛出异常
 */
export async function previewLegacyPromptHubArtifacts(
  options: ScanLegacyPromptHubArtifactsOptions = {},
): Promise<LegacyPromptHubArtifactPreviewResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || Number.isNaN(nowMs)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }

  const staleTempAgeMs = requireNonNegativeSafeInteger(
    options.staleTempAgeMs ?? DEFAULT_STALE_TEMP_AGE_MS,
    "staleTempAgeMs",
  );
  const maxDepth = requireBoundedNonNegativeInteger(
    options.maxDepth ?? DEFAULT_LEGACY_SCAN_MAX_DEPTH,
    "maxDepth",
    MAX_LEGACY_SCAN_DEPTH,
  );
  const maxEntries = requireBoundedPositiveInteger(
    options.maxEntries ?? DEFAULT_LEGACY_SCAN_MAX_ENTRIES,
    "maxEntries",
    MAX_LEGACY_SCAN_ENTRIES,
  );

  const targets = buildScanTargets(options);
  const entries: LegacyPromptHubArtifactEntry[] = [];
  const seenFileKeys = new Set<string>();
  let scannedRootCount = 0;
  let scannedEntryCount = 0;
  let truncated = false;
  let skippedUnsafeCount = 0;

  const inspectFile = async (
    target: LegacyArtifactScanTarget,
    filePath: string,
    fileName: string,
  ): Promise<void> => {
    const fileKey = normalizeTargetKey(filePath);
    if (seenFileKeys.has(fileKey)) {
      return;
    }

    const stat = await lstatOrNull(filePath);
    if (!stat) {
      return;
    }
    if (stat.isSymbolicLink()) {
      skippedUnsafeCount += 1;
      return;
    }
    if (!stat.isFile()) {
      return;
    }

    const classified = classifyPromptHubArtifactFile({
      fileName,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      nowMs,
      staleTempAgeMs,
    });
    if (!classified) {
      return;
    }

    let derivedSourcePath: string | null = null;
    let fileSha256: string | null = null;
    if (
      classified.category === "migrate-to-central" &&
      classified.derivedSourceFileName !== null
    ) {
      const candidateSource = path.join(
        path.dirname(filePath),
        classified.derivedSourceFileName,
      );
      if (!isCanonicalAbsolutePath(candidateSource)) {
        skippedUnsafeCount += 1;
        return;
      }
      derivedSourcePath = candidateSource;
      if (classified.actionable && stat.size <= MAX_MIGRATABLE_ARTIFACT_BYTES) {
        try {
          const rawBuffer = await fs.readFile(filePath);
          if (rawBuffer.length !== stat.size) {
            skippedUnsafeCount += 1;
            return;
          }
          fileSha256 = sha256HexBuffer(rawBuffer);
        } catch {
          skippedUnsafeCount += 1;
          return;
        }
      }
    }

    seenFileKeys.add(fileKey);
    entries.push({
      entryId: buildEntryId(target.agentId, filePath),
      agentId: target.agentId,
      scopeKind: target.scopeKind,
      filePath,
      scanRoot: target.rootPath,
      fileName,
      category: classified.category,
      recommendedAction: classified.recommendedAction,
      actionable: classified.actionable,
      reason: classified.reason,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      modifiedAt: formatIsoFromMs(stat.mtimeMs),
      sha256: fileSha256,
      derivedSourcePath,
    });
  };

  const scanDirectory = async (
    target: LegacyArtifactScanTarget,
    currentDir: string,
    depth: number,
  ): Promise<void> => {
    if (truncated || depth > maxDepth) {
      return;
    }
    let children: string[];
    try {
      children = await fs.readdir(currentDir);
    } catch {
      skippedUnsafeCount += 1;
      return;
    }

    for (const child of children) {
      if (scannedEntryCount >= maxEntries) {
        truncated = true;
        return;
      }
      scannedEntryCount += 1;

      if (child === "." || child === "..") {
        continue;
      }
      if (
        target.siblingFilePrefix !== undefined &&
        !child.startsWith(target.siblingFilePrefix)
      ) {
        continue;
      }

      const childPath = path.join(currentDir, child);
      let stat;
      try {
        stat = await lstatOrNull(childPath);
      } catch {
        skippedUnsafeCount += 1;
        continue;
      }
      if (!stat) {
        continue;
      }
      if (stat.isSymbolicLink()) {
        if (
          child.includes("prompthub-") ||
          target.siblingFilePrefix !== undefined
        ) {
          skippedUnsafeCount += 1;
        }
        continue;
      }
      if (stat.isDirectory()) {
        if (target.siblingFilePrefix !== undefined) {
          continue;
        }
        if (EXCLUDED_LEGACY_SCAN_DIR_NAMES.has(child.toLowerCase())) {
          continue;
        }
        await scanDirectory(target, childPath, depth + 1);
        continue;
      }
      if (stat.isFile()) {
        await inspectFile(target, childPath, child);
      }
    }
  };

  for (const target of targets) {
    if (truncated) {
      break;
    }
    if (hasUnsafeEnvironmentRootSymlink(target.rootPath)) {
      skippedUnsafeCount += 1;
      continue;
    }
    const rootStat = await lstatOrNull(target.rootPath);
    if (!rootStat) {
      continue;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      skippedUnsafeCount += 1;
      continue;
    }
    scannedRootCount += 1;
    await scanDirectory(target, target.rootPath, 0);
  }

  entries.sort(comparePreviewEntries);
  return {
    scannedAt: now.toISOString(),
    staleTempAgeMs,
    scannedRootCount,
    scannedEntryCount,
    truncated,
    skippedUnsafeCount,
    entries,
    summary: buildSummary(entries),
  };
}

function buildAllowedScanRootKeys(
  allowedScanRoots: string[] | undefined,
): Set<string> | null {
  if (allowedScanRoots === undefined) {
    return null;
  }
  const keys = new Set<string>();
  for (const root of allowedScanRoots) {
    const valid = assertValidScanDirectoryPath(root);
    keys.add(normalizeTargetKey(valid));
  }
  return keys;
}

interface AuthorizedExternalMcpScope {
  dirKey: string;
  filePrefix: string;
}

function buildAllowedExternalMcpScopes(
  allowedExternalMcpPaths: string[] | undefined,
): AuthorizedExternalMcpScope[] {
  if (!allowedExternalMcpPaths || allowedExternalMcpPaths.length === 0) {
    return [];
  }
  const scopes: AuthorizedExternalMcpScope[] = [];
  for (const mcpPath of allowedExternalMcpPaths) {
    if (!isCanonicalAbsolutePath(mcpPath)) {
      throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    }
    const mcpDir = path.dirname(mcpPath);
    if (isFilesystemRootPath(mcpDir)) {
      throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    }
    const baseName = path.basename(mcpPath);
    scopes.push({
      dirKey: normalizeTargetKey(mcpDir),
      filePrefix: `${baseName}${SIBLING_PREFIX_CONNECTOR}`,
    });
  }
  return scopes;
}

function isPathAuthorizedByScanRoots(
  entry: LegacyPromptHubArtifactEntry,
  allowedRootKeys: Set<string> | null,
  allowedExternalMcpScopes: AuthorizedExternalMcpScope[],
): boolean {
  if (
    !isSafeSegment(entry.agentId) ||
    !isCanonicalAbsolutePath(entry.scanRoot) ||
    isFilesystemRootPath(entry.scanRoot) ||
    !isCanonicalAbsolutePath(entry.filePath)
  ) {
    return false;
  }
  try {
    assertInsideBackupRoot(entry.scanRoot, entry.filePath);
  } catch {
    return false;
  }
  if (entry.filePath === entry.scanRoot) {
    return false;
  }

  if (allowedRootKeys !== null) {
    const scanRootKey = normalizeTargetKey(entry.scanRoot);
    let authorized = allowedRootKeys.has(scanRootKey);
    if (!authorized && allowedExternalMcpScopes.length > 0) {
      const parentDirKey = normalizeTargetKey(path.dirname(entry.filePath));
      const baseName = path.basename(entry.filePath);
      if (parentDirKey === scanRootKey) {
        for (const scope of allowedExternalMcpScopes) {
          if (
            scope.dirKey === parentDirKey &&
            baseName.startsWith(scope.filePrefix)
          ) {
            authorized = true;
            break;
          }
        }
      }
    }
    if (!authorized) {
      return false;
    }
  }

  if (hasUnsafeEnvironmentRootSymlink(entry.filePath)) {
    return false;
  }
  return true;
}

function makeItemResult(
  partial: Partial<LegacyArtifactExecutionItemResult> & {
    entryId: string;
    status: LegacyArtifactExecutionStatus;
  },
): LegacyArtifactExecutionItemResult {
  return {
    entryId: partial.entryId,
    filePath: partial.filePath ?? null,
    agentId: partial.agentId ?? null,
    category: partial.category ?? null,
    status: partial.status,
    freedBytes: partial.freedBytes ?? 0,
    centralBackupId: partial.centralBackupId ?? null,
    centralBackupPath: partial.centralBackupPath ?? null,
    centralBackupDeduplicated: partial.centralBackupDeduplicated ?? false,
    sha256: partial.sha256 ?? null,
    errorCode: partial.errorCode ?? null,
    errorMessage: partial.errorMessage ?? null,
  };
}

function selectEntriesToExecute(
  preview: LegacyPromptHubArtifactPreviewResult,
  selectedEntryIds: string[] | undefined,
): Array<{
  entryId: string;
  entry: LegacyPromptHubArtifactEntry | null;
}> {
  if (selectedEntryIds === undefined) {
    return preview.entries
      .filter((entry) => entry.actionable)
      .map((entry) => ({
        entryId: entry.entryId,
        entry,
      }));
  }

  const byId = new Map<string, LegacyPromptHubArtifactEntry>();
  for (const entry of preview.entries) {
    byId.set(entry.entryId, entry);
  }

  const seen = new Set<string>();
  const selected: Array<{
    entryId: string;
    entry: LegacyPromptHubArtifactEntry | null;
  }> = [];
  for (const entryId of selectedEntryIds) {
    if (seen.has(entryId)) {
      continue;
    }
    seen.add(entryId);
    selected.push({
      entryId,
      entry: byId.get(entryId) ?? null,
    });
  }
  return selected;
}

function sanitizeExecutionError(error: unknown): {
  code: string;
  message: string;
} {
  if (error instanceof Error) {
    const knownCode = error.message;
    if (/^[A-Z0-9_]{4,80}$/u.test(knownCode)) {
      return {
        code: knownCode,
        message: knownCode,
      };
    }
    return {
      code: ERR_LEGACY_ARTIFACT_DELETE_FAILED,
      message: error.message,
    };
  }
  return {
    code: ERR_LEGACY_ARTIFACT_DELETE_FAILED,
    message: String(error),
  };
}

/**
 * 显式执行预览确认后的历史残留迁移与清理计划（支持 `dryRun` 与按条目 ID 精确勾选）：
 * - 执行前始终按实时文件 `lstat`、静止时间阈值与文件名重新分类，强制硬拒绝 `protected-marker` 与 `active-in-progress`（即便调用方强传 ID 或篡改预览对象）；
 * - `migrate-to-central` 先按原始 `Buffer` 写入集中备份仓库并复验磁盘完整性与 `sha256`，确认落盘后再 `fs.unlink` 删除源文件；若源文件预览后被外部修改或迁入失败，原样保留源文件；
 * - `cleanup-stale-temp` 复验非软链、白名单范围、静止时间阈值与未修改后再删除；单项失败隔离记录，不阻断其余合法项。
 *
 * @param options - 预览快照、集中备份根目录、勾选条目、可选白名单根目录、`dryRun` 与加密器
 * @returns 逐条执行回执与分类计数汇总
 * @throws {Error} 顶层配置参数非法（如 `allowedScanRoots` 含非法路径或时钟非法）时抛出异常
 */
export async function executeLegacyPromptHubArtifactPlan(
  options: ExecuteLegacyPromptHubArtifactPlanOptions,
): Promise<ExecuteLegacyPromptHubArtifactPlanResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || Number.isNaN(nowMs)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }
  const staleTempAgeMs = requireNonNegativeSafeInteger(
    options.staleTempAgeMs ?? options.preview.staleTempAgeMs,
    "staleTempAgeMs",
  );
  const dryRun = options.dryRun === true;
  const migrationMode = options.migrationBackupMode ?? "plain";
  const allowedRootKeys = buildAllowedScanRootKeys(options.allowedScanRoots);
  const allowedExternalMcpScopes = buildAllowedExternalMcpScopes(
    options.allowedExternalMcpPaths,
  );
  const resolvedBackupRoot = path.resolve(options.backupRoot);
  if (hasUnsafeEnvironmentRootSymlink(resolvedBackupRoot)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }

  const selectedItems = selectEntriesToExecute(
    options.preview,
    options.selectedEntryIds,
  );

  const results: LegacyArtifactExecutionItemResult[] = [];
  let migratedCount = 0;
  let deletedCount = 0;
  let plannedCount = 0;
  let rejectedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;

  for (const item of selectedItems) {
    const entry = item.entry;
    if (!entry) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: item.entryId,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_NOT_FOUND,
          errorMessage: ERR_LEGACY_ARTIFACT_NOT_FOUND,
        }),
      );
      continue;
    }

    if (
      !isPathAuthorizedByScanRoots(
        entry,
        allowedRootKeys,
        allowedExternalMcpScopes,
      )
    ) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
        }),
      );
      continue;
    }

    const liveStat = await lstatOrNull(entry.filePath);
    if (!liveStat) {
      skippedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "skipped",
          errorCode: ERR_LEGACY_ARTIFACT_MISSING,
          errorMessage: ERR_LEGACY_ARTIFACT_MISSING,
        }),
      );
      continue;
    }

    if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
        }),
      );
      continue;
    }

    // 永远按磁盘实时文件名与修改时间重新分类，不信任外部传入的预览分类字段
    const liveFileName = path.basename(entry.filePath);
    const liveClassification = classifyPromptHubArtifactFile({
      fileName: liveFileName,
      sizeBytes: liveStat.size,
      mtimeMs: liveStat.mtimeMs,
      nowMs,
      staleTempAgeMs,
    });
    if (!liveClassification) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
          errorMessage: ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
        }),
      );
      continue;
    }

    if (liveClassification.category === "protected-marker") {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "protected-marker",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PROTECTED,
          errorMessage: ERR_LEGACY_ARTIFACT_PROTECTED,
        }),
      );
      continue;
    }

    if (liveClassification.category === "active-in-progress") {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "active-in-progress",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
          errorMessage: ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
        }),
      );
      continue;
    }

    if (
      liveStat.size !== entry.sizeBytes ||
      liveStat.mtimeMs !== entry.mtimeMs
    ) {
      failedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: liveClassification.category,
          status: "failed",
          errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
          errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
        }),
      );
      continue;
    }

    if (liveClassification.category === "migrate-to-central") {
      if (
        !liveClassification.actionable ||
        liveStat.size > MAX_MIGRATABLE_ARTIFACT_BYTES ||
        liveClassification.derivedSourceFileName === null
      ) {
        rejectedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "rejected",
            errorCode: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
            errorMessage: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
          }),
        );
        continue;
      }

      const derivedSourcePath = path.join(
        path.dirname(entry.filePath),
        liveClassification.derivedSourceFileName,
      );
      if (
        !isCanonicalAbsolutePath(derivedSourcePath) ||
        hasUnsafeEnvironmentRootSymlink(path.dirname(derivedSourcePath))
      ) {
        rejectedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "rejected",
            errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
            errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          }),
        );
        continue;
      }

      let rawBuffer: Buffer;
      try {
        rawBuffer = await fs.readFile(entry.filePath);
      } catch (error) {
        const sanitized = sanitizeExecutionError(error);
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: sanitized.code,
            errorMessage: sanitized.message,
          }),
        );
        continue;
      }

      const liveSha256 = sha256HexBuffer(rawBuffer);
      if (
        rawBuffer.length !== entry.sizeBytes ||
        (entry.sha256 !== null && liveSha256 !== entry.sha256)
      ) {
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
            errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
          }),
        );
        continue;
      }

      if (dryRun) {
        if (
          migrationMode === "encrypted" &&
          (!options.encryption || !options.encryption.isEncryptionAvailable())
        ) {
          failedCount += 1;
          results.push(
            makeItemResult({
              entryId: entry.entryId,
              filePath: entry.filePath,
              agentId: entry.agentId,
              category: "migrate-to-central",
              status: "failed",
              errorCode: "AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE",
              errorMessage: "AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE",
            }),
          );
          continue;
        }
        plannedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "planned",
            freedBytes: liveStat.size,
            sha256: liveSha256,
          }),
        );
        continue;
      }

      try {
        const safeAgentId = assertSafeSegment(entry.agentId);
        const written = await createManagedAgentConfigBackup({
          backupRoot: options.backupRoot,
          agentId: safeAgentId,
          sourcePath: derivedSourcePath,
          content: rawBuffer,
          mode: migrationMode,
          encryption: options.encryption,
          now,
        });
        if (!written) {
          throw new Error(ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED);
        }

        // 必须实读复验集中备份已完整落盘且摘要/字节数一致，再允许删除原遗留文件
        const verifiedStatus = await verifyManagedAgentConfigBackupIntegrity({
          backupRoot: options.backupRoot,
          entry: written,
          encryption: options.encryption,
        });
        if (
          verifiedStatus !== "valid" ||
          written.sha256 !== liveSha256 ||
          written.contentBytes !== rawBuffer.length
        ) {
          throw new Error(ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED);
        }

        // 删除源文件前最后一次复验非软链且未在迁入窗口中被外部改写
        const preDeleteStat = await lstatOrNull(entry.filePath);
        if (
          !preDeleteStat ||
          preDeleteStat.isSymbolicLink() ||
          !preDeleteStat.isFile() ||
          preDeleteStat.size !== entry.sizeBytes ||
          preDeleteStat.mtimeMs !== entry.mtimeMs
        ) {
          throw new Error(ERR_LEGACY_ARTIFACT_MODIFIED);
        }

        await fs.unlink(entry.filePath);
        migratedCount += 1;
        freedBytes += liveStat.size;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: safeAgentId,
            category: "migrate-to-central",
            status: "migrated",
            freedBytes: liveStat.size,
            centralBackupId: written.backupId,
            centralBackupPath: written.backupPath,
            centralBackupDeduplicated: written.deduplicated,
            sha256: liveSha256,
          }),
        );
      } catch (error) {
        const sanitized = sanitizeExecutionError(error);
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: sanitized.code,
            errorMessage: sanitized.message,
          }),
        );
      }
      continue;
    }

    // cleanup-stale-temp：仅在复验静止时间、非软链与白名单无误后执行删除
    if (dryRun) {
      plannedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "planned",
          freedBytes: liveStat.size,
        }),
      );
      continue;
    }

    try {
      await fs.unlink(entry.filePath);
      deletedCount += 1;
      freedBytes += liveStat.size;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "deleted",
          freedBytes: liveStat.size,
        }),
      );
    } catch (error) {
      const sanitized = sanitizeExecutionError(error);
      failedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "failed",
          errorCode: sanitized.code,
          errorMessage: sanitized.message,
        }),
      );
    }
  }

  return {
    dryRun,
    executedAt: now.toISOString(),
    migratedCount,
    deletedCount,
    plannedCount,
    rejectedCount,
    skippedCount,
    failedCount,
    freedBytes,
    results,
  };
}
