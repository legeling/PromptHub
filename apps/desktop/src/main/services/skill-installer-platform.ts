import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  SKILL_PLATFORMS,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";
import {
  detectNonDarwinTraeInstall,
  enrichBuiltinPlatformPaths,
} from "./trae-codebuddy-platform-helpers";
import {
  defaultParseBinaryPlistBundleId,
  extractDetectedPlatformIds,
  hasSubstantiveLegacySkillsDirectory,
  inspectAgentRootDirectory,
  readMacBundleIdentifier,
  verifyDshExecutableIdentity,
  verifyGooseExecutableIdentity,
  type AgentDirectoryEntry,
  type ExecutableProbeOutput,
} from "./agent-platform-detection-helpers";
import {
  fileExists,
  getSkillsDirAccessor,
  initSkillsDir,
} from "./skill-installer-internal";
import { saveContentToLocalRepo } from "./skill-installer-repo";
import {
  getPlatformSkillsDir,
  getPlatformRootDir,
  getBuiltinAgentOverride,
  getConfiguredBuiltinAgentPlatformIds,
  getCustomAgentPlatforms,
  validateMCPConfig,
} from "./skill-installer-utils";
import { createNativeCommandRunner } from "./native-command";
import { discoverClaudeDesktopAccountRoots } from "./claude-desktop-skill-platform";
import {
  ALMA_PLATFORM_ID,
  detectAlmaInstallState,
} from "./alma-platform-detection";
import {
  CRUSH_PLATFORM_ID,
  detectCrushInstallState,
} from "./crush-platform-detection";
import { createSkillPlatformService } from "@prompthub/core/skills/platform-service";
import {
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
} from "@prompthub/core/platform-paths";
export {
  parsePlatformActivationState,
  PLATFORM_ACTIVATION_STATE_FILE,
  MAX_PLATFORM_ACTIVATION_RECORDS,
} from "@prompthub/core/skills/platform-service";
export type {
  PlatformActivationRecord,
  PlatformActivationMap,
} from "@prompthub/core/skills/platform-service";
// ==================== Config path resolution ====================

function getPlatformConfigPath(platform: "claude" | "cursor"): string {
  const homeDir = os.homedir();
  if (platform === "claude") {
    switch (process.platform) {
      case "darwin":
        return path.join(
          homeDir,
          "Library/Application Support/Claude/claude_desktop_config.json",
        );
      case "win32":
        return path.join(
          homeDir,
          "AppData/Roaming/Claude/claude_desktop_config.json",
        );
      default:
        return path.join(homeDir, ".config/claude/claude_desktop_config.json");
    }
  }
  // cursor uses the same path on all platforms
  return path.join(homeDir, ".cursor/mcp.json");
}

// ==================== Config file locking ====================

/**
 * Per-path mutex to prevent concurrent config file read-modify-write races.
 */
const configLocks = new Map<string, Promise<void>>();

async function withConfigLock<T>(
  configPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  // Wait for any pending operation on this config file
  const pending = configLocks.get(configPath) ?? Promise.resolve();
  let release: () => void;
  const lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  configLocks.set(configPath, lock);
  await pending;
  try {
    return await fn();
  } finally {
    release!();
    if (configLocks.get(configPath) === lock) {
      configLocks.delete(configPath);
    }
  }
}

// ==================== MCP platform install/uninstall ====================

export async function installToPlatform(
  platform: "claude" | "cursor",
  name: string,
  mcpConfig: unknown,
): Promise<void> {
  if (platform !== "claude" && platform !== "cursor") {
    throw new Error(`Unsupported platform: ${platform}`);
  }
  // Runtime validation of MCP config structure before writing to platform config
  validateMCPConfig(mcpConfig, name);

  const configPath = getPlatformConfigPath(platform);

  return withConfigLock(configPath, async () => {
    if (!(await fileExists(configPath))) {
      // If file doesn't exist, create a basic one
      const dir = path.dirname(configPath);
      await fs.mkdir(dir, { recursive: true });
      const initialConfig = { mcpServers: {} };
      await fs.writeFile(configPath, JSON.stringify(initialConfig, null, 2));
    }

    try {
      const content = await fs.readFile(configPath, "utf-8");
      // Safe: JSON.parse returns `any`; narrowed to Record for property access
      const config = JSON.parse(content) as Record<string, unknown>;

      // Handle different key variations
      if (!config.mcpServers && !config.mcp_servers && !config.servers) {
        config.mcpServers = {};
      }

      const serversKey = config.mcpServers
        ? "mcpServers"
        : config.mcp_servers
          ? "mcp_servers"
          : "servers";

      // Merge config
      // mcpConfig is expected to be { servers: { name: config } }
      // Safe: mcpConfig is validated by validateMCPConfig before reaching here
      const configObj = mcpConfig as Record<string, unknown>;
      const sourceServers =
        configObj.servers && typeof configObj.servers === "object"
          ? // Safe: guarded by typeof check above
            (configObj.servers as Record<string, unknown>)
          : { [name]: mcpConfig };
      const sourceServerEntries = Object.entries(sourceServers);
      if (
        sourceServerEntries.length !== 1 ||
        sourceServerEntries[0][0] !== name
      ) {
        throw new Error(
          "MCP config must contain exactly one server entry matching the skill name",
        );
      }
      await fs.copyFile(configPath, `${configPath}.bak`);
      config[serversKey] = {
        // Safe: config[serversKey] is initialized above if missing
        ...(config[serversKey] as Record<string, unknown>),
        [name]: sourceServerEntries[0][1],
      };

      await fs.writeFile(configPath, JSON.stringify(config, null, 2));
      console.log(`Successfully installed skill ${name} to ${platform}`);
    } catch (error) {
      console.error(`Failed to install to ${platform}:`, error);
      throw error;
    }
  });
}

