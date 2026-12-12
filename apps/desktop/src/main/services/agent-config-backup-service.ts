import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertSafePayloadFileName,
  CODEBUDDY_PLATFORM_ID,
  deleteManagedAgentConfigBackup,
  ENCRYPTED_FILE_SUFFIX,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
  isCanonicalAbsolutePath,
  isFilesystemRootPath,
  isHomeOrAncestorPath,
  isPlatformRootConfigured,
  isSafeSegment,
  listManagedAgentConfigBackups,
  resolveCodebuddyMcpCandidatePaths,
  restoreManagedAgentConfigBackup,
  verifyManagedAgentConfigBackupIntegrity,
  type AgentConfigEncryption,
  type AgentLegacyScanRootInput,
  type ExecuteLegacyPromptHubArtifactPlanResult,
  type ManagedAgentConfigBackupEntry,
} from "@prompthub/core";
import { getAgentDefinitionById } from "@prompthub/shared/constants/agent-definitions";
import { getAgentExtensionCapability } from "@prompthub/shared/constants/agent-extension-capabilities";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
  SKILL_PLATFORMS,
  type SkillPlatform,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import type {
  AgentConfigBackupDeleteRequest,
  AgentConfigBackupDeleteResponse,
  AgentConfigBackupListRequest,
  AgentConfigBackupListResponse,
  AgentConfigBackupPublicEntry,
  AgentConfigBackupRestoreRequest,
  AgentConfigBackupRestoreResponse,
  AgentLegacyArtifactExecuteRequest,
  AgentLegacyArtifactExecuteResponse,
  AgentLegacyArtifactExecutionPublicItemResult,
  AgentLegacyArtifactPreviewRequest,
  AgentLegacyArtifactPreviewResponse,
  AgentLegacyArtifactPublicEntry,
  BuiltinAgentOverrideConfig,
} from "@prompthub/shared/types";

import {
  executeDesktopLegacyPromptHubArtifactPlan,
  previewDesktopLegacyPromptHubArtifacts,
  resolveDesktopAgentScanRoots,
  type DesktopLegacyArtifactPreviewResult,
} from "./agent-legacy-artifact-service";
import {
  getBuiltinAgentOverride,
  getPlatformRootDir,
} from "./skill-installer-utils";

const AGENT_CONFIG_BACKUPS_DIR_NAME = "agent-config-backups";
const PI_DESKTOP_PLATFORM_ID = "pi-desktop";
const PI_DESKTOP_MCP_DIR_RELATIVE = "servers";
const CURRENT_DIR_SEGMENT = ".";
const PARENT_DIR_SEGMENT = "..";
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[\\/]/u;
const PUBLIC_LEGACY_ERROR_CODE_PATTERN =
  /^(?:LEGACY_ARTIFACT|AGENT_CONFIG_BACKUP)_[A-Z0-9_]+$/u;

export const ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID =
  "AGENT_CONFIG_BACKUP_INPUT_INVALID";
export const ERR_AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED =
  "AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED";
export const ERR_AGENT_CONFIG_BACKUP_LATEST_PROTECTED =
  "AGENT_CONFIG_BACKUP_LATEST_PROTECTED";
export const ERR_AGENT_CONFIG_BACKUP_PATH_INVALID =
  "AGENT_CONFIG_BACKUP_PATH_INVALID";
export const ERR_LEGACY_ARTIFACT_INPUT_INVALID =
  "LEGACY_ARTIFACT_INPUT_INVALID";
export const ERR_LEGACY_ARTIFACT_OPERATION_FAILED =
  "LEGACY_ARTIFACT_OPERATION_FAILED";

const BUILTIN_AGENT_PLATFORM_IDS = new Set(
  SKILL_PLATFORMS.map((platform) => platform.id),
);

/**
 * 少数内置平台由桌面端服务直接写入、但未全部列在通用 `configFiles` 列表中的原生配置文件，
 * 例如 Pi 凭据投影 `auth.json`。
 */
const EXTRA_PLATFORM_BACKUP_TARGET_RELATIVE_PATHS: Readonly<
  Record<string, readonly string[]>
> = {
  pi: ["auth.json"],
};

export interface ResolveAllowedAgentBackupTargetsOptions {
  homeDir?: string;
  rootDirOverrides?: Record<string, string>;
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  overrideLookup?: (platformId: string) => BuiltinAgentOverrideConfig | undefined;
}

