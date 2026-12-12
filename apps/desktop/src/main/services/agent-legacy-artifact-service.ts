import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import {
  CODEBUDDY_PLATFORM_ID,
  DEFAULT_STALE_TEMP_AGE_MS,
  executeLegacyPromptHubArtifactPlan,
  getDefaultPlatformRootDir,
  isPlatformRootConfigured,
  previewLegacyPromptHubArtifacts,
  resolveCodebuddyMcpCandidatePaths,
  type AgentConfigEncryption,
  type AgentLegacyScanRootInput,
  type ExecuteLegacyPromptHubArtifactPlanResult,
  type LegacyPromptHubArtifactPreviewResult,
} from "@prompthub/core";
import {
  getPlatformMcpRelativePath,
  SKILL_PLATFORMS,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import type { BuiltinAgentOverrideConfig } from "@prompthub/shared/types";

import { SkillInstaller } from "./skill-installer";
import {
  getBuiltinAgentOverride,
  getPlatformRootDir,
} from "./skill-installer-utils";

const AGENT_CONFIG_BACKUPS_DIR_NAME = "agent-config-backups";
const PREVIEW_SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_PREVIEW_SNAPSHOTS = 16;

export const ERR_DESKTOP_LEGACY_PREVIEW_NOT_FOUND =
  "LEGACY_ARTIFACT_PREVIEW_NOT_FOUND";
export const ERR_DESKTOP_LEGACY_PREVIEW_EXPIRED =
  "LEGACY_ARTIFACT_PREVIEW_EXPIRED";

const BUILTIN_AGENT_PLATFORM_IDS = new Set(
  SKILL_PLATFORMS.map((platform) => platform.id),
);

interface CachedDesktopLegacyPreview {
  previewId: string;
  expiresAtMs: number;
  preview: LegacyPromptHubArtifactPreviewResult;
  allowedScanRoots: string[];
  allowedExternalMcpPaths: string[];
  staleTempAgeMs: number;
}

const previewSnapshotCache = new Map<string, CachedDesktopLegacyPreview>();

export interface DesktopLegacyArtifactPreviewResult
  extends LegacyPromptHubArtifactPreviewResult {
  previewId: string;
  expiresAt: string;
}

export interface ResolveDesktopAgentScanRootsOptions {
  platforms?: SkillPlatform[];
  rootDirOverrides?: Record<string, string>;
  homeDir?: string;
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  overrideLookup?: (platformId: string) => BuiltinAgentOverrideConfig | undefined;
}

export interface PreviewDesktopLegacyArtifactsOptions {
  agentRoots?: AgentLegacyScanRootInput[];
  projectDirs?: string[];
  homeDir?: string;
  environment?: NodeJS.ProcessEnv;
  targetPlatform?: NodeJS.Platform;
  overrideLookup?: (platformId: string) => BuiltinAgentOverrideConfig | undefined;
  staleTempAgeMs?: number;
  maxDepth?: number;
  maxEntries?: number;
  now?: Date;
}

export interface ExecuteDesktopLegacyArtifactsOptions {
  userDataPath: string;
  /** 主进程内部缓存的不可变预览快照 ID（推荐，彻底阻断渲染层/IPC 篡改预览内容）。 */
  previewId?: string;
  /** 兼容直接传入预览快照对象的调用方式（仍受 Core 独立白名单、entryId 绑定与阈值护栏约束）。 */
  preview?: LegacyPromptHubArtifactPreviewResult;
  selectedEntryIds?: string[];
  /** `selectedEntryIds` 的等价别名，便于上层 IPC/UI 传参。 */
  selectedItemIds?: string[];
  allowedScanRoots?: string[];
  allowedExternalMcpPaths?: string[];
  agentRoots?: AgentLegacyScanRootInput[];
  projectDirs?: string[];
  migrationBackupMode?: "plain" | "encrypted";
  encryption?: AgentConfigEncryption;
  staleTempAgeMs?: number;
  dryRun?: boolean;
  now?: Date;
}

function isFilesystemRoot(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  return path.dirname(resolved) === resolved;
}

function normalizeComparePath(candidate: string): string {
  const resolved = path.resolve(candidate);
  if (process.platform === "win32") {
    return resolved.toLowerCase();
  }
  return resolved;
}

function isHomeOrAncestorPath(candidatePath: string, homeDir: string): boolean {
  const candidateKey = normalizeComparePath(candidatePath);
  const homeKey = normalizeComparePath(homeDir);
  if (candidateKey === homeKey) {
    return true;
  }
  let prefix = candidateKey;
  if (!prefix.endsWith(path.sep)) {
    prefix = `${prefix}${path.sep}`;
  }
  return homeKey.startsWith(prefix);
}

function clonePreviewSnapshot(
  preview: LegacyPromptHubArtifactPreviewResult,
): LegacyPromptHubArtifactPreviewResult {
  return {
    scannedAt: preview.scannedAt,
    staleTempAgeMs: preview.staleTempAgeMs,
    scannedRootCount: preview.scannedRootCount,
    scannedEntryCount: preview.scannedEntryCount,
    truncated: preview.truncated,
    skippedUnsafeCount: preview.skippedUnsafeCount,
    entries: preview.entries.map((entry) => ({ ...entry })),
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

function collectAllowedScanScope(
  agentRoots: AgentLegacyScanRootInput[],
  projectDirs: string[] | undefined,
): {
  allowedScanRoots: string[];
  allowedExternalMcpPaths: string[];
} {
  const roots = new Set<string>();
  const externalMcpPaths = new Set<string>();
  for (const agentRoot of agentRoots) {
    const resolvedRoot = path.resolve(agentRoot.rootPath);
    if (!isFilesystemRoot(resolvedRoot)) {
      roots.add(resolvedRoot);
    }
    if (agentRoot.externalMcpPaths) {
      for (const mcpPath of agentRoot.externalMcpPaths) {
        const resolvedMcp = path.resolve(mcpPath);
        if (!isFilesystemRoot(path.dirname(resolvedMcp))) {
          externalMcpPaths.add(resolvedMcp);
        }
      }
    }
  }
  if (projectDirs) {
    for (const dir of projectDirs) {
      roots.add(path.resolve(dir));
    }
  }
  return {
    allowedScanRoots: Array.from(roots),
    allowedExternalMcpPaths: Array.from(externalMcpPaths),
  };
}

function prunePreviewCache(nowMs: number): void {
  for (const [key, snapshot] of previewSnapshotCache.entries()) {
    if (nowMs > snapshot.expiresAtMs) {
      previewSnapshotCache.delete(key);
    }
  }
  while (previewSnapshotCache.size >= MAX_CACHED_PREVIEW_SNAPSHOTS) {
    const oldestKey = previewSnapshotCache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    previewSnapshotCache.delete(oldestKey);
  }
}

/**
 * 清空主进程历史残留预览快照缓存（供测试隔离或生命周期清理使用）。
 *
 * @throws {never} 本函数不主动抛出异常
 */
export function clearDesktopLegacyArtifactPreviewCache(): void {
  previewSnapshotCache.clear();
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

function hasIsolatedScanRootOptions(
  options: Pick<
    ResolveDesktopAgentScanRootsOptions,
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

function resolveCandidateBuiltinPlatforms(
  options: ResolveDesktopAgentScanRootsOptions,
): SkillPlatform[] {
  if (options.platforms !== undefined) {
    return options.platforms;
  }
  if (hasIsolatedScanRootOptions(options)) {
    return SKILL_PLATFORMS;
  }
  try {
    return SkillInstaller.getSupportedPlatforms();
  } catch (error) {
    if (isDatabaseUninitializedError(error)) {
      return SKILL_PLATFORMS;
    }
    throw error;
  }
}

function resolveBuiltinPlatformRootDir(
  platform: SkillPlatform,
  options: ResolveDesktopAgentScanRootsOptions,
  homeDir: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform,
): string {
  const explicitOverride = options.rootDirOverrides?.[platform.id]?.trim();
  if (explicitOverride) {
    return path.resolve(explicitOverride);
  }
  if (hasIsolatedScanRootOptions(options)) {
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

/**
 * 按 Desktop 当前内置 Agent 平台及用户覆盖配置解析受控白名单扫描目录：
 * - 严格按内置平台 ID 过滤，绝不将 SQLite 中的自定义 Agent 混标为 `builtin-agent`；
 * - 忽略指向文件系统根目录或用户 `HOME`（及其祖先）的异常覆盖，防止触发全盘递归；
 * - 对 CodeBuddy 等存在根外侧边 MCP 文件（如默认 `~/.codebuddy.json`）的平台补充受控外部 MCP 路径，
 *   交由 Core 执行非递归同级前缀扫描（绝不递归扫描用户主目录）。
 *
 * @param options - 可选平台列表、根目录覆盖与主目录（供测试隔离注入）
 * @returns 内置 Agent 白名单扫描根目录列表
 * @throws {Error} 除数据库未初始化外的意外底层存储错误
 */
export function resolveDesktopAgentScanRoots(
  options: ResolveDesktopAgentScanRootsOptions = {},
): AgentLegacyScanRootInput[] {
  const candidatePlatforms = resolveCandidateBuiltinPlatforms(options);
  const platforms = candidatePlatforms.filter((platform) =>
    BUILTIN_AGENT_PLATFORM_IDS.has(platform.id),
  );
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const environment = options.environment ?? process.env;
  const targetPlatform = options.targetPlatform ?? process.platform;
  const roots: AgentLegacyScanRootInput[] = [];

  for (const platform of platforms) {
    const resolvedRoot = resolveBuiltinPlatformRootDir(
      platform,
      options,
      homeDir,
      environment,
      targetPlatform,
    );
    if (
      isFilesystemRoot(resolvedRoot) ||
      isHomeOrAncestorPath(resolvedRoot, homeDir)
    ) {
      continue;
    }

    const override = readOptionalBuiltinAgentOverride(
      platform.id,
      options.overrideLookup,
    );
    const hasRootOverride = Boolean(
      options.rootDirOverrides?.[platform.id]?.trim() ||
        override?.rootPath?.trim(),
    );
    const externalMcpPaths: string[] = [];
    const seenExternalMcpKeys = new Set<string>();
    const addExternalMcpPath = (candidatePath: string): void => {
      const resolvedCandidate = path.resolve(candidatePath);
      if (
        resolvedCandidate === resolvedRoot ||
        resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
      ) {
        return;
      }
      const key = normalizeComparePath(resolvedCandidate);
      if (seenExternalMcpKeys.has(key)) {
        return;
      }
      seenExternalMcpKeys.add(key);
      externalMcpPaths.push(resolvedCandidate);
    };

    const mcpRelative =
      override?.mcpRelativePath?.trim() ||
      getPlatformMcpRelativePath(platform, hasRootOverride);
    if (mcpRelative) {
      addExternalMcpPath(path.resolve(resolvedRoot, mcpRelative));
    } else if (
      platform.resolvedMcpPath &&
      path.isAbsolute(platform.resolvedMcpPath)
    ) {
      addExternalMcpPath(platform.resolvedMcpPath);
    }

    if (platform.id === CODEBUDDY_PLATFORM_ID) {
      let effectiveRootOverride: string | undefined;
      if (hasRootOverride) {
        effectiveRootOverride = resolvedRoot;
      }
      const rootConfigured = isPlatformRootConfigured(platform, resolvedRoot, {
        rootOverride: effectiveRootOverride,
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
        addExternalMcpPath(candidatePath);
      }
    }

    const item: AgentLegacyScanRootInput = {
      agentId: platform.id,
      rootPath: resolvedRoot,
    };
    if (externalMcpPaths.length > 0) {
      item.externalMcpPaths = externalMcpPaths;
    }
    roots.push(item);
  }

  return roots;
}

/**
 * 桌面主进程只读预览历史 `*.prompthub-*` 残留文件，并在主进程内部缓存不可变快照返回 `previewId`：
 * - 默认仅扫描内置 Agent 平台目录与显式项目目录；
 * - 返回的快照对象为独立深拷贝，调用方修改返回体绝不影响主进程缓存的权威快照。
 *
 * @param options - 预览扫描选项
 * @returns 带 `previewId` 与 `expiresAt` 的四态分类只读预览清单与统计汇总
 * @throws {Error} 传入非法项目目录（如 `HOME`）或越界扫描上限时抛出异常
 */
export async function previewDesktopLegacyPromptHubArtifacts(
  options: PreviewDesktopLegacyArtifactsOptions = {},
): Promise<DesktopLegacyArtifactPreviewResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const agentRoots =
    options.agentRoots ??
    resolveDesktopAgentScanRoots({
      homeDir: options.homeDir,
      environment: options.environment,
      targetPlatform: options.targetPlatform,
      overrideLookup: options.overrideLookup,
    });
  const preview = await previewLegacyPromptHubArtifacts({
    agentRoots,
    projectDirs: options.projectDirs,
    homeDir: options.homeDir,
    environment: options.environment,
    targetPlatform: options.targetPlatform,
    staleTempAgeMs: options.staleTempAgeMs,
    maxDepth: options.maxDepth,
    maxEntries: options.maxEntries,
    now,
  });

  const scope = collectAllowedScanScope(agentRoots, options.projectDirs);
  const previewId = randomUUID();
  const expiresAtMs = nowMs + PREVIEW_SNAPSHOT_TTL_MS;
  prunePreviewCache(nowMs);
  previewSnapshotCache.set(previewId, {
    previewId,
    expiresAtMs,
    preview: clonePreviewSnapshot(preview),
    allowedScanRoots: [...scope.allowedScanRoots],
    allowedExternalMcpPaths: [...scope.allowedExternalMcpPaths],
    staleTempAgeMs: options.staleTempAgeMs ?? DEFAULT_STALE_TEMP_AGE_MS,
  });

  return {
    ...clonePreviewSnapshot(preview),
    previewId,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * 桌面主进程显式执行历史残留迁移/清理计划：
 * - 优先按 `previewId` 从主进程不可变快照缓存取出原始清单与权威白名单，彻底杜绝渲染层/IPC 篡改路径、摘要或阈值；
 * - 自动绑定 `<userData>/agent-config-backups` 集中备份仓库并透传独立可信白名单至 Core 执行层。
 *
 * @param options - 用户数据目录、`previewId`（或直接预览对象）、勾选条目 ID、可选加密器与 `dryRun` 开关
 * @returns 逐条执行回执与汇总统计
 * @throws {Error} 预览快照不存在/已过期、白名单缺失或路径非法时抛出异常
 */
export async function executeDesktopLegacyPromptHubArtifactPlan(
  options: ExecuteDesktopLegacyArtifactsOptions,
): Promise<ExecuteLegacyPromptHubArtifactPlanResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const backupRoot = path.join(
    path.resolve(options.userDataPath),
    AGENT_CONFIG_BACKUPS_DIR_NAME,
  );
  const selectedIds = options.selectedEntryIds ?? options.selectedItemIds;

  if (options.previewId !== undefined) {
    const cached = previewSnapshotCache.get(options.previewId);
    if (!cached) {
      throw new Error(ERR_DESKTOP_LEGACY_PREVIEW_NOT_FOUND);
    }
    if (nowMs > cached.expiresAtMs) {
      previewSnapshotCache.delete(options.previewId);
      throw new Error(ERR_DESKTOP_LEGACY_PREVIEW_EXPIRED);
    }
    return executeLegacyPromptHubArtifactPlan({
      preview: cached.preview,
      backupRoot,
      selectedEntryIds: selectedIds,
      allowedScanRoots: cached.allowedScanRoots,
      allowedExternalMcpPaths: cached.allowedExternalMcpPaths,
      migrationBackupMode: options.migrationBackupMode,
      encryption: options.encryption,
      staleTempAgeMs: options.staleTempAgeMs ?? cached.staleTempAgeMs,
      dryRun: options.dryRun,
      now,
    });
  }

  if (!options.preview) {
    throw new Error(ERR_DESKTOP_LEGACY_PREVIEW_NOT_FOUND);
  }

  let allowedScanRoots = options.allowedScanRoots;
  let allowedExternalMcpPaths = options.allowedExternalMcpPaths;
  if (allowedScanRoots === undefined) {
    const resolvedAgentRoots =
      options.agentRoots ?? resolveDesktopAgentScanRoots();
    const scope = collectAllowedScanScope(
      resolvedAgentRoots,
      options.projectDirs,
    );
    allowedScanRoots = scope.allowedScanRoots;
    if (allowedExternalMcpPaths === undefined) {
      allowedExternalMcpPaths = scope.allowedExternalMcpPaths;
    }
  }

  return executeLegacyPromptHubArtifactPlan({
    preview: options.preview,
    backupRoot,
    selectedEntryIds: selectedIds,
    allowedScanRoots,
    allowedExternalMcpPaths,
    migrationBackupMode: options.migrationBackupMode,
    encryption: options.encryption,
    staleTempAgeMs: options.staleTempAgeMs,
    dryRun: options.dryRun,
    now,
  });
}