export async function uninstallFromPlatform(
  platform: "claude" | "cursor",
  name: string,
): Promise<void> {
  const configPath = getPlatformConfigPath(platform);

  return withConfigLock(configPath, async () => {
    if (!(await fileExists(configPath))) return;

    try {
      const content = await fs.readFile(configPath, "utf-8");
      const config = JSON.parse(content);

      const serversKey = config.mcpServers
        ? "mcpServers"
        : config.mcp_servers
          ? "mcp_servers"
          : "servers";

      if (config[serversKey] && config[serversKey][name]) {
        delete config[serversKey][name];
        await fs.writeFile(configPath, JSON.stringify(config, null, 2));
        console.log(`Successfully uninstalled skill ${name} from ${platform}`);
      }
    } catch (e) {
      console.error(`Failed to uninstall from ${platform}:`, e);
      throw e;
    }
  });
}

export async function getPlatformStatus(
  name: string,
): Promise<Record<string, boolean>> {
  const status: Record<string, boolean> = { claude: false, cursor: false };

  const check = async (platform: "claude" | "cursor"): Promise<void> => {
    const configPath = getPlatformConfigPath(platform);
    if (!(await fileExists(configPath))) return;
    try {
      const content = await fs.readFile(configPath, "utf-8");
      const config = JSON.parse(content);
      const servers =
        config.mcpServers || config.mcp_servers || config.servers || {};
      if (servers[name]) status[platform] = true;
    } catch (e) {
      console.error("Failed to read platform config:", e);
    }
  };

  await check("claude");
  await check("cursor");

  return status;
}

/**
 * Get list of supported platforms.
 */
export function getSupportedPlatforms(): SkillPlatform[] {
  const configuredBuiltinIds = new Set(getConfiguredBuiltinAgentPlatformIds());
  const builtinPlatforms = SKILL_PLATFORMS.map((platform) => {
    let basePlatform = platform;
    if (configuredBuiltinIds.has(platform.id)) {
      basePlatform = { ...platform, isConfigured: true };
    }
    const needsEnrichment =
      platform.id === "claude" ||
      platform.id === "codebuddy" ||
      platform.id === "trae" ||
      platform.id === "trae-cn" ||
      Boolean(platform.mcpPathEnvironmentVariable);
    if (!needsEnrichment) {
      return basePlatform;
    }
    const root = getPlatformRootDir(basePlatform);
    return enrichBuiltinPlatformPaths(
      basePlatform,
      root,
      getBuiltinAgentOverride(platform.id)?.rootPath,
    );
  });

  return [...builtinPlatforms, ...getCustomAgentPlatforms()];
}

/**
 * Detect which AI tools are installed on the system.
 */
export interface DetectInstalledPlatformsOptions {
  pathExists?: (candidate: string) => Promise<boolean>;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
  resolveExecutable?: (candidate: string) => Promise<string | null>;
  runExecutable?: (
    executable: string,
    args: string[],
  ) => Promise<ExecutableProbeOutput>;
  verifyExecutableIdentity?: (
    platformId: string,
    executable: string,
  ) => Promise<boolean>;
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist?: (plistPath: string) => Promise<string | null>;
  targetPlatform?: NodeJS.Platform;
}

/**
 * 构造单条平台分层探测结果记录。
 *
 * @param platformId - 平台 ID
 * @param installState - 安装态分层
 * @param rootDirExists - 宿主机配置根目录是否真实存在
 * @returns 分层探测记录
 * @throws {never} 本函数不主动抛出异常
 */
function buildDetectionRecord(
  platformId: string,
  installState: AgentPlatformDetectionRecord["installState"],
  rootDirExists: boolean,
): AgentPlatformDetectionRecord {
  return { platformId, installState, rootDirExists };
}