export interface CreateDesktopAgentConfigBackupServiceOptions {
  userDataPath: string;
  homeDir?: string;
  encryption?: AgentConfigEncryption;
  rootDirOverrides?: Record<string, string>;
  agentRoots?: AgentLegacyScanRootInput[];
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  migrationBackupMode?: "plain" | "encrypted";
  overrideLookup?: (platformId: string) => BuiltinAgentOverrideConfig | undefined;
  now?: () => Date;
}

export interface DesktopAgentConfigBackupService {
  listBackups(
    request?: AgentConfigBackupListRequest,
  ): Promise<AgentConfigBackupListResponse>;
  restoreBackup(
    request: AgentConfigBackupRestoreRequest,
  ): Promise<AgentConfigBackupRestoreResponse>;
  deleteBackup(
    request: AgentConfigBackupDeleteRequest,
  ): Promise<AgentConfigBackupDeleteResponse>;
  previewLegacyArtifacts(
    request?: AgentLegacyArtifactPreviewRequest,
  ): Promise<AgentLegacyArtifactPreviewResponse>;
  executeLegacyArtifacts(
    request: AgentLegacyArtifactExecuteRequest,
  ): Promise<AgentLegacyArtifactExecuteResponse>;
}

function toPlatformOsKey(targetPlatform: NodeJS.Platform): SkillPlatformOsKey {
  if (targetPlatform === "darwin") {
    return "darwin";
  }
  if (targetPlatform === "win32") {
    return "win32";
  }
  return "linux";
}

function normalizeComparePath(
  candidate: string,
  targetPlatform: NodeJS.Platform,
): string {
  const resolved = path.resolve(candidate);
  if (targetPlatform === "win32") {
    return resolved.toLowerCase();
  }
  return resolved;
}

function tryRealpathSync(candidatePath: string): string | null {
  try {
    return fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
}

function isHomeOrAncestorResolved(
  candidatePath: string,
  homeDir: string,
): boolean {
  if (isHomeOrAncestorPath(candidatePath, homeDir)) {
    return true;
  }
  const realCandidate = tryRealpathSync(candidatePath);
  const realHome = tryRealpathSync(homeDir);
  if (realCandidate && realHome && isHomeOrAncestorPath(realCandidate, realHome)) {
    return true;
  }
  return false;
}

function isDatabaseUninitializedError(error: unknown): boolean {
  return (
    error instanceof Error && error.message === "Database not initialized"
  );
}

function readOptionalBuiltinAgentOverride(
  platformId: string,
  overrideLookup?: (platformId: string) => BuiltinAgentOverrideConfig | undefined,
): BuiltinAgentOverrideConfig | undefined {
  if (overrideLookup) {
    return overrideLookup(platformId);
  }
  try {
    return getBuiltinAgentOverride(platformId);
  } catch (error) {
    if (isDatabaseUninitializedError(error)) {
      return undefined;
    }
    throw error;
  }
}

function hasIsolatedPlatformResolutionOptions(
  options: Pick<
    ResolveAllowedAgentBackupTargetsOptions,
    "homeDir" | "environment" | "targetPlatform" | "overrideLookup"
  >,
): boolean {
  if (
    options.overrideLookup !== undefined ||
    options.environment !== undefined ||
    options.targetPlatform !== undefined
  ) {
    return true;
  }
  if (
    options.homeDir !== undefined &&
    path.resolve(options.homeDir) !== path.resolve(os.homedir())
  ) {
    return true;
  }
  return false;
}

function resolveBuiltinPlatformRootDir(
  platform: SkillPlatform,
  options: ResolveAllowedAgentBackupTargetsOptions,
  homeDir: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform,
): string {
  const explicitOverride = options.rootDirOverrides?.[platform.id]?.trim();
  if (explicitOverride) {
    return path.resolve(explicitOverride);
  }
  if (hasIsolatedPlatformResolutionOptions(options)) {
    const customOverrideRoot = readOptionalBuiltinAgentOverride(
      platform.id,
      options.overrideLookup,
    )?.rootPath?.trim();
    if (customOverrideRoot) {
      return path.resolve(customOverrideRoot);
    }
    return path.resolve(
      getDefaultPlatformRootDir(platform, targetPlatform, environment, homeDir),
    );
  }
  try {
    return path.resolve(getPlatformRootDir(platform, options.rootDirOverrides));
  } catch (error) {
    if (isDatabaseUninitializedError(error)) {
      return path.resolve(
        getDefaultPlatformRootDir(
          platform,
          targetPlatform,
          environment,
          homeDir,
        ),
      );
    }
    throw error;
  }
}

function isSafeRelativeTargetPath(
  value: string,
  allowParentTraversal: boolean,
): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return false;
  }
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    return false;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    return false;
  }
  if (!allowParentTraversal && segments.includes(PARENT_DIR_SEGMENT)) {
    return false;
  }
  return true;
}

