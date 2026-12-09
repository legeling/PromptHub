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
  hasUnsafeEnvironmentRootSymlink,
  isPlatformRootConfigured,
  resolveEnvironmentMcpFilePath,
} from "../platform-paths";
import {
  collectProtectedContextRuleFileNames,
  resolveSettingsContextRuleFileName,
} from "../rules-context-filename";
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

function expandRootTemplate(
  template: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const home = environment.HOME || environment.USERPROFILE || os.homedir();
  const expandedHome = template.replace(HOME_PREFIX_PATTERN, home);
  if (targetPlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    environment.APPDATA?.trim() || path.win32.join(home, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    path.win32.join(home, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, home)
    .replace(/%APPDATA%/gi, appData)
    .replace(/%LOCALAPPDATA%/gi, localAppData);
}

function normalizeEnvironmentRoot(
  value: string | undefined,
  environment: NodeJS.ProcessEnv,
  allowRelative: boolean,
  cwd: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string | null {
  if (!value?.trim() || value.includes("\0")) return null;
  const expanded = expandRootTemplate(
    value.trim(),
    environment,
    targetPlatform,
  );
  let pathApi = path.posix;
  if (targetPlatform === "win32") {
    pathApi = path.win32;
  }
  if (pathApi.isAbsolute(expanded)) return pathApi.normalize(expanded);
  if (allowRelative) {
    return path.resolve(cwd, expanded);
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
  const pathExists = options.pathExists ?? defaultPathExists;
  if (override?.rootPath?.trim()) {
    return path.normalize(
      expandRootTemplate(override.rootPath.trim(), environment, targetPlatform),
    );
  }

  const platformKey = osKey(targetPlatform);
  const primary = path.normalize(
    expandRootTemplate(
      platform.rootDir[platformKey] || platform.rootDir.linux,
      environment,
      targetPlatform,
    ),
  );
  const envRootAllowed =
    Boolean(platform.rootEnvironmentVariable) &&
    (!platform.rootEnvironmentPlatforms ||
      platform.rootEnvironmentPlatforms.includes(platformKey));
  let currentEnvironmentRoot: string | null = null;
  if (envRootAllowed && platform.rootEnvironmentVariable) {
    currentEnvironmentRoot = normalizeEnvironmentRoot(
      environment[platform.rootEnvironmentVariable],
      environment,
      Boolean(platform.environmentRootRelativeToCwd),
      cwd,
      targetPlatform,
    );
  }
  if (currentEnvironmentRoot) {
    const candidate = path.join(
      currentEnvironmentRoot,
      platform.rootEnvironmentSubdirectory ?? "",
    );
    if (!hasUnsafeEnvironmentRootSymlink(candidate)) {
      return candidate;
    }
  }
  if (await pathExists(primary)) return primary;

  const legacyEnvironmentRoot = normalizeEnvironmentRoot(
    environment[platform.legacyRootEnvironmentVariable || ""],
    environment,
    false,
    cwd,
    targetPlatform,
  );
  if (
    legacyEnvironmentRoot &&
    !hasUnsafeEnvironmentRootSymlink(legacyEnvironmentRoot)
  ) {
    return legacyEnvironmentRoot;
  }

  for (const fallback of platform.rootDirFallbacks?.[platformKey] ?? []) {
    const candidate = path.normalize(
      expandRootTemplate(fallback, environment, targetPlatform),
    );
    if (await pathExists(candidate)) return candidate;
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
      const environment = options.environment ?? process.env;
      const homeDir =
        environment.HOME || environment.USERPROFILE || os.homedir();
      const rootConfigured = isPlatformRootConfigured(platform, root, {
        rootOverride: override?.rootPath,
        environment,
        targetPlatform,
        homeDir,
      });
      const platformOsKey = osKey(targetPlatform);
      let resolvedMcpPath: string | undefined;
      if (!override?.mcpRelativePath?.trim()) {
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
      if (
        !override?.rulesRelativePath?.trim() &&
        platform.globalRuleSettingsContextFile &&
        platform.globalRuleFile
      ) {
        const ruleFileName = resolveSettingsContextRuleFileName(
          root,
          platform.globalRuleSettingsContextFile,
          platform.globalRuleFile,
          collectProtectedContextRuleFileNames(platform),
        );
        resolvedGlobalRulePath = path.join(root, ruleFileName);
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
        let mcpRelativePath = userOverride?.mcpRelativePath;
        if (!mcpRelativePath && !entry.resolvedMcpPath) {
          mcpRelativePath = entry.mcpRelativePath;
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