const CLAUDE_DESKTOP_PLATFORM_ID = "claude-desktop";
const CLAUDE_DESKTOP_CONFIG_FILE = "claude_desktop_config.json";
const ZED_PLATFORM_ID = "zed";
const ZED_SETTINGS_FILE = "settings.json";
const GROK_APP_PLATFORM_ID = "grok-app";
const GROK_APP_CONFIG_FILES = ["config.toml", "AGENTS.md"] as const;
const GOOSE_PLATFORM_ID = "goose";
const GOOSE_CONFIG_FILES = ["config.yaml", ".goosehints"] as const;
const DEVIN_PLATFORM_ID = "devin";
const DEVIN_CONFIG_FILES = [
  "config.json",
  "mcp_config.json",
  "AGENTS.md",
  "AGENT.md",
] as const;
const DROID_PLATFORM_ID = "droid";
const DROID_CONFIG_FILES = ["settings.json", "mcp.json", "AGENTS.md"] as const;

/**
 * 精准探测 Factory Droid CLI 安装状态，防止空配置目录与符号链接误报：
 * 1. 若解析后的配置根目录（含经软链校验的 `$FACTORY_HOME_OVERRIDE/.factory`）及祖先无符号链接，
 *    且存在非软链常规文件 `settings.json` / `mcp.json` / `AGENTS.md`，
 *    或存在非软链 `skills/` 目录且含至少一个实质 `SKILL.md` 子目录，判定为 `installed`；
 * 2. 若以上均不满足但 `droid` CLI 可解析，判定为 `cli-only`；
 * 3. 空目录、空 `skills/` 与符号链接均返回 `not-installed`。
 *
 * @param platform - Droid 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - CLI 可执行文件解析依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
async function detectDroidInstallState(
  platform: SkillPlatform,
  rootDir: string,
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
  probeOpts: {
    resolveExecutable: (candidate: string) => Promise<string | null>;
  },
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (rootSafe) {
    for (const fileName of DROID_CONFIG_FILES) {
      const candidatePath = path.join(resolvedRoot, fileName);
      if (await inspectOpts.pathExists(candidatePath)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(candidatePath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable config file.
        }
      }
    }

    const skillsDir = path.join(resolvedRoot, platform.skillsRelativePath);
    let skillsDirSafe = inspectOpts.customPathExistsInjected;
    if (!skillsDirSafe) {
      try {
        const skillsStat = await fs.lstat(skillsDir);
        skillsDirSafe = !skillsStat.isSymbolicLink() && skillsStat.isDirectory();
      } catch {
        skillsDirSafe = false;
      }
    }
    if (
      skillsDirSafe &&
      (await hasSubstantiveLegacySkillsDirectory(skillsDir, inspectOpts))
    ) {
      return "installed";
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    if (await probeOpts.resolveExecutable(candidate)) {
      return "cli-only";
    }
  }

  return "not-installed";
}

/**
 * 精准探测 Devin CLI 安装状态，防止空配置目录与符号链接误报：
 * 1. 若解析后的配置根目录（含 Linux 下经软链校验的 `$XDG_CONFIG_HOME/devin`）及祖先无符号链接，
 *    且存在非软链常规文件 `config.json` / `mcp_config.json` / `AGENTS.md` / `AGENT.md`，
 *    或存在非软链 `skills/` 目录且含至少一个实质 `SKILL.md` 子目录，判定为 `installed`；
 * 2. 若以上均不满足但 `devin` CLI 可解析，判定为 `cli-only`；
 * 3. 空目录、空 `skills/` 与符号链接均返回 `not-installed`。
 *
 * @param platform - Devin 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - CLI 可执行文件解析依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
async function detectDevinInstallState(
  platform: SkillPlatform,
  rootDir: string,
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
  probeOpts: {
    resolveExecutable: (candidate: string) => Promise<string | null>;
  },
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (rootSafe) {
    for (const fileName of DEVIN_CONFIG_FILES) {
      const candidatePath = path.join(resolvedRoot, fileName);
      if (await inspectOpts.pathExists(candidatePath)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(candidatePath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable config file.
        }
      }
    }

    const skillsDir = path.join(resolvedRoot, platform.skillsRelativePath);
    let skillsDirSafe = inspectOpts.customPathExistsInjected;
    if (!skillsDirSafe) {
      try {
        const skillsStat = await fs.lstat(skillsDir);
        skillsDirSafe = !skillsStat.isSymbolicLink() && skillsStat.isDirectory();
      } catch {
        skillsDirSafe = false;
      }
    }
    if (
      skillsDirSafe &&
      (await hasSubstantiveLegacySkillsDirectory(skillsDir, inspectOpts))
    ) {
      return "installed";
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    if (await probeOpts.resolveExecutable(candidate)) {
      return "cli-only";
    }
  }

  return "not-installed";
}

/**
 * 精准探测 Block Goose 安装状态，防止空目录、符号链接与 Go `pressly/goose` SQL 迁移工具误报：
 * 1. macOS 核验 `com.electron.goose` `.app` Bundle ID；非 macOS 核验 `launchPaths` 非软链可执行文件；
 * 2. 任一系统若解析后的配置根目录（含 Linux 下经软链校验的 `$XDG_CONFIG_HOME/goose`）无祖先/末级软链，
 *    且存在非软链常规文件 `config.yaml` / `.goosehints` 或非软链 `skills/` 含实质 Skill，判定为 `installed`；
 * 3. 若以上均不满足但 PATH 上存在经 `verifyGooseExecutableIdentity` 校验通过的真实 Block Goose CLI，判定为 `cli-only`；
 * 4. 空目录、软链与 Go 数据库迁移工具 `goose` 均返回 `not-installed`。
 *
 * @param platform - Goose 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - Bundle 读取与 CLI 身份校验依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
async function detectGooseInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
  probeOpts: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
    resolveExecutable: (candidate: string) => Promise<string | null>;
    customResolverInjected: boolean;
    runExecutable?: (
      executable: string,
      args: string[],
    ) => Promise<ExecutableProbeOutput>;
    verifyExecutableIdentity?: (
      platformId: string,
      executable: string,
    ) => Promise<boolean>;
  },
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = os.homedir();
  if (activePlatform === "darwin" && platform.macBundleId) {
    const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
      candidate.replace(/^~(?=$|[\\/])/, homeDir),
    );
    for (const appPath of appPaths) {
      const bundleId = await readMacBundleIdentifier(
        appPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId === platform.macBundleId) {
        return "installed";
      }
    }
  } else {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(homeDir, "AppData", "Local");
    for (const candidate of platform.launchPaths?.[osKey] ?? []) {
      const expanded = candidate
        .replace(/^~(?=$|[\\/])/, homeDir)
        .replace(/%LOCALAPPDATA%/gi, localAppData)
        .replace(/%USERPROFILE%/gi, homeDir);
      if (await inspectOpts.pathExists(expanded)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(expanded);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable launch candidate.
        }
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (rootSafe) {
    for (const fileName of GOOSE_CONFIG_FILES) {
      const candidatePath = path.join(resolvedRoot, fileName);
      if (await inspectOpts.pathExists(candidatePath)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(candidatePath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable config file.
        }
      }
    }

    const skillsDir = path.join(resolvedRoot, platform.skillsRelativePath);
    let skillsDirSafe = inspectOpts.customPathExistsInjected;
    if (!skillsDirSafe) {
      try {
        const skillsStat = await fs.lstat(skillsDir);
        skillsDirSafe = !skillsStat.isSymbolicLink() && skillsStat.isDirectory();
      } catch {
        skillsDirSafe = false;
      }
    }
    if (
      skillsDirSafe &&
      (await hasSubstantiveLegacySkillsDirectory(skillsDir, inspectOpts))
    ) {
      return "installed";
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    const resolved = await probeOpts.resolveExecutable(candidate);
    if (!resolved) {
      continue;
    }
    const genuine = await verifyGooseExecutableIdentity(resolved, {
      customResolverInjected: probeOpts.customResolverInjected,
      runExecutable: probeOpts.runExecutable,
      verifyExecutableIdentity: probeOpts.verifyExecutableIdentity,
    });
    if (genuine) {
      return "cli-only";
    }
  }

  return "not-installed";
}

/**
 * 精准探测 Grok App 桌面端安装状态，防止空 `agent-home`、空 `skills/` 与符号链接误报：
 * 1. macOS 核验 `com.grokapp.grok-app` `.app` Bundle ID；非 macOS 核验 `launchPaths` 非软链可执行文件；
 * 2. 任一系统若解析后的 `agent-home` 根目录（含经软链校验的 `$GROK_APP_HOME/agent-home`）无祖先/末级软链，
 *    且存在非软链常规文件 `config.toml` / `AGENTS.md`，或非软链 `skills/` 下含至少一个合法实质 Skill，判定为 `installed`；
 * 3. 空目录、仅含空子目录或命中符号链接均返回 `not-installed`。
 *
 * @param platform - Grok App 平台定义
 * @param rootDir - 解析后的 `agent-home` 根目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - macOS Bundle ID 读取依赖
 * @returns 分层安装态（`installed` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
async function detectGrokAppInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
  probeOpts: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  },
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = os.homedir();
  if (activePlatform === "darwin" && platform.macBundleId) {
    const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
      candidate.replace(/^~(?=$|[\\/])/, homeDir),
    );
    for (const appPath of appPaths) {
      const bundleId = await readMacBundleIdentifier(
        appPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId === platform.macBundleId) {
        return "installed";
      }
    }
  } else {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(homeDir, "AppData", "Local");
    for (const candidate of platform.launchPaths?.[osKey] ?? []) {
      const expanded = candidate
        .replace(/^~(?=$|[\\/])/, homeDir)
        .replace(/%LOCALAPPDATA%/gi, localAppData)
        .replace(/%USERPROFILE%/gi, homeDir);
      if (await inspectOpts.pathExists(expanded)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(expanded);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable launch candidate.
        }
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (!rootSafe) {
    return "not-installed";
  }

  for (const fileName of GROK_APP_CONFIG_FILES) {
    const candidatePath = path.join(resolvedRoot, fileName);
    if (await inspectOpts.pathExists(candidatePath)) {
      if (inspectOpts.customPathExistsInjected) {
        return "installed";
      }
      try {
        const stat = await fs.lstat(candidatePath);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          return "installed";
        }
      } catch {
        // Ignore unreadable config file.
      }
    }
  }

  const skillsDir = path.join(resolvedRoot, platform.skillsRelativePath);
  if (!inspectOpts.customPathExistsInjected) {
    try {
      const skillsStat = await fs.lstat(skillsDir);
      if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) {
        return "not-installed";
      }
    } catch {
      return "not-installed";
    }
  }
  if (await hasSubstantiveLegacySkillsDirectory(skillsDir, inspectOpts)) {
    return "installed";
  }
  return "not-installed";
}

/**
 * 精准探测 Zed 编辑器安装状态，防止空配置目录与符号链接误报：
 * 1. macOS 核验 `dev.zed.Zed` `.app` Bundle ID；非 macOS 核验 `launchPaths` 非软链可执行文件；
 * 2. 任一系统若 `<rootDir>/settings.json` 为非软链常规文件（且 `<rootDir>` 及祖先无软链）判定为 `installed`；
 * 3. 若以上均不满足但真实 `zed` CLI 可解析，则判定为 `cli-only`；否则返回 `not-installed`。
 *
 * @param platform - Zed 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 路径探测依赖
 * @param probeOpts - Bundle 读取与 CLI 解析依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
async function detectZedInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
  },
  probeOpts: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
    resolveExecutable: (candidate: string) => Promise<string | null>;
  },
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = os.homedir();
  if (activePlatform === "darwin" && platform.macBundleId) {
    const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
      candidate.replace(/^~(?=$|[\\/])/, homeDir),
    );
    for (const appPath of appPaths) {
      const bundleId = await readMacBundleIdentifier(
        appPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId === platform.macBundleId) {
        return "installed";
      }
    }
  } else {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(homeDir, "AppData", "Local");
    for (const candidate of platform.launchPaths?.[osKey] ?? []) {
      const expanded = candidate
        .replace(/^~(?=$|[\\/])/, homeDir)
        .replace(/%LOCALAPPDATA%/gi, localAppData)
        .replace(/%USERPROFILE%/gi, homeDir);
      if (await inspectOpts.pathExists(expanded)) {
        if (inspectOpts.customPathExistsInjected) {
          return "installed";
        }
        try {
          const stat = await fs.lstat(expanded);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            return "installed";
          }
        } catch {
          // Ignore unreadable launch candidate.
        }
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (rootSafe) {
    const settingsPath = path.join(resolvedRoot, ZED_SETTINGS_FILE);
    if (await inspectOpts.pathExists(settingsPath)) {
      if (inspectOpts.customPathExistsInjected) {
        return "installed";
      }
      try {
        const stat = await fs.lstat(settingsPath);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          return "installed";
        }
      } catch {
        // Ignore unreadable settings file.
      }
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    if (await probeOpts.resolveExecutable(candidate)) {
      return "cli-only";
    }
  }

  return "not-installed";
}

/**
 * 精准探测非 macOS（Windows / Linux）上的 Claude Desktop 安装状态，防止空目录、符号链接或 Electron 卸载残留缓存目录误报：
 * 满足以下任一真实证据时返回 `true`：
 * 1. `launchPaths` 声明的可执行文件真实存在；
 * 2. `<rootDir>/claude_desktop_config.json` 为非符号链接常规文件（且 `<rootDir>` 及祖先无符号链接）；
 * 3. 存在至少一个已初始化的 Cowork 账号目录（含非软链 `manifest.json` 或 `.claude-plugin/plugin.json`）。
 *
 * @param platform - Claude Desktop 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param osKey - 目标操作系统键
 * @param inspectOpts - 路径存在性探测依赖
 * @returns 具备实质安装证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function detectNonDarwinClaudeDesktopInstall(
  platform: SkillPlatform,
  rootDir: string,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
  },
): Promise<boolean> {
  const launchCandidates = platform.launchPaths?.[osKey] ?? [];
  const homeDir = os.homedir();
  const localAppData =
    process.env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
  for (const candidate of launchCandidates) {
    const expanded = candidate
      .replace(/^~(?=$|[\\/])/, homeDir)
      .replace(/%LOCALAPPDATA%/gi, localAppData)
      .replace(/%USERPROFILE%/gi, homeDir);
    if (await inspectOpts.pathExists(expanded)) {
      if (inspectOpts.customPathExistsInjected) {
        return true;
      }
      try {
        const stat = await fs.lstat(expanded);
        if (!stat.isSymbolicLink() && stat.isFile()) {
          return true;
        }
      } catch {
        // Ignore unreadable launch candidate.
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  if (
    !inspectOpts.customPathExistsInjected &&
    hasUnsafeEnvironmentRootSymlink(resolvedRoot)
  ) {
    return false;
  }

  const configPath = path.join(resolvedRoot, CLAUDE_DESKTOP_CONFIG_FILE);
  if (await inspectOpts.pathExists(configPath)) {
    if (inspectOpts.customPathExistsInjected) {
      return true;
    }
    try {
      const stat = await fs.lstat(configPath);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        return true;
      }
    } catch {
      // Ignore invalid config entry.
    }
  }

  const accounts = await discoverClaudeDesktopAccountRoots(resolvedRoot);
  return accounts.length > 0;
}

const CLI_ONLY_PROBABLE_STANDARD_PLATFORM_IDS: ReadonlySet<string> = new Set([
  "codebuddy",
  "qoder",
  "qoder-cn",
]);
const KIMI_PLATFORM_ID = "kimi";
const KIMI_LEGACY_ROOT_DIR_NAME = ".kimi";
const KIMI_LEGACY_SKILLS_DIR_NAME = "skills";

/**
 * 检查 Kimi CLI 1.x 历史 `~/.kimi/skills` 是否包含至少一个可发现的非软链实质技能：
 * 只要当前生效 Skills 目录与 `~/.kimi/skills` 不同（无论是默认 `~/.kimi-code/skills` 还是自定义新根），
 * 且 `~/.kimi` 与 `~/.kimi/skills` 均非符号链接并包含至少一个含合法非软链 `SKILL.md` 的子目录时返回 `true`；
 * 空目录、普通散文件、空子目录、软链子目录或悬空子链接均返回 `false`。
 *
 * @param activeSkillsDir - 当前解析出的 Kimi Skills 目录
 * @param inspectOpts - 目录检查依赖
 * @returns 旧版 `~/.kimi/skills` 是否包含可发现的实质 Skill
 * @throws {never} 本函数不主动抛出异常
 */