function parseValidatedBackupId(backupId: string): {
  agentId: string;
  entryId: string;
} {
  const parts = backupId.split("/");
  if (parts.length !== 2) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  const agentId = parts[0];
  const entryId = parts[1];
  if (!isSafeSegment(agentId) || !isSafeSegment(entryId)) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
  }
  return {
    agentId,
    entryId,
  };
}

function resolveLogicalTargetFileName(
  entry: ManagedAgentConfigBackupEntry,
): string {
  if (
    entry.encrypted &&
    entry.fileName.endsWith(ENCRYPTED_FILE_SUFFIX) &&
    entry.fileName.length > ENCRYPTED_FILE_SUFFIX.length
  ) {
    return entry.fileName.slice(0, -ENCRYPTED_FILE_SUFFIX.length);
  }
  return entry.fileName;
}

/**
 * 依据内置 Agent 平台定义（配置、模型配置、MCP、全局规则、扩展 Hooks 与已知原生覆盖路径）
 * 独立推导该 `agentId` 的非空允许恢复目标路径白名单，绝不信任渲染层传回的路径。
 *
 * @param agentId - 内置 Agent 平台 ID
 * @param options - 可选主目录、平台覆盖与运行平台配置（供测试隔离注入）
 * @returns 去重后的规范绝对目标文件路径白名单（保证非空）
 * @throws {Error} 平台非内置受管平台或未能推导出合法非空白名单时抛出对应错误码
 */
