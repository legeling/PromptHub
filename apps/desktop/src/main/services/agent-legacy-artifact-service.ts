import os from "node:os";
import path from "node:path";

import {
  executeLegacyPromptHubArtifactPlan,
  previewLegacyPromptHubArtifacts,
  type AgentConfigEncryption,
  type AgentLegacyScanRootInput,
  type ExecuteLegacyPromptHubArtifactPlanResult,
  type LegacyPromptHubArtifactPreviewResult,
} from "@prompthub/core";
import {
  getPlatformMcpRelativePath,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";

import { SkillInstaller } from "./skill-installer";
import {
  getBuiltinAgentOverride,
  getPlatformRootDir,
} from "./skill-installer-utils";

const AGENT_CONFIG_BACKUPS_DIR_NAME = "agent-config-backups";

export interface ResolveDesktopAgentScanRootsOptions {
  platforms?: SkillPlatform[];
  rootDirOverrides?: Record<string, string>;
  homeDir?: string;
}

export interface PreviewDesktopLegacyArtifactsOptions {
  agentRoots?: AgentLegacyScanRootInput[];
  projectDirs?: string[];
  staleTempAgeMs?: number;
  maxDepth?: number;
  maxEntries?: number;
  now?: Date;
}

export interface ExecuteDesktopLegacyArtifactsOptions {
  userDataPath: string;
  preview: LegacyPromptHubArtifactPreviewResult;
  selectedEntryIds?: string[];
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

/**
 * 按 Desktop 当前启用的内置 Agent 平台及用户覆盖配置解析受控白名单扫描目录。
 * 忽略指向文件系统根目录或用户主目录本身的异常覆盖，防止触发全盘递归。
 *
 * @param options - 可选平台列表、根目录覆盖与主目录（供测试隔离注入）
 * @returns 内置 Agent 白名单扫描根目录列表
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveDesktopAgentScanRoots(
  options: ResolveDesktopAgentScanRootsOptions = {},
): AgentLegacyScanRootInput[] {
  const platforms = options.platforms ?? SkillInstaller.getSupportedPlatforms();
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const roots: AgentLegacyScanRootInput[] = [];

  for (const platform of platforms) {
    const rawRoot = getPlatformRootDir(platform, options.rootDirOverrides);
    const resolvedRoot = path.resolve(rawRoot);
    if (isFilesystemRoot(resolvedRoot) || resolvedRoot === homeDir) {
      continue;
    }

    const override = getBuiltinAgentOverride(platform.id);
    const hasRootOverride = Boolean(
      options.rootDirOverrides?.[platform.id] ?? override?.rootPath,
    );
    const externalMcpPaths: string[] = [];
    const mcpRelative =
      override?.mcpRelativePath?.trim() ||
      getPlatformMcpRelativePath(platform, hasRootOverride);
    if (mcpRelative) {
      const resolvedMcp = path.resolve(resolvedRoot, mcpRelative);
      if (
        resolvedMcp !== resolvedRoot &&
        !resolvedMcp.startsWith(`${resolvedRoot}${path.sep}`)
      ) {
        externalMcpPaths.push(resolvedMcp);
      }
    } else if (
      platform.resolvedMcpPath &&
      path.isAbsolute(platform.resolvedMcpPath)
    ) {
      const resolvedMcp = path.resolve(platform.resolvedMcpPath);
      if (
        resolvedMcp !== resolvedRoot &&
        !resolvedMcp.startsWith(`${resolvedRoot}${path.sep}`)
      ) {
        externalMcpPaths.push(resolvedMcp);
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
 * 桌面主进程只读预览历史 `*.prompthub-*` 残留文件（默认仅扫描受控内置 Agent 平台目录与显式项目目录）。
 *
 * @param options - 预览扫描选项
 * @returns 四态分类只读预览清单与统计汇总
 * @throws {Error} 传入非法项目目录或越界扫描上限时抛出异常
 */
export async function previewDesktopLegacyPromptHubArtifacts(
  options: PreviewDesktopLegacyArtifactsOptions = {},
): Promise<LegacyPromptHubArtifactPreviewResult> {
  const agentRoots = options.agentRoots ?? resolveDesktopAgentScanRoots();
  return previewLegacyPromptHubArtifacts({
    agentRoots,
    projectDirs: options.projectDirs,
    staleTempAgeMs: options.staleTempAgeMs,
    maxDepth: options.maxDepth,
    maxEntries: options.maxEntries,
    now: options.now,
  });
}

/**
 * 桌面主进程显式执行历史残留迁移/清理计划：
 * 自动绑定 `<userData>/agent-config-backups` 集中备份仓库，并强制校验目标文件位于受控白名单目录内。
 *
 * @param options - 用户数据目录、预览快照、勾选条目、可选加密器与 `dryRun` 开关
 * @returns 逐条执行回执与汇总统计
 * @throws {Error} 路径或配置参数非法时抛出异常
 */
export async function executeDesktopLegacyPromptHubArtifactPlan(
  options: ExecuteDesktopLegacyArtifactsOptions,
): Promise<ExecuteLegacyPromptHubArtifactPlanResult> {
  const backupRoot = path.join(
    path.resolve(options.userDataPath),
    AGENT_CONFIG_BACKUPS_DIR_NAME,
  );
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
    selectedEntryIds: options.selectedEntryIds,
    allowedScanRoots,
    allowedExternalMcpPaths,
    migrationBackupMode: options.migrationBackupMode,
    encryption: options.encryption,
    staleTempAgeMs: options.staleTempAgeMs,
    dryRun: options.dryRun,
    now: options.now,
  });
}