async function hasSubstantiveLegacyKimiSkillsDir(
  activeSkillsDir: string,
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<boolean> {
  const homeDir = os.homedir();
  const legacyRootDir = path.resolve(homeDir, KIMI_LEGACY_ROOT_DIR_NAME);
  const legacySkillsDir = path.join(legacyRootDir, KIMI_LEGACY_SKILLS_DIR_NAME);
  if (path.resolve(activeSkillsDir) === legacySkillsDir) {
    return false;
  }
  if (!inspectOpts.customPathExistsInjected) {
    try {
      const rootStat = await fs.lstat(legacyRootDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return false;
      }
      const skillsStat = await fs.lstat(legacySkillsDir);
      if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return hasSubstantiveLegacySkillsDirectory(legacySkillsDir, inspectOpts);
}

/**
 * 探测全部受支持 AI Agent 平台的分层安装状态（`installed` / `cli-only` / `not-installed`）
 * 与根目录真实存在性，过滤 `dsh` 同名碰撞与仅含卸载残留子目录的空壳目录。
 *
 * @param options - 可选的文件系统、命令解析与平台覆盖注入项
 * @returns 按平台 ID 索引的分层探测记录映射
 * @throws {Error} 当调用方注入的异步探测回调抛出未捕获异常时向上传播
 */
export async function detectInstalledPlatformStates(
  options: DetectInstalledPlatformsOptions = {},
): Promise<Record<string, AgentPlatformDetectionRecord>> {
  const states: Record<string, AgentPlatformDetectionRecord> = {};
  const pathExists = options.pathExists ?? fileExists;
  const customPathExistsInjected = options.pathExists !== undefined;
  const resolveExecutable =
    options.resolveExecutable ?? createNativeCommandRunner().resolve;
  const customResolverInjected = options.resolveExecutable !== undefined;
  const parseBinaryPlist =
    options.parseBinaryPlist ?? defaultParseBinaryPlistBundleId;
  const activePlatform = options.targetPlatform ?? process.platform;
  let osKey: "darwin" | "win32" | "linux" = "linux";
  if (activePlatform === "darwin" || activePlatform === "win32") {
    osKey = activePlatform;
  }

  const inspectOpts = {
    pathExists,
    customPathExistsInjected,
    listDirectoryEntries: options.listDirectoryEntries,
  };

  for (const platform of getSupportedPlatforms()) {
    const rootDir = getPlatformRootDir(platform);

    if (platform.id === "antigravity") {
      // Shared customizations can be created by the CLI; they are not desktop installation evidence.
      const appPaths = (platform.launchPaths?.[osKey] ?? []).map((candidate) =>
        candidate.replace(/^~/, os.homedir()),
      );
      const desktopRuntime = path.resolve(rootDir, "../antigravity");
      const desktopExists = (
        await Promise.all([...appPaths, desktopRuntime].map(pathExists))
      ).some(Boolean);
      const inspection = await inspectAgentRootDirectory(rootDir, inspectOpts);
      let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
      if (desktopExists) {
        state = "installed";
      }
      states[platform.id] = buildDetectionRecord(platform.id, state, inspection.existsAsDirectory);
      continue;
    }

    if (platform.id === ZED_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectZedInstallState(
        platform,
        effectiveRootDir,
        activePlatform,
        osKey,
        inspectOpts,
        {
          readFile: options.readFile,
          readFileBuffer: options.readFileBuffer,
          parseBinaryPlist,
          resolveExecutable,
        },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === GROK_APP_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectGrokAppInstallState(
        platform,
        effectiveRootDir,
        activePlatform,
        osKey,
        inspectOpts,
        {
          readFile: options.readFile,
          readFileBuffer: options.readFileBuffer,
          parseBinaryPlist,
        },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === GOOSE_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectGooseInstallState(
        platform,
        effectiveRootDir,
        activePlatform,
        osKey,
        inspectOpts,
        {
          readFile: options.readFile,
          readFileBuffer: options.readFileBuffer,
          parseBinaryPlist,
          resolveExecutable,
          customResolverInjected,
          runExecutable: options.runExecutable,
          verifyExecutableIdentity: options.verifyExecutableIdentity,
        },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === DEVIN_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectDevinInstallState(
        platform,
        effectiveRootDir,
        inspectOpts,
        { resolveExecutable },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === DROID_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectDroidInstallState(
        platform,
        effectiveRootDir,
        inspectOpts,
        { resolveExecutable },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === ALMA_PLATFORM_ID) {
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !getBuiltinAgentOverride(platform.id)?.rootPath
      ) {
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          os.homedir(),
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectAlmaInstallState(
        platform,
        effectiveRootDir,
        activePlatform,
        osKey,
        inspectOpts,
        {
          readFile: options.readFile,
          readFileBuffer: options.readFileBuffer,
          parseBinaryPlist,
          resolveExecutable,
        },
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.id === CRUSH_PLATFORM_ID) {
      const crushRootOverride = getBuiltinAgentOverride(platform.id)?.rootPath;
      let effectiveRootDir = rootDir;
      if (
        options.targetPlatform &&
        options.targetPlatform !== process.platform &&
        !crushRootOverride
      ) {
        let crushHomeDir = os.homedir();
        if (activePlatform === "win32" && process.env.USERPROFILE?.trim()) {
          crushHomeDir = process.env.USERPROFILE.trim();
        }
        effectiveRootDir = getDefaultPlatformRootDir(
          platform,
          activePlatform,
          process.env,
          crushHomeDir,
        );
      }
      const inspection = await inspectAgentRootDirectory(
        effectiveRootDir,
        inspectOpts,
      );
      const state = await detectCrushInstallState(
        platform,
        effectiveRootDir,
        activePlatform,
        inspectOpts,
        {
          resolveExecutable,
          customResolveExecutableInjected:
            options.resolveExecutable !== undefined,
        },
        crushRootOverride,
      );
      states[platform.id] = buildDetectionRecord(
        platform.id,
        state,
        inspection.existsAsDirectory,
      );
      continue;
    }

    if (platform.macBundleId) {
      const inspection = await inspectAgentRootDirectory(rootDir, inspectOpts);
      if (activePlatform === "darwin") {
        const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
          candidate.replace(/^~/, os.homedir()),
        );
        let matched = false;
        for (const appPath of appPaths) {
          const bundleId = await readMacBundleIdentifier(appPath, pathExists, {
            readFile: options.readFile,
            readFileBuffer: options.readFileBuffer,
            parseBinaryPlist,
          });
          if (bundleId === platform.macBundleId) {
            matched = true;
            break;
          }
        }
        let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
        if (matched) {
          state = "installed";
        }
        states[platform.id] = buildDetectionRecord(platform.id, state, inspection.existsAsDirectory);
        continue;
      }
      let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
      if (platform.id === "trae" || platform.id === "trae-cn") {
        const nonDarwinExists = await detectNonDarwinTraeInstall(
          platform,
          activePlatform,
          osKey,
          inspectOpts,
        );
        if (nonDarwinExists) {
          state = "installed";
        }
      } else if (platform.id === CLAUDE_DESKTOP_PLATFORM_ID) {
        let effectiveRootDir = rootDir;
        if (
          options.targetPlatform &&
          options.targetPlatform !== process.platform &&
          !getBuiltinAgentOverride(platform.id)?.rootPath
        ) {
          const homeDir = os.homedir();
          const appData =
            process.env.APPDATA?.trim() ||
            path.join(homeDir, "AppData", "Roaming");
          effectiveRootDir = platform.rootDir[osKey]
            .replace(/^~(?=$|[\\/])/, homeDir)
            .replace(/%APPDATA%/gi, appData)
            .replace(/%USERPROFILE%/gi, homeDir);
        }
        if (
          await detectNonDarwinClaudeDesktopInstall(
            platform,
            effectiveRootDir,
            osKey,
            inspectOpts,
          )
        ) {
          state = "installed";
        }
      } else if (inspection.isSubstantive) {
        state = "installed";
      }
      states[platform.id] = buildDetectionRecord(platform.id, state, inspection.existsAsDirectory);
      continue;
    }

    if (
      platform.assetModel === "plugin-harness" ||
      platform.id === "antigravity-cli"
    ) {
      const inspection = await inspectAgentRootDirectory(rootDir, inspectOpts);
      const appPaths = (platform.launchPaths?.[osKey] ?? []).map((candidate) =>
        candidate.replace(/^~/, os.homedir()),
      );
      let appExists = false;
      if (appPaths.length > 0) {
        appExists = (await Promise.all(appPaths.map(pathExists))).some(Boolean);
      }
      let cliVerified = false;
      for (const candidate of platform.cli?.executableCandidates || []) {
        const resolved = await resolveExecutable(candidate);
        if (!resolved) {
          continue;
        }
        if (platform.id === "deepseek-harness") {
          const genuine = await verifyDshExecutableIdentity(resolved, {
            customResolverInjected,
            runExecutable: options.runExecutable,
            verifyExecutableIdentity: options.verifyExecutableIdentity,
          });
          if (genuine) {
            cliVerified = true;
            break;
          }
          continue;
        }
        cliVerified = true;
        break;
      }
      let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
      if (inspection.isSubstantive || appExists) {
        state = "installed";
      } else if (cliVerified) {
        state = "cli-only";
      }
      states[platform.id] = buildDetectionRecord(platform.id, state, inspection.existsAsDirectory);
      continue;
    }

    let skillsDir = "";
    let parentDir: string;
    if (platform.skillsSupported === false) {
      parentDir = getPlatformRootDir(platform);
    } else {
      skillsDir = getPlatformSkillsDir(platform);
      parentDir = path.dirname(skillsDir);
    }
    const inspection = await inspectAgentRootDirectory(parentDir, inspectOpts);
    let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
    if (inspection.isSubstantive) {
      state = "installed";
    } else if (
      platform.id === KIMI_PLATFORM_ID &&
      (await hasSubstantiveLegacyKimiSkillsDir(skillsDir, inspectOpts))
    ) {
      state = "installed";
    } else if (CLI_ONLY_PROBABLE_STANDARD_PLATFORM_IDS.has(platform.id)) {
      for (const candidate of platform.cli?.executableCandidates || []) {
        if (await resolveExecutable(candidate)) {
          state = "cli-only";
          break;
        }
      }
    }
    states[platform.id] = buildDetectionRecord(platform.id, state, inspection.existsAsDirectory);
  }

  return states;
}

/**
 * 探测当前宿主机已安装的 AI Agent 平台列表（兼容布尔平台 ID 数组接口）。
 * 包含 `installed` 与 `cli-only` 两态，同时过滤掉 `dsh` 同名碰撞与空壳残留目录。
 *
 * @param options - 可选的文件系统、命令解析与平台覆盖注入项
 * @returns 已探测到的平台 ID 列表
 * @throws {Error} 当调用方注入的异步探测回调抛出未捕获异常时向上传播
 */
export async function detectInstalledPlatforms(
  options: DetectInstalledPlatformsOptions = {},
): Promise<string[]> {
  const states = await detectInstalledPlatformStates(options);
  return extractDetectedPlatformIds(states);
}

const service = createSkillPlatformService({
  getSupportedPlatforms,
  getPlatformSkillsDir,
  getPlatformRootDir,
  saveContentToLocalRepo,
  getSkillsDirAccessor,
  initSkillsDir,
});
export const {
  installSkillMd,
  uninstallSkillMd,
  getSkillMdInstallStatus,
  getSkillMdInstallStatusDetails,
  installSkillMdSymlink,
  installSkillMdForSkill,
  installSkillMdSymlinkForSkill,
  uninstallSkillMdForSkill,
  getSkillMdInstallStatusForSkill,
  getSkillMdInstallStatusDetailsForSkill,
} = service;