export function resolveAllowedAgentBackupRestoreTargets(
  agentId: string,
  options: ResolveAllowedAgentBackupTargetsOptions = {},
): string[] {
  if (!isSafeSegment(agentId) || !BUILTIN_AGENT_PLATFORM_IDS.has(agentId)) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED);
  }

  const platform = getPlatformById(agentId);
  if (!platform) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED);
  }

  const targetPlatform = options.targetPlatform ?? process.platform;
  const osKey = toPlatformOsKey(targetPlatform);
  const environment = options.environment ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const rootPath = resolveBuiltinPlatformRootDir(
    platform,
    options,
    homeDir,
    environment,
    targetPlatform,
  );

  if (
    !isCanonicalAbsolutePath(rootPath) ||
    isFilesystemRootPath(rootPath) ||
    isHomeOrAncestorPath(rootPath, homeDir)
  ) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_PATH_INVALID);
  }

  const allowedByKey = new Map<string, string>();

  const addAbsoluteTarget = (candidatePath: string | undefined): void => {
    if (!candidatePath) {
      return;
    }
    const trimmed = candidatePath.trim();
    if (!trimmed || !isCanonicalAbsolutePath(trimmed)) {
      return;
    }
    const resolved = path.resolve(trimmed);
    if (
      !isCanonicalAbsolutePath(resolved) ||
      isFilesystemRootPath(resolved) ||
      isFilesystemRootPath(path.dirname(resolved)) ||
      isHomeOrAncestorPath(resolved, homeDir)
    ) {
      return;
    }
    try {
      assertSafePayloadFileName(path.basename(resolved));
    } catch {
      return;
    }
    const compareKey = normalizeComparePath(resolved, targetPlatform);
    if (!allowedByKey.has(compareKey)) {
      allowedByKey.set(compareKey, resolved);
    }
  };

  const addRelativeTarget = (
    baseDir: string,
    relativePath: string | undefined,
    allowParentTraversal: boolean,
  ): void => {
    if (!relativePath) {
      return;
    }
    if (!isSafeRelativeTargetPath(relativePath, allowParentTraversal)) {
      return;
    }
    const resolved = path.resolve(baseDir, relativePath.trim());
    if (!allowParentTraversal) {
      const relativeCheck = path.relative(baseDir, resolved);
      if (
        !relativeCheck ||
        relativeCheck === CURRENT_DIR_SEGMENT ||
        relativeCheck.startsWith(`${PARENT_DIR_SEGMENT}${path.sep}`) ||
        relativeCheck === PARENT_DIR_SEGMENT ||
        path.isAbsolute(relativeCheck)
      ) {
        return;
      }
    }
    addAbsoluteTarget(resolved);
  };

  const addRuleCompanionFiles = (primaryRulePath: string | undefined): void => {
    if (!primaryRulePath || !isCanonicalAbsolutePath(primaryRulePath)) {
      return;
    }
    const ruleDir = path.dirname(primaryRulePath);
    if (platform.globalRuleOverrideFile) {
      addRelativeTarget(ruleDir, platform.globalRuleOverrideFile, false);
    }
    if (platform.globalRuleFallbackFiles) {
      for (const fallbackFile of platform.globalRuleFallbackFiles) {
        addRelativeTarget(ruleDir, fallbackFile, false);
      }
    }
  };

  const override = readOptionalBuiltinAgentOverride(
    platform.id,
    options.overrideLookup,
  );
  const hasRootOverride = Boolean(
    options.rootDirOverrides?.[platform.id]?.trim() ||
      override?.rootPath?.trim(),
  );
  let effectiveRootOverride: string | undefined;
  if (hasRootOverride) {
    effectiveRootOverride = rootPath;
  }

  // 1) 内置配置白名单与受控配置覆盖项
  if (platform.configFiles) {
    for (const configFile of platform.configFiles) {
      addRelativeTarget(rootPath, configFile, false);
    }
  }
  if (override?.configRelativePaths) {
    for (const overrideConfigFile of override.configRelativePaths) {
      addRelativeTarget(rootPath, overrideConfigFile, false);
    }
  }

  // 2) 模型配置声明路径（含需要后缀重定向的平台模型根目录）
  const definition = getAgentDefinitionById(platform.id);
  if (definition?.modelConfig) {
    let modelRoot = rootPath;
    const redirect = definition.modelConfig.defaultRootRelativePath;
    if (redirect) {
      const declaredRootSuffix = definition.platform.rootDir[osKey]
        .replace(/\\/g, "/")
        .replace(/^(~|%USERPROFILE%)\//u, "");
      const normalizedRoot = rootPath.replace(/\\/g, "/").replace(/\/+$/u, "");
      if (
        declaredRootSuffix &&
        normalizedRoot.endsWith(`/${declaredRootSuffix}`)
      ) {
        modelRoot = path.resolve(rootPath, redirect);
      }
    }
    for (const modelRelativePath of definition.modelConfig.relativePaths) {
      addRelativeTarget(modelRoot, modelRelativePath, false);
      if (modelRoot !== rootPath) {
        addRelativeTarget(rootPath, modelRelativePath, false);
      }
    }
  }

  // 3) 内置 MCP 配置文件路径（含平台声明的外部 MCP 路径如 Claude ~/.claude.json）
  if (platform.mcpSupported !== false) {
    const builtinMcpCandidates = [
      getPlatformMcpRelativePath(platform, hasRootOverride, osKey),
      getPlatformMcpRelativePath(platform, false, osKey),
      platform.mcpRelativePath,
    ];
    for (const mcpRelative of builtinMcpCandidates) {
      if (
        platform.id === PI_DESKTOP_PLATFORM_ID &&
        mcpRelative?.trim() === PI_DESKTOP_MCP_DIR_RELATIVE
      ) {
        continue;
      }
      addRelativeTarget(rootPath, mcpRelative, true);
    }
    if (platform.id === CODEBUDDY_PLATFORM_ID) {
      const rootConfigured = isPlatformRootConfigured(platform, rootPath, {
        rootOverride: effectiveRootOverride,
        environment,
        homeDir,
        targetPlatform,
      });
      const codebuddyMcpCandidates = resolveCodebuddyMcpCandidatePaths(
        rootPath,
        homeDir,
        environment,
        rootConfigured,
        targetPlatform,
      );
      for (const candidatePath of codebuddyMcpCandidates) {
        addAbsoluteTarget(candidatePath);
      }
    }
    if (override?.mcpRelativePath) {
      addRelativeTarget(rootPath, override.mcpRelativePath, false);
    }
    if (platform.resolvedMcpPath && path.isAbsolute(platform.resolvedMcpPath)) {
      addAbsoluteTarget(platform.resolvedMcpPath);
    }
    if (platform.mcpPathEnvironmentVariable) {
      const envMcpPath = environment[platform.mcpPathEnvironmentVariable]?.trim();
      if (envMcpPath && path.isAbsolute(envMcpPath)) {
        addAbsoluteTarget(envMcpPath);
      }
    }
  }

  // 4) 内置全局规则文件、同级覆写/回退规则与规则上下文配置文件
  // 已配置显式 rootOverride 时必须透传当前有效根，禁止把旧环境变量或默认目录规则路径留在恢复白名单中
  const defaultGlobalRulePath = getDefaultPlatformGlobalRulePath(
    platform,
    targetPlatform,
    environment,
    homeDir,
    effectiveRootOverride,
  );
  if (defaultGlobalRulePath) {
    const resolvedRulePath = path.resolve(defaultGlobalRulePath);
    addAbsoluteTarget(resolvedRulePath);
    addRuleCompanionFiles(resolvedRulePath);
  }
  if (platform.globalRuleFile) {
    addRelativeTarget(rootPath, platform.globalRuleFile, true);
    if (isSafeRelativeTargetPath(platform.globalRuleFile, true)) {
      addRuleCompanionFiles(
        path.resolve(rootPath, platform.globalRuleFile.trim()),
      );
    }
  }
  if (override?.rulesRelativePath) {
    addRelativeTarget(rootPath, override.rulesRelativePath, false);
  }
  if (
    platform.resolvedGlobalRulePath &&
    path.isAbsolute(platform.resolvedGlobalRulePath)
  ) {
    const resolvedRule = path.resolve(platform.resolvedGlobalRulePath);
    addAbsoluteTarget(resolvedRule);
    addRuleCompanionFiles(resolvedRule);
  }
  if (platform.globalRuleSettingsContextFile) {
    addRelativeTarget(rootPath, platform.globalRuleSettingsContextFile, false);
  }

  // 5) 内置扩展 Hooks 配置文件（如 Claude/Codex/Gemini hooks）
  const extensionCapability = getAgentExtensionCapability(platform.id);
  if (extensionCapability?.hooksPath) {
    let hooksBaseDir = rootPath;
    if (extensionCapability.userRootRelativePath) {
      hooksBaseDir = path.resolve(
        rootPath,
        extensionCapability.userRootRelativePath,
      );
    }
    addRelativeTarget(hooksBaseDir, extensionCapability.hooksPath, false);
  }

  // 6) 桌面端原生写入服务的额外受管配置文件（如 Pi auth.json）
  const extraPaths = EXTRA_PLATFORM_BACKUP_TARGET_RELATIVE_PATHS[platform.id];
  if (extraPaths) {
    for (const extraRelativePath of extraPaths) {
      addRelativeTarget(rootPath, extraRelativePath, false);
    }
  }

  const allowedTargets = Array.from(allowedByKey.values());
  if (allowedTargets.length === 0) {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_PATH_INVALID);
  }
  return allowedTargets;
}

