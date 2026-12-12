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
  assertSafeSegment,
  isCanonicalAbsolutePath,
  lstatOrNull,
  normalizeTargetKey,
  sha256HexBuffer,
} from "./agent-config-backup-fs";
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

export const SIBLING_PREFIX_CONNECTOR = ".prompthub-";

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
  fileDev: number;
  fileIno: number;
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

/**
 * 校验非负安全整数参数。
 *
 * @param value - 参数值
 * @param name - 参数名
 * @returns 通过校验的整数
 * @throws {Error} 非安全非负整数时抛出异常
 */
export function requireNonNegativeSafeInteger(
  value: number,
  name: string,
): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * 判断路径是否为文件系统根目录（如 `/` 或 `C:\`）。
 *
 * @param candidate - 候选路径
 * @returns 为文件系统根目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isFilesystemRootPath(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  return path.dirname(resolved) === resolved;
}

/**
 * 判断候选目录是否等于用户 `HOME` 或其任意祖先目录，防止误触发全盘/主目录递归。
 *
 * @param candidatePath - 候选目录路径
 * @param homeDir - 用户主目录
 * @returns 命中 `HOME` 或其祖先时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isHomeOrAncestorPath(
  candidatePath: string,
  homeDir: string,
): boolean {
  const candidateKey = normalizeTargetKey(candidatePath);
  const homeKey = normalizeTargetKey(homeDir);
  if (candidateKey === homeKey) {
    return true;
  }
  let prefix = candidateKey;
  if (!prefix.endsWith(path.sep)) {
    prefix = `${prefix}${path.sep}`;
  }
  return homeKey.startsWith(prefix);
}

/**
 * 校验扫描或白名单目录路径必须为非根规范绝对路径。
 *
 * @param candidate - 候选目录路径
 * @returns 校验通过的目录路径
 * @throws {Error} 非规范路径或根目录时抛出 `LEGACY_ARTIFACT_PATH_INVALID`
 */
export function assertValidScanDirectoryPath(candidate: string): string {
  if (!isCanonicalAbsolutePath(candidate) || isFilesystemRootPath(candidate)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }
  return candidate;
}

/**
 * 检查目标文件相对其授权扫描根的路径中是否包含排除目录段（如 `.git`、`node_modules`）。
 *
 * @param scanRoot - 扫描根目录
 * @param filePath - 目标文件路径
 * @returns 含排除目录段或越界时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function hasExcludedDirectorySegment(
  scanRoot: string,
  filePath: string,
): boolean {
  const relative = path.relative(scanRoot, filePath);
  if (!relative || relative.startsWith("..")) {
    return true;
  }
  const segments = relative.split(path.sep);
  for (const segment of segments) {
    if (EXCLUDED_LEGACY_SCAN_DIR_NAMES.has(segment.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * 按 `(agentId, canonicalFilePath)` 生成确定性条目 ID，供预览与执行期强绑定核对。
 *
 * @param agentId - 归属 Agent ID
 * @param canonicalFilePath - 规范绝对文件路径
 * @returns 24 位十六进制条目 ID
 * @throws {never} 本函数不主动抛出异常
 */
export function buildLegacyArtifactEntryId(
  agentId: string,
  canonicalFilePath: string,
): string {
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
    if (mcpDir === rootPath || mcpDir.startsWith(`${rootPath}${path.sep}`)) {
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
      isHomeOrAncestorPath(resolvedRoot, homeDir)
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
  const effectiveHomeDir = path.resolve(options.homeDir ?? os.homedir());

  if (options.agentRoots !== undefined) {
    for (const rootInput of options.agentRoots) {
      const agentId = assertSafeSegment(rootInput.agentId);
      const validRoot = assertValidScanDirectoryPath(rootInput.rootPath);
      if (isHomeOrAncestorPath(validRoot, effectiveHomeDir)) {
        throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
      }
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
        homeDir: effectiveHomeDir,
        environment: options.environment,
        targetPlatform: options.targetPlatform,
      }),
    );
  }

  if (options.projectDirs !== undefined) {
    for (const projectDir of options.projectDirs) {
      const validDir = assertValidScanDirectoryPath(projectDir);
      // 严禁将用户 HOME 或其祖先目录当作项目目录递归扫描
      if (isHomeOrAncestorPath(validDir, effectiveHomeDir)) {
        throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
      }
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
 * - 仅扫描已知内置 Agent 平台目录及调用方显式提供的受控项目目录，绝不执行全盘或 `HOME` 递归；
 * - 固定跳过 `node_modules`、`.git` 及所有符号链接文件/目录，受 `maxDepth` 与 `maxEntries` 双重边界保护（任一触顶均置 `truncated: true`）；
 * - 预览过程零写盘、零删文件。
 *
 * @param options - 扫描范围、深度/数量上限、静止时间阈值与参考时钟
 * @returns 结构化只读预览清单与分类统计汇总
 * @throws {Error} 参数越界或调用方显式传入非规范/根路径/`HOME`/含软链目录时抛出异常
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
  let entryLimitReached = false;
  let depthLimitReached = false;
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
    } else if (
      classified.category === "cleanup-stale-temp" &&
      classified.actionable &&
      stat.size <= MAX_MIGRATABLE_ARTIFACT_BYTES
    ) {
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

    let finalActionable = classified.actionable;
    let finalRecommendedAction = classified.recommendedAction;
    // 兜底不变量：任何缺少 sha256 的可迁移或可清理条目均强制降为不可勾选，防止无摘要进入执行层
    if (
      (classified.category === "migrate-to-central" ||
        classified.category === "cleanup-stale-temp") &&
      fileSha256 === null
    ) {
      finalActionable = false;
      finalRecommendedAction = "skip";
    }

    seenFileKeys.add(fileKey);
    entries.push({
      entryId: buildLegacyArtifactEntryId(target.agentId, filePath),
      agentId: target.agentId,
      scopeKind: target.scopeKind,
      filePath,
      scanRoot: target.rootPath,
      fileName,
      category: classified.category,
      recommendedAction: finalRecommendedAction,
      actionable: finalActionable,
      reason: classified.reason,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      modifiedAt: formatIsoFromMs(stat.mtimeMs),
      fileDev: stat.dev,
      fileIno: stat.ino,
      sha256: fileSha256,
      derivedSourcePath,
    });
  };

  const scanDirectory = async (
    target: LegacyArtifactScanTarget,
    currentDir: string,
    depth: number,
  ): Promise<void> => {
    if (entryLimitReached || depth > maxDepth) {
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
        entryLimitReached = true;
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
        // 达到深度上限时跳过更深层子目录并标记 truncated，但继续扫描同级其余项与其他白名单根
        if (depth >= maxDepth) {
          depthLimitReached = true;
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
    if (entryLimitReached) {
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
    truncated: entryLimitReached || depthLimitReached,
    skippedUnsafeCount,
    entries,
    summary: buildSummary(entries),
  };
}
