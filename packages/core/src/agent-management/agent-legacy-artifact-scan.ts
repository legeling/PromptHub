import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getAgentDefinitionById } from "@prompthub/shared/constants/agent-definitions";
import { getAgentExtensionCapability } from "@prompthub/shared/constants/agent-extension-capabilities";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
  SKILL_PLATFORMS,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";

import {
  CODEBUDDY_MCP_FALLBACK_FILE_NAME,
  CODEBUDDY_MCP_SIDECAR_FILE_NAME,
  CODEBUDDY_PLATFORM_ID,
  resolveCodebuddyMcpCandidatePaths,
} from "../mcp-trae-jsonc";
import {
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
  isPlatformRootConfigured,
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
const PI_DESKTOP_PLATFORM_ID = "pi-desktop";
const PI_DESKTOP_MCP_DIR_RELATIVE = "servers";
const CURRENT_DIR_SEGMENT = ".";
const PARENT_DIR_SEGMENT = "..";
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[\\/]/u;
const ENTRY_ID_HEX_LENGTH = 24;

/**
 * 少数内置平台在共享根目录归属判定中需要纳入主声明集合的专属相对路径
 * （例如 CodeBuddy 侧边 `.codebuddy.json` 与 Pi 凭据投影 `auth.json`）。
 */
const EXTRA_BUILTIN_PLATFORM_PRIMARY_RELATIVE_PATHS: Readonly<
  Record<string, readonly string[]>
> = {
  [CODEBUDDY_PLATFORM_ID]: [CODEBUDDY_MCP_SIDECAR_FILE_NAME],
  pi: ["auth.json"],
};

/**
 * 仅作兼容回退（非主声明）的相对路径集合：
 * 当多平台共用同一根目录（如 CodeBuddy 与 WorkBuddy 共用 `$WORKBUDDY_CONFIG_DIR`）时，
 * 主声明平台（如 WorkBuddy 声明 `mcpRelativePath: "mcp.json"`）优先于回退声明平台取得归属。
 */
const EXTRA_BUILTIN_PLATFORM_SECONDARY_RELATIVE_PATHS: Readonly<
  Record<string, readonly string[]>
> = {
  [CODEBUDDY_PLATFORM_ID]: [CODEBUDDY_MCP_FALLBACK_FILE_NAME],
};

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

    const externalMcpCandidates: string[] = [];
    const seenExternalMcpKeys = new Set<string>();
    const addExternalCandidate = (candidatePath: string): void => {
      if (!isCanonicalAbsolutePath(candidatePath)) {
        return;
      }
      const key = normalizeTargetKey(candidatePath);
      if (seenExternalMcpKeys.has(key)) {
        return;
      }
      seenExternalMcpKeys.add(key);
      externalMcpCandidates.push(candidatePath);
    };

    const mcpRelative = getPlatformMcpRelativePath(platform, false);
    if (mcpRelative) {
      addExternalCandidate(path.resolve(resolvedRoot, mcpRelative));
    }

    if (platform.id === CODEBUDDY_PLATFORM_ID) {
      const rootConfigured = isPlatformRootConfigured(platform, resolvedRoot, {
        environment,
        homeDir,
        targetPlatform,
      });
      const codebuddyMcpCandidates = resolveCodebuddyMcpCandidatePaths(
        resolvedRoot,
        homeDir,
        environment,
        rootConfigured,
        targetPlatform,
      );
      for (const candidatePath of codebuddyMcpCandidates) {
        addExternalCandidate(path.resolve(candidatePath));
      }
    }

    if (externalMcpCandidates.length > 0) {
      addExternalMcpSiblingTargets(
        targets,
        platform.id,
        resolvedRoot,
        externalMcpCandidates,
      );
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

function toTargetOsKey(targetPlatform: NodeJS.Platform): SkillPlatformOsKey {
  if (targetPlatform === "darwin") {
    return "darwin";
  }
  if (targetPlatform === "win32") {
    return "win32";
  }
  return "linux";
}

function normalizeRelativeConfigPath(
  relativePath: string | undefined,
  targetPlatform: NodeJS.Platform,
): string | null {
  if (!relativePath) {
    return null;
  }
  const trimmed = relativePath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    return null;
  }

  const normalized = path.posix.normalize(trimmed.replace(/\\/g, "/"));
  if (
    normalized.length === 0 ||
    normalized === CURRENT_DIR_SEGMENT ||
    normalized === PARENT_DIR_SEGMENT ||
    normalized.startsWith(`${PARENT_DIR_SEGMENT}/`) ||
    normalized.startsWith("/")
  ) {
    return null;
  }

  if (targetPlatform === "win32") {
    return normalized.toLowerCase();
  }
  return normalized;
}

interface BuiltinPlatformDeclaredRelativePaths {
  primaryPaths: Set<string>;
  secondaryPaths: Set<string>;
}

/**
 * 收集内置平台在自身根目录内声明的配置文件相对路径（区分主声明集合与兼容回退集合），
 * 用于多个内置平台共用同一根目录时精确归属历史备份文件。
 *
 * @param platformId - 内置平台 ID
 * @param osKey - 目标操作系统键
 * @param targetPlatform - 目标操作系统平台
 * @returns 该平台的主声明相对路径集合与兼容回退相对路径集合
 * @throws {never} 本函数不主动抛出异常
 */
function collectPlatformDeclaredRelativePaths(
  platformId: string,
  osKey: SkillPlatformOsKey,
  targetPlatform: NodeJS.Platform,
): BuiltinPlatformDeclaredRelativePaths {
  const primaryPaths = new Set<string>();
  const secondaryPaths = new Set<string>();

  const addPrimary = (candidate: string | undefined): void => {
    const normalized = normalizeRelativeConfigPath(candidate, targetPlatform);
    if (normalized !== null) {
      primaryPaths.add(normalized);
    }
  };

  const addSecondary = (candidate: string | undefined): void => {
    const normalized = normalizeRelativeConfigPath(candidate, targetPlatform);
    if (normalized !== null && !primaryPaths.has(normalized)) {
      secondaryPaths.add(normalized);
    }
  };

  const platform = getPlatformById(platformId);
  if (platform) {
    if (platform.configFiles) {
      for (const configFile of platform.configFiles) {
        addPrimary(configFile);
      }
    }

    if (platform.mcpSupported !== false) {
      const mcpCandidates = [
        getPlatformMcpRelativePath(platform, false, osKey),
        getPlatformMcpRelativePath(platform, true, osKey),
        platform.mcpRelativePath,
      ];
      for (const mcpRelative of mcpCandidates) {
        if (
          platform.id === PI_DESKTOP_PLATFORM_ID &&
          mcpRelative?.trim() === PI_DESKTOP_MCP_DIR_RELATIVE
        ) {
          continue;
        }
        addPrimary(mcpRelative);
      }
    }

    if (platform.globalRuleFile) {
      addPrimary(platform.globalRuleFile);
      const normalizedRule = normalizeRelativeConfigPath(
        platform.globalRuleFile,
        targetPlatform,
      );
      let ruleDir = "";
      if (normalizedRule !== null) {
        const parsedDir = path.posix.dirname(normalizedRule);
        if (parsedDir !== CURRENT_DIR_SEGMENT) {
          ruleDir = parsedDir;
        }
      }
      if (platform.globalRuleOverrideFile) {
        if (ruleDir) {
          addPrimary(path.posix.join(ruleDir, platform.globalRuleOverrideFile));
        } else {
          addPrimary(platform.globalRuleOverrideFile);
        }
      }
      if (platform.globalRuleFallbackFiles) {
        for (const fallbackFile of platform.globalRuleFallbackFiles) {
          if (ruleDir) {
            addPrimary(path.posix.join(ruleDir, fallbackFile));
          } else {
            addPrimary(fallbackFile);
          }
        }
      }
    }

    if (platform.globalRuleSettingsContextFile) {
      addPrimary(platform.globalRuleSettingsContextFile);
    }
  }

  const definition = getAgentDefinitionById(platformId);
  if (definition?.modelConfig) {
    for (const modelRelativePath of definition.modelConfig.relativePaths) {
      addPrimary(modelRelativePath);
    }
  }

  const extensionCapability = getAgentExtensionCapability(platformId);
  if (extensionCapability?.hooksPath) {
    if (extensionCapability.userRootRelativePath) {
      addPrimary(
        path.posix.join(
          extensionCapability.userRootRelativePath,
          extensionCapability.hooksPath,
        ),
      );
    } else {
      addPrimary(extensionCapability.hooksPath);
    }
  }

  const extraPrimaryPaths =
    EXTRA_BUILTIN_PLATFORM_PRIMARY_RELATIVE_PATHS[platformId];
  if (extraPrimaryPaths) {
    for (const extraPath of extraPrimaryPaths) {
      addPrimary(extraPath);
    }
  }

  const extraSecondaryPaths =
    EXTRA_BUILTIN_PLATFORM_SECONDARY_RELATIVE_PATHS[platformId];
  if (extraSecondaryPaths) {
    for (const extraPath of extraSecondaryPaths) {
      addSecondary(extraPath);
    }
  }

  return {
    primaryPaths,
    secondaryPaths,
  };
}

interface SharedRootOwnerResolution {
  agentId: string | null;
  ambiguous: boolean;
}

/**
 * 当多个内置平台共用同一根目录（例如 CodeBuddy 与 WorkBuddy 共用 `$WORKBUDDY_CONFIG_DIR`）时，
 * 按还原出的相对配置路径匹配各候选平台的声明配置集合：
 * - 唯一命中主声明集合时归属该平台；
 * - 主声明集合无命中且唯一命中兼容回退集合时归属该平台；
 * - 多平台并列命中或均未命中时返回 `ambiguous: true`，由扫描器保守跳过自动迁移以避免误归导致不可恢复。
 *
 * @param candidateAgentIds - 共用该根目录的候选内置平台 ID 列表
 * @param rootPath - 共用根目录绝对路径
 * @param derivedSourcePath - 从历史备份文件名还原出的源配置绝对路径
 * @param targetPlatform - 目标操作系统平台
 * @param declaredPathsCache - 按平台缓存的声明相对路径映射
 * @returns 唯一归属平台 ID 或歧义标记
 * @throws {never} 本函数不主动抛出异常
 */
function resolveSharedRootArtifactOwner(
  candidateAgentIds: readonly string[],
  rootPath: string,
  derivedSourcePath: string,
  targetPlatform: NodeJS.Platform,
  declaredPathsCache: Map<string, BuiltinPlatformDeclaredRelativePaths>,
): SharedRootOwnerResolution {
  const relativeFromRoot = path.relative(rootPath, derivedSourcePath);
  const normalizedRelative = normalizeRelativeConfigPath(
    relativeFromRoot,
    targetPlatform,
  );
  if (normalizedRelative === null) {
    return {
      agentId: null,
      ambiguous: true,
    };
  }

  const osKey = toTargetOsKey(targetPlatform);
  const primaryMatches: string[] = [];
  const secondaryMatches: string[] = [];

  for (const agentId of candidateAgentIds) {
    let declared = declaredPathsCache.get(agentId);
    if (!declared) {
      declared = collectPlatformDeclaredRelativePaths(
        agentId,
        osKey,
        targetPlatform,
      );
      declaredPathsCache.set(agentId, declared);
    }
    if (declared.primaryPaths.has(normalizedRelative)) {
      primaryMatches.push(agentId);
    } else if (declared.secondaryPaths.has(normalizedRelative)) {
      secondaryMatches.push(agentId);
    }
  }

  if (primaryMatches.length === 1) {
    return {
      agentId: primaryMatches[0],
      ambiguous: false,
    };
  }
  if (primaryMatches.length > 1) {
    return {
      agentId: null,
      ambiguous: true,
    };
  }
  if (secondaryMatches.length === 1) {
    return {
      agentId: secondaryMatches[0],
      ambiguous: false,
    };
  }
  return {
    agentId: null,
    ambiguous: true,
  };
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

  const effectiveTargetPlatform = options.targetPlatform ?? process.platform;
  const targets = buildScanTargets(options);
  const sharedBuiltinAgentIdsByRootKey = new Map<string, string[]>();
  for (const target of targets) {
    if (
      target.scopeKind !== "builtin-agent" ||
      target.siblingFilePrefix !== undefined
    ) {
      continue;
    }
    const rootKey = normalizeTargetKey(target.rootPath);
    const existing = sharedBuiltinAgentIdsByRootKey.get(rootKey);
    if (!existing) {
      sharedBuiltinAgentIdsByRootKey.set(rootKey, [target.agentId]);
    } else if (!existing.includes(target.agentId)) {
      existing.push(target.agentId);
    }
  }
  const declaredPathsCache = new Map<
    string,
    BuiltinPlatformDeclaredRelativePaths
  >();
  const entries: LegacyPromptHubArtifactEntry[] = [];
  const seenFileKeys = new Set<string>();
  const scannedBuiltinRootKeys = new Set<string>();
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
    let resolvedAgentId = target.agentId;

    // 当多个内置平台共用同一根目录（如 CodeBuddy 与 WorkBuddy 共用 $WORKBUDDY_CONFIG_DIR）时，
    // 按还原出的源配置相对路径精确匹配归属平台，无法唯一区分时保守跳过自动迁移以防误归导致不可恢复。
    if (
      target.scopeKind === "builtin-agent" &&
      target.siblingFilePrefix === undefined &&
      classified.category === "migrate-to-central" &&
      derivedSourcePath !== null
    ) {
      const sharedAgentIds = sharedBuiltinAgentIdsByRootKey.get(
        normalizeTargetKey(target.rootPath),
      );
      if (sharedAgentIds && sharedAgentIds.length > 1) {
        const ownership = resolveSharedRootArtifactOwner(
          sharedAgentIds,
          target.rootPath,
          derivedSourcePath,
          effectiveTargetPlatform,
          declaredPathsCache,
        );
        if (ownership.agentId !== null) {
          resolvedAgentId = ownership.agentId;
        } else if (ownership.ambiguous) {
          finalActionable = false;
          finalRecommendedAction = "skip";
        }
      }
    }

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
      entryId: buildLegacyArtifactEntryId(resolvedAgentId, filePath),
      agentId: resolvedAgentId,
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
    const isBuiltinRootTarget =
      target.scopeKind === "builtin-agent" &&
      target.siblingFilePrefix === undefined;
    const targetRootKey = normalizeTargetKey(target.rootPath);
    if (isBuiltinRootTarget && scannedBuiltinRootKeys.has(targetRootKey)) {
      continue;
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
    if (isBuiltinRootTarget) {
      scannedBuiltinRootKeys.add(targetRootKey);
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