function resolveCurrentDate(
  nowProvider: (() => Date) | undefined,
): Date | undefined {
  if (!nowProvider) {
    return undefined;
  }
  return nowProvider();
}

function sanitizeLegacyExecutionErrorCode(
  errorCode: string | null,
): string | null {
  if (errorCode === null) {
    return null;
  }
  if (PUBLIC_LEGACY_ERROR_CODE_PATTERN.test(errorCode)) {
    return errorCode;
  }
  return ERR_LEGACY_ARTIFACT_OPERATION_FAILED;
}

function projectLegacyPreviewResponse(
  preview: DesktopLegacyArtifactPreviewResult,
): AgentLegacyArtifactPreviewResponse {
  const entries: AgentLegacyArtifactPublicEntry[] = preview.entries.map(
    (entry) => ({
      entryId: entry.entryId,
      agentId: entry.agentId,
      scopeKind: entry.scopeKind,
      filePath: entry.filePath,
      scanRoot: entry.scanRoot,
      fileName: entry.fileName,
      category: entry.category,
      recommendedAction: entry.recommendedAction,
      actionable: entry.actionable,
      reason: entry.reason,
      sizeBytes: entry.sizeBytes,
      modifiedAt: entry.modifiedAt,
      derivedSourcePath: entry.derivedSourcePath,
    }),
  );

  return {
    previewId: preview.previewId,
    expiresAt: preview.expiresAt,
    scannedAt: preview.scannedAt,
    staleTempAgeMs: preview.staleTempAgeMs,
    scannedRootCount: preview.scannedRootCount,
    scannedEntryCount: preview.scannedEntryCount,
    truncated: preview.truncated,
    skippedUnsafeCount: preview.skippedUnsafeCount,
    entries,
    summary: {
      totalCount: preview.summary.totalCount,
      totalBytes: preview.summary.totalBytes,
      byCategory: {
        "protected-marker": {
          ...preview.summary.byCategory["protected-marker"],
        },
        "migrate-to-central": {
          ...preview.summary.byCategory["migrate-to-central"],
        },
        "cleanup-stale-temp": {
          ...preview.summary.byCategory["cleanup-stale-temp"],
        },
        "active-in-progress": {
          ...preview.summary.byCategory["active-in-progress"],
        },
      },
    },
  };
}

