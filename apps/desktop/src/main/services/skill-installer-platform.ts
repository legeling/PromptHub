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
  inspectAgentRootDirectory,
  readMacBundleIdentifier,
  verifyDshExecutableIdentity,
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
import { createSkillPlatformService } from "@prompthub/core/skills/platform-service";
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

const CLI_ONLY_PROBABLE_STANDARD_PLATFORM_IDS: ReadonlySet<string> = new Set([
  "codebuddy",
  "qoder",
  "qoder-cn",
]);
const KIMI_PLATFORM_ID = "kimi";
const KIMI_CURRENT_ROOT_DIR_NAME = ".kimi-code";
const KIMI_LEGACY_ROOT_DIR_NAME = ".kimi";
const KIMI_LEGACY_SKILLS_DIR_NAME = "skills";

/**
 * 检查 Kimi CLI 1.x 历史 `~/.kimi/skills` 是否包含实质 Skill 内容（仅在当前生效根目录为默认 `~/.kimi-code`
 * 且 `~/.kimi` 与 `~/.kimi/skills` 均非符号链接时生效；空目录与空 `skills/` 绝不误报已安装）。
 *
 * @param activeRootDir - 当前解析出的 Kimi 根目录
 * @param inspectOpts - 目录检查依赖
 * @returns 旧版 `~/.kimi/skills` 是否包含实质 Skill 内容
 * @throws {never} 本函数不主动抛出异常
 */
async function hasSubstantiveLegacyKimiSkillsDir(
  activeRootDir: string,
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<boolean> {
  const homeDir = os.homedir();
  const defaultCurrentRoot = path.resolve(homeDir, KIMI_CURRENT_ROOT_DIR_NAME);
  if (path.resolve(activeRootDir) !== defaultCurrentRoot) {
    return false;
  }
  const legacyRootDir = path.resolve(homeDir, KIMI_LEGACY_ROOT_DIR_NAME);
  const legacySkillsDir = path.join(legacyRootDir, KIMI_LEGACY_SKILLS_DIR_NAME);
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
  const legacyInspection = await inspectAgentRootDirectory(
    legacySkillsDir,
    inspectOpts,
  );
  return legacyInspection.isSubstantive;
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

    const skillsDir = getPlatformSkillsDir(platform);
    const parentDir = path.dirname(skillsDir);
    const inspection = await inspectAgentRootDirectory(parentDir, inspectOpts);
    let state: AgentPlatformDetectionRecord["installState"] = "not-installed";
    if (inspection.isSubstantive) {
      state = "installed";
    } else if (
      platform.id === KIMI_PLATFORM_ID &&
      (await hasSubstantiveLegacyKimiSkillsDir(parentDir, inspectOpts))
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
