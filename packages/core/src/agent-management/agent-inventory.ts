import fs from "fs/promises";
import os from "os";
import path from "path";

import type {
  SkillPlatform,
  SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import { getPlatformMcpRelativePath } from "@prompthub/shared/constants/platforms";
import {
  discoverCodebuddyMcpConfigPath,
  resolveTraeMcpConfigPath,
} from "../mcp-trae-jsonc";
import {
  getDefaultPlatformGlobalRulePath,
  hasUnsafeEnvironmentRootSymlink,
  isPlatformRootConfigured,
  resolveDevecoConfigDir,
  resolveEnvironmentMcpFilePath,
  resolveMiniMaxCodeDataDir,
  resolvePlatformEnvironmentRootDir,
  resolvePlatformGlobalRuleFileName,
  resolvePiDesktopAgentsDir,
  resolveStepCodeConfigDir,
  resolveVibeHomeDir,
} from "../platform-paths";
import { DEVECO_PLATFORM_ID } from "../deveco-config-dir";
import { MINIMAX_CODE_PLATFORM_ID } from "../minimax-data-dir";
import { PI_DESKTOP_PLATFORM_ID } from "../pi-desktop-paths";
import { STEPCODE_PLATFORM_ID } from "../stepcode-paths";
import { VIBE_PLATFORM_ID } from "../vibe-home-dir";
import type {
  AgentPlatformDetectionRecord,
  BuiltinAgentOverrideConfig,
  CustomAgentConfig,
  ManagedAgentFilter,
  ManagedAgentSummary,
} from "@prompthub/shared/types";

import { buildManagedAgents, filterManagedAgents } from "./agent-query";
import type { AgentManagementSettings } from "./agent-settings-repository";

export interface CliManagedAgent extends ManagedAgentSummary {
  enabled: boolean;
}

export interface AgentInventoryOptions {
  filter?: ManagedAgentFilter;
  includeDisabled?: boolean;
  search?: string;
  environment?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  pathExists?: (candidate: string) => Promise<boolean>;
}

function osKey(platform: NodeJS.Platform): SkillPlatformOsKey {
  if (platform === "darwin" || platform === "win32") return platform;
  return "linux";
}

const HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;

/**
 * 按目标平台解析用户主目录：`win32` 优先读取 `USERPROFILE` 再回退 `HOME` 与 `os.homedir()`，
 * POSIX 平台优先读取 `HOME` 再回退 `USERPROFILE` 与 `os.homedir()`。
 *
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 用户主目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveInventoryHomeDir(
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform,
): string {
  if (targetPlatform === "win32") {
    return (
      environment.USERPROFILE?.trim() ||
      environment.HOME?.trim() ||
      os.homedir()
    );
  }
  return (
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    os.homedir()
  );
}

function expandRootTemplate(
  template: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const home = resolveInventoryHomeDir(environment, targetPlatform);
  const expandedHome = template.replace(HOME_PREFIX_PATTERN, () => home);
  if (targetPlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    environment.APPDATA?.trim() || path.win32.join(home, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    path.win32.join(home, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => home)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
}

/**
 * 按目标平台返回对应的 Node 路径实现，确保跨平台解析时不混入宿主分隔符。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns `path.win32` 或 `path.posix`
 * @throws {never} 本函数不主动抛出异常
 */
function getTargetPlatformPathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 判断目标平台与当前宿主进程是否同属一个路径/文件系统家族（win32 vs POSIX），
 * 避免跨平台契约测试或配置解析误对异构路径执行宿主 `lstat`。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 同属一个文件系统家族时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSameFilesystemFamily(targetPlatform: NodeJS.Platform): boolean {
  if (targetPlatform === process.platform) {
    return true;
  }
  return targetPlatform !== "win32" && process.platform !== "win32";
}

function normalizeEnvironmentRoot(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
  allowRelative: boolean,
  cwd: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string | null {
  if (!value?.trim() || value.includes("\0")) {
    return null;
  }
  const expanded = expandRootTemplate(
    value.trim(),
    environment,
    targetPlatform,
  );
  const pathApi = getTargetPlatformPathApi(targetPlatform);
  if (pathApi.isAbsolute(expanded)) {
    return pathApi.normalize(expanded);
  }
  if (allowRelative) {
    return pathApi.resolve(cwd, expanded);
  }
  return null;
}

async function defaultPathExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

export async function resolveAgentPlatformRoot(
  platform: SkillPlatform,
  override: BuiltinAgentOverrideConfig | undefined,
  options: AgentInventoryOptions = {},
): Promise<string> {
  const environment = options.environment ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const targetPlatform = options.platform ?? process.platform;
  const targetPathApi = getTargetPlatformPathApi(targetPlatform);
  const sameFilesystemFamily = isSameFilesystemFamily(targetPlatform);
  const pathExists = options.pathExists ?? defaultPathExists;
  if (override?.rootPath?.trim()) {
    return targetPathApi.normalize(
      expandRootTemplate(override.rootPath.trim(), environment, targetPlatform),
    );
  }
  if (platform.id === MINIMAX_CODE_PLATFORM_ID) {
    return resolveMiniMaxCodeDataDir({
      targetPlatform,
      environment,
      homeDir: resolveInventoryHomeDir(environment, targetPlatform),
    });
  }
  if (platform.id === VIBE_PLATFORM_ID) {
    return resolveVibeHomeDir({
      targetPlatform,
      environment,
      homeDir: resolveInventoryHomeDir(environment, targetPlatform),
    });
  }
  if (platform.id === DEVECO_PLATFORM_ID) {
    return resolveDevecoConfigDir({
      targetPlatform,
      environment,
      homeDir: resolveInventoryHomeDir(environment, targetPlatform),
    });
  }
  if (platform.id === STEPCODE_PLATFORM_ID) {
    return resolveStepCodeConfigDir({
      targetPlatform,
      environment,
      homeDir: resolveInventoryHomeDir(environment, targetPlatform),
    });
  }
  if (platform.id === PI_DESKTOP_PLATFORM_ID) {
    return resolvePiDesktopAgentsDir({
      targetPlatform,
      environment,
      homeDir: resolveInventoryHomeDir(environment, targetPlatform),
    });
  }

  const platformKey = osKey(targetPlatform);
  const primary = targetPathApi.normalize(
    expandRootTemplate(
      platform.rootDir[platformKey] || platform.rootDir.linux,
      environment,
      targetPlatform,
    ),
  );
  const currentEnvironmentRoot = resolvePlatformEnvironmentRootDir(
    platform,
    targetPlatform,
    environment,
    resolveInventoryHomeDir(environment, targetPlatform),
    cwd,
  );
  if (currentEnvironmentRoot) {
    return currentEnvironmentRoot;
  }
  if (await pathExists(primary)) {
    return primary;
  }

  const legacyEnvironmentRoot = normalizeEnvironmentRoot(
    environment[platform.legacyRootEnvironmentVariable || ""],
    environment,
    false,
    cwd,
    targetPlatform,
  );
  if (
    legacyEnvironmentRoot &&
    (!sameFilesystemFamily ||
      !hasUnsafeEnvironmentRootSymlink(legacyEnvironmentRoot))
  ) {
    return legacyEnvironmentRoot;
  }

  for (const fallback of platform.rootDirFallbacks?.[platformKey] ?? []) {
    const candidate = targetPathApi.normalize(
      expandRootTemplate(fallback, environment, targetPlatform),
    );
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return primary;
}

export function customAgentToPlatform(agent: CustomAgentConfig): SkillPlatform {
  return {
    id: agent.id,
    name: agent.name,
    icon: "Bot",
    rootDir: {
      darwin: agent.rootPath,
      win32: agent.rootPath,
      linux: agent.rootPath,
    },
    skillsRelativePath: agent.skillsRelativePath || "skills",
    mcpRelativePath: agent.mcpRelativePath,
    pluginsRelativePath: agent.pluginsRelativePath,
    agentsRelativePath: agent.agentsRelativePath,
    commandsRelativePath: agent.commandsRelativePath,
    globalRuleFile: agent.rulesRelativePath,
    configFiles: agent.configRelativePaths || [],
    isCustom: true,
    isConfigured: true,
  };
}

function isConfiguredOverride(
  override: BuiltinAgentOverrideConfig | undefined,
): boolean {
  return Boolean(override && Object.keys(override).length > 0);
}

export async function buildCliManagedAgentInventory(
  builtinPlatforms: SkillPlatform[],
  settings: AgentManagementSettings,
  options: AgentInventoryOptions = {},
): Promise<CliManagedAgent[]> {
  const pathExists = options.pathExists ?? defaultPathExists;
  const customPlatforms = settings.customAgents.map(customAgentToPlatform);
  const allPlatforms = [...builtinPlatforms, ...customPlatforms];
  const resolved = await Promise.all(
    allPlatforms.map(async (platform) => {
      const override = platform.isCustom
        ? undefined
        : settings.builtinAgentOverrides[platform.id];
      const root = await resolveAgentPlatformRoot(platform, override, options);
      const targetPlatform = options.platform ?? process.platform;
      const targetPathApi = getTargetPlatformPathApi(targetPlatform);
      const environment = options.environment ?? process.env;
      const homeDir = resolveInventoryHomeDir(environment, targetPlatform);
      const rootConfigured = isPlatformRootConfigured(platform, root, {
        rootOverride: override?.rootPath,
        environment,
        targetPlatform,
        homeDir,
      });
      const platformOsKey = osKey(targetPlatform);
      let resolvedMcpPath: string | undefined;
      if (platform.mcpSupported !== false && !override?.mcpRelativePath?.trim()) {
        const environmentMcpPath = resolveEnvironmentMcpFilePath(
          platform,
          environment,
          homeDir,
          targetPlatform,
        );
        if (environmentMcpPath) {
          resolvedMcpPath = environmentMcpPath;
        } else if (platform.id === "codebuddy") {
          resolvedMcpPath = discoverCodebuddyMcpConfigPath(
            root,
            homeDir,
            environment,
            rootConfigured,
            targetPlatform,
          );
        } else if (
          (platform.id === "trae" || platform.id === "trae-cn") &&
          !rootConfigured
        ) {
          resolvedMcpPath = resolveTraeMcpConfigPath(
            platform.id,
            homeDir,
            targetPlatform,
            environment,
          );
        }
      }
      let resolvedGlobalRulePath: string | undefined;
      if (!override?.rulesRelativePath?.trim() && platform.globalRuleFile) {
        const allowSplitRuleRoot =
          !override?.rootPath?.trim() || platform.id === PI_DESKTOP_PLATFORM_ID;
        if (
          allowSplitRuleRoot &&
          (platform.globalRuleRootDirByOs?.[platformOsKey]?.trim() ||
            platform.id === STEPCODE_PLATFORM_ID)
        ) {
          const splitRulePath = getDefaultPlatformGlobalRulePath(
            platform,
            targetPlatform,
            environment,
            homeDir,
            override?.rootPath,
            override?.rulesRelativePath,
          );
          if (splitRulePath) {
            resolvedGlobalRulePath = splitRulePath;
          }
        } else if (
          platform.globalRuleSettingsContextFile ||
          (platform.globalRuleFallbackFiles &&
            platform.globalRuleFallbackFiles.length > 0)
        ) {
          const ruleFileName = resolvePlatformGlobalRuleFileName(root, platform);
          if (ruleFileName) {
            resolvedGlobalRulePath = targetPathApi.join(root, ruleFileName);
          }
        }
      }
      return {
        ...platform,
        resolvedRootPath: root,
        resolvedMcpPath,
        resolvedGlobalRulePath,
        mcpRelativePath: getPlatformMcpRelativePath(
          platform,
          rootConfigured,
          platformOsKey,
        ),
        isConfigured:
          platform.isCustom ||
          platform.isConfigured ||
          isConfiguredOverride(override),
        root,
        detected: await pathExists(root),
      };
    }),
  );
  const detectedPlatformIds = resolved
    .filter((entry) => entry.detected)
    .map((entry) => entry.id);
  const detectionRecords: Record<string, AgentPlatformDetectionRecord> = {};
  for (const entry of resolved) {
    let installState: AgentPlatformDetectionRecord["installState"] =
      "not-installed";
    if (entry.detected) {
      installState = "installed";
    }
    detectionRecords[entry.id] = {
      platformId: entry.id,
      installState,
      rootDirExists: entry.detected,
    };
  }
  const effectiveOverrides = Object.fromEntries(
    resolved
      .filter((entry) => !entry.isCustom)
      .map((entry) => {
        const userOverride = settings.builtinAgentOverrides[entry.id];
        let mcpRelativePath: string | undefined;
        if (entry.mcpSupported !== false) {
          mcpRelativePath = userOverride?.mcpRelativePath;
          if (!mcpRelativePath && !entry.resolvedMcpPath) {
            mcpRelativePath = entry.mcpRelativePath;
          }
        }
        return [
          entry.id,
          {
            ...userOverride,
            rootPath: entry.root,
            mcpRelativePath,
          },
        ];
      }),
  );
  const customEnabled = new Map(
    settings.customAgents.map((agent) => [agent.id, agent.enabled !== false]),
  );
  const disabled = new Set(settings.disabledPlatformIds);
  const agents = buildManagedAgents({
    platforms: resolved,
    detectedPlatformIds,
    detectionRecords,
    pinnedPlatformIds: [],
    builtinOverrides: effectiveOverrides,
    agentIdentityPreferences: settings.agentIdentityPreferences,
    osKey: osKey(options.platform ?? process.platform),
  }).map(
    (agent): CliManagedAgent => ({
      ...agent,
      enabled: agent.isCustom
        ? (customEnabled.get(agent.id) ?? true) && !disabled.has(agent.id)
        : !disabled.has(agent.id),
    }),
  );
  const visible = options.includeDisabled
    ? agents
    : agents.filter((agent) => agent.enabled);
  return filterManagedAgents(
    visible,
    options.search ?? "",
    options.filter ?? "all",
  ) as CliManagedAgent[];
}