function projectLegacyExecuteResponse(
  result: ExecuteLegacyPromptHubArtifactPlanResult,
): AgentLegacyArtifactExecuteResponse {
  const results: AgentLegacyArtifactExecutionPublicItemResult[] =
    result.results.map((item) => ({
      entryId: item.entryId,
      filePath: item.filePath,
      agentId: item.agentId,
      category: item.category,
      status: item.status,
      freedBytes: item.freedBytes,
      centralBackupId: item.centralBackupId,
      centralBackupDeduplicated: item.centralBackupDeduplicated,
      errorCode: sanitizeLegacyExecutionErrorCode(item.errorCode),
    }));

  return {
    dryRun: result.dryRun,
    executedAt: result.executedAt,
    migratedCount: result.migratedCount,
    deletedCount: result.deletedCount,
    plannedCount: result.plannedCount,
    rejectedCount: result.rejectedCount,
    skippedCount: result.skippedCount,
    failedCount: result.failedCount,
    freedBytes: result.freedBytes,
    results,
  };
}

/**
 * 删除前实时校验目标备份及其同目标更新副本的磁盘载体完整性，确保未显式确认时绝不删掉最后一份已验证完好（`valid`）
 * 或当前无法验证（`unverifiable`）的安全点副本：
 * - `corrupt` 副本不占安全点名额，允许直接清理且绝不顶替同目标下较早的 `valid` 副本；
 * - `unverifiable` 副本（如加密器暂不可用的密文或无摘要旧明文）既不顶替 `valid` 副本，自身也保守保护；
 * - `in_progress` 活动事务目录交由底层 `deleteManagedAgentConfigBackup` 统一抛 `AGENT_CONFIG_BACKUP_IN_PROGRESS`。
 *
 * @param params - 备份根目录、目标 `backupId`、所属 `agentId` 与主进程加密器
 * @throws {Error} 目标为当前唯一/最新已验证完好安全点或无法验证安全点时抛出 `AGENT_CONFIG_BACKUP_LATEST_PROTECTED`
 */
async function assertBackupSafeToDeleteWithoutForce(params: {
  backupRoot: string;
  agentId: string;
  backupId: string;
  encryption: AgentConfigEncryption | undefined;
}): Promise<void> {
  const listed = await listManagedAgentConfigBackups({
    backupRoot: params.backupRoot,
    agentId: params.agentId,
  });
  const targetEntry = listed.entries.find(
    (entry) => entry.backupId === params.backupId,
  );
  if (!targetEntry) {
    return;
  }

  const targetIntegrity = await verifyManagedAgentConfigBackupIntegrity({
    backupRoot: params.backupRoot,
    entry: targetEntry,
    encryption: params.encryption,
  });
  if (targetIntegrity === "corrupt" || targetIntegrity === "in_progress") {
    return;
  }
  if (targetIntegrity === "unverifiable") {
    throw new Error(ERR_AGENT_CONFIG_BACKUP_LATEST_PROTECTED);
  }

  // `listed.entries` 按创建时间倒序排列：只要在到达目标条目之前未发现更新的 `valid` 副本，
  // 说明目标条目就是该目标当前最新一份已验证完好安全点，必须拒绝默认删除。
  for (const candidate of listed.entries) {
    if (candidate.targetKey !== targetEntry.targetKey) {
      continue;
    }
    if (candidate.backupId === targetEntry.backupId) {
      throw new Error(ERR_AGENT_CONFIG_BACKUP_LATEST_PROTECTED);
    }
    const candidateIntegrity = await verifyManagedAgentConfigBackupIntegrity({
      backupRoot: params.backupRoot,
      entry: candidate,
      encryption: params.encryption,
    });
    if (candidateIntegrity === "valid") {
      return;
    }
  }
}

/**
 * 创建桌面端集中 Agent 配置备份与历史 `*.prompthub-*` 残留治理主进程服务：
 * - 集中备份列表逐条实读校验载体完整性，仅返回脱敏元数据与真实可恢复/最新完好安全点状态，严禁暴露密文、凭据正文或内部存储路径；
 * - 受控恢复由主进程独立推导内置平台白名单并接入安全加密服务，拒绝渲染层回传目标路径；
 * - 删除前实时重算目标副本完整性，默认保护每个目标最新一份已验证完好安全点（需显式 `allowDeleteLatest: true` 才允许删最后安全点）；
 * - 历史残留扫描与执行严格经主进程不可变 `previewId` 快照驱动。
 *
 * @param options - 用户数据目录、主目录、加密器及可选测试注入配置
 * @returns 主进程服务实例
 * @throws {never} 服务构造阶段不主动抛出异常
 */
export function createDesktopAgentConfigBackupService(
  options: CreateDesktopAgentConfigBackupServiceOptions,
): DesktopAgentConfigBackupService {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const backupRoot = path.join(
    path.resolve(options.userDataPath),
    AGENT_CONFIG_BACKUPS_DIR_NAME,
  );
  const targetOptions: ResolveAllowedAgentBackupTargetsOptions = {
    homeDir,
    rootDirOverrides: options.rootDirOverrides,
    environment,
    targetPlatform,
    overrideLookup: options.overrideLookup,
  };

  return {
    async listBackups(
      request: AgentConfigBackupListRequest = {},
    ): Promise<AgentConfigBackupListResponse> {
      if (request.agentId !== undefined && !isSafeSegment(request.agentId)) {
        throw new Error(ERR_AGENT_CONFIG_BACKUP_INPUT_INVALID);
      }

      const listed = await listManagedAgentConfigBackups({
        backupRoot,
        agentId: request.agentId,
      });

      const allowlistByAgent = new Map<string, Set<string>>();
      const resolveAllowSet = (agentId: string): Set<string> => {
        const cached = allowlistByAgent.get(agentId);
        if (cached) {
          return cached;
        }
        const keys = new Set<string>();
        try {
          const targets = resolveAllowedAgentBackupRestoreTargets(
            agentId,
            targetOptions,
          );
          for (const target of targets) {
            keys.add(normalizeComparePath(target, targetPlatform));
          }
        } catch {
          // 非内置平台或无效根覆盖时保持空集合，仅标记为不可通过通用 IPC 自动恢复
        }
        allowlistByAgent.set(agentId, keys);
        return keys;
      };

      const seenLatestValidTargetKeys = new Set<string>();
      const entries: AgentConfigBackupPublicEntry[] = [];
      let skippedCorruptCount = listed.skippedCorruptCount;
      let totalBytes = 0;

      for (const entry of listed.entries) {
        const integrity = await verifyManagedAgentConfigBackupIntegrity({
          backupRoot,
          entry,
          encryption: options.encryption,
        });

        if (integrity === "in_progress") {
          continue;
        }
        if (integrity === "corrupt") {
          skippedCorruptCount += 1;
          continue;
        }

        const compositeTargetKey = `${entry.agentId}\0${entry.targetKey}`;
        let isLatestForTarget = false;
        if (
          integrity === "valid" &&
          !seenLatestValidTargetKeys.has(compositeTargetKey)
        ) {
          seenLatestValidTargetKeys.add(compositeTargetKey);
          isLatestForTarget = true;
        }

        let restorable = false;
        if (integrity === "valid" && entry.sourcePath !== null) {
          const allowSet = resolveAllowSet(entry.agentId);
          restorable = allowSet.has(
            normalizeComparePath(entry.sourcePath, targetPlatform),
          );
        }

        totalBytes += entry.sizeBytes;
        entries.push({
          backupId: entry.backupId,
          agentId: entry.agentId,
          entryId: entry.entryId,
          fileName: entry.fileName,
          targetFileName: resolveLogicalTargetFileName(entry),
          sourcePath: entry.sourcePath,
          encrypted: entry.encrypted,
          sha256: entry.sha256,
          contentBytes: entry.contentBytes,
          sizeBytes: entry.sizeBytes,
          createdAt: entry.createdAt,
          legacy: entry.legacy,
          targetKey: entry.targetKey,
          restorable,
          isLatestForTarget,
        });
      }

      return {
        entries,
        totalCount: entries.length,
        totalBytes,
        skippedCorruptCount,
      };
    },

    async restoreBackup(
      request: AgentConfigBackupRestoreRequest,
    ): Promise<AgentConfigBackupRestoreResponse> {
      const { agentId } = parseValidatedBackupId(request.backupId);
      const allowedTargetPaths = resolveAllowedAgentBackupRestoreTargets(
        agentId,
        targetOptions,
      );
      const restored = await restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: request.backupId,
        allowedTargetPaths,
        encryption: options.encryption,
        now: resolveCurrentDate(options.now),
      });

      return {
        restoredBackupId: restored.restoredBackupId,
        agentId,
        restoredFileName: path.basename(restored.restoredPath),
        restoredPath: restored.restoredPath,
        safetyBackupCreated: restored.safetyBackupId !== null,
        safetyBackupId: restored.safetyBackupId,
        safetyBackupDeduplicated: restored.safetyBackupDeduplicated,
        contentBytes: restored.contentBytes,
        sha256: restored.sha256,
      };
    },

    async deleteBackup(
      request: AgentConfigBackupDeleteRequest,
    ): Promise<AgentConfigBackupDeleteResponse> {
      const { agentId } = parseValidatedBackupId(request.backupId);

      // 删除前实时重算目标副本完整性，默认保护每个目标最新一份已验证完好安全点
      if (request.allowDeleteLatest !== true) {
        await assertBackupSafeToDeleteWithoutForce({
          backupRoot,
          agentId,
          backupId: request.backupId,
          encryption: options.encryption,
        });
      }

      const deleted = await deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: request.backupId,
      });

      return {
        backupId: request.backupId,
        deleted: deleted.deleted,
        freedBytes: deleted.freedBytes,
      };
    },

    async previewLegacyArtifacts(
      request: AgentLegacyArtifactPreviewRequest = {},
    ): Promise<AgentLegacyArtifactPreviewResponse> {
      let validatedProjectDirs: string[] | undefined;
      if (request.projectDirs !== undefined) {
        validatedProjectDirs = [];
        for (const projectDir of request.projectDirs) {
          if (
            !isCanonicalAbsolutePath(projectDir) ||
            isFilesystemRootPath(projectDir) ||
            isHomeOrAncestorResolved(projectDir, homeDir) ||
            hasUnsafeEnvironmentRootSymlink(projectDir)
          ) {
            throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
          }
          validatedProjectDirs.push(projectDir);
        }
      }

      let resolvedAgentRoots = options.agentRoots;
      if (
        resolvedAgentRoots === undefined &&
        (options.rootDirOverrides !== undefined ||
          hasIsolatedPlatformResolutionOptions(options))
      ) {
        resolvedAgentRoots = resolveDesktopAgentScanRoots({
          homeDir,
          rootDirOverrides: options.rootDirOverrides,
          environment: options.environment,
          targetPlatform: options.targetPlatform,
          overrideLookup: options.overrideLookup,
        });
      }

      const preview = await previewDesktopLegacyPromptHubArtifacts({
        agentRoots: resolvedAgentRoots,
        projectDirs: validatedProjectDirs,
        homeDir,
        environment: options.environment,
        targetPlatform: options.targetPlatform,
        overrideLookup: options.overrideLookup,
        now: resolveCurrentDate(options.now),
      });

      return projectLegacyPreviewResponse(preview);
    },

    async executeLegacyArtifacts(
      request: AgentLegacyArtifactExecuteRequest,
    ): Promise<AgentLegacyArtifactExecuteResponse> {
      const executed = await executeDesktopLegacyPromptHubArtifactPlan({
        userDataPath: options.userDataPath,
        previewId: request.previewId,
        selectedItemIds: request.selectedItemIds,
        dryRun: request.dryRun === true,
        migrationBackupMode: options.migrationBackupMode,
        encryption: options.encryption,
        now: resolveCurrentDate(options.now),
      });

      return projectLegacyExecuteResponse(executed);
    },
  };
}
