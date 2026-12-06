import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { isPlatformRootConfigured } from "@prompthub/core";
import {
  SKILL_PLATFORMS,
  getPlatformMcpRelativePath,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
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
    const configured = configuredBuiltinIds.has(platform.id)
      ? { ...platform, isConfigured: true }
      : platform;
    if (platform.id !== "claude") return configured;
    const root = getPlatformRootDir(platform);
    return {
      ...configured,
      resolvedRootPath: root,
      mcpRelativePath: getPlatformMcpRelativePath(
        platform,
        isPlatformRootConfigured(platform, root, {
          rootOverride: getBuiltinAgentOverride(platform.id)?.rootPath,
        }),
      ),
    };
  });

  return [...builtinPlatforms, ...getCustomAgentPlatforms()];
}

/**
 * Detect which AI tools are installed on the system.
 */
export interface DetectInstalledPlatformsOptions {
  pathExists?: (candidate: string) => Promise<boolean>;
  resolveExecutable?: (candidate: string) => Promise<string | null>;
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist?: (plistPath: string) => Promise<string | null>;
  targetPlatform?: NodeJS.Platform;
}

const execFileAsync = promisify(execFile);
const PLIST_COMMAND_TIMEOUT_MS = 2_000;
const PLIST_COMMAND_MAX_BUFFER_BYTES = 512 * 1024;
const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const MAC_BUNDLE_ID_PATTERN =
  /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/i;

/**
 * 从 XML plist 文本中先剔除所有 XML 注释，再精确提取 `CFBundleIdentifier`。
 *
 * @param xmlContent XML plist 字符串
 * @returns 提取到的 Bundle ID；未命中时返回 `null`
 * @throws 不抛出异常
 */
function extractXmlBundleIdentifier(xmlContent: string): string | null {
  const withoutComments = xmlContent.replace(XML_COMMENT_PATTERN, "");
  const match = MAC_BUNDLE_ID_PATTERN.exec(withoutComments);
  if (!match) {
    return null;
  }
  const bundleId = match[1].trim();
  if (bundleId.length === 0) {
    return null;
  }
  return bundleId;
}

/**
 * 在 macOS 上解析二进制 `Info.plist` 的 `CFBundleIdentifier`：
 * 优先调用 `/usr/bin/plutil -convert json -o -`，失败时回退 `/usr/libexec/PlistBuddy`，
 * 均设置短超时与异常兜底，不阻断整体探测。
 *
 * @param plistPath `Info.plist` 绝对路径
 * @returns 提取到的 `CFBundleIdentifier`；解析失败或非字符串时返回 `null`
 * @throws 不抛出异常
 */
async function defaultParseBinaryPlistBundleId(
  plistPath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "CFBundleIdentifier" in parsed &&
      typeof parsed.CFBundleIdentifier === "string"
    ) {
      const bundleId = parsed.CFBundleIdentifier.trim();
      if (bundleId.length > 0) {
        return bundleId;
      }
    }
  } catch {
    // Fall through to PlistBuddy fallback
  }
  try {
    const { stdout } = await execFileAsync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const bundleId = stdout.trim();
    if (bundleId.length > 0) {
      return bundleId;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 从 macOS `.app` 包的 `Contents/Info.plist` 中提取 `CFBundleIdentifier`：
 * 同时兼容二进制 plist（`bplist` 头）与 XML plist（剔除 XML 注释后精确匹配），
 * 用于严格校验 WorkBuddy / WorkBuddy AI 等桌面应用是否真正安装。
 *
 * @param appBundlePath `.app` 包路径
 * @param pathExists 路径存在性检测函数
 * @param options 可选的文件读取与二进制 plist 解析依赖
 * @returns 提取到的 `CFBundleIdentifier`；缺失或无法解析时返回 `null`
 * @throws 不抛出异常
 */
async function readMacBundleIdentifier(
  appBundlePath: string,
  pathExists: (candidate: string) => Promise<boolean>,
  options: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  },
): Promise<string | null> {
  const plistPath = path.join(appBundlePath, "Contents", "Info.plist");
  if (!(await pathExists(plistPath))) {
    return null;
  }
  try {
    if (options.readFile && !options.readFileBuffer) {
      const content = await options.readFile(plistPath);
      if (content.startsWith("bplist")) {
        return options.parseBinaryPlist(plistPath);
      }
      return extractXmlBundleIdentifier(content);
    }
    const readBuffer =
      options.readFileBuffer ?? ((candidate: string) => fs.readFile(candidate));
    const raw = await readBuffer(plistPath);
    if (raw.subarray(0, 6).toString("ascii") === "bplist") {
      return options.parseBinaryPlist(plistPath);
    }
    return extractXmlBundleIdentifier(raw.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * 探测当前宿主机已安装的 AI Agent 平台列表。
 * 对于声明了 `macBundleId` 的 macOS 桌面 Agent（如 WorkBuddy / WorkBuddy AI），
 * 在 macOS 上严格按 `.app` 包及其 `CFBundleIdentifier` 判定安装状态，避免卸载残留数据目录导致误报；
 * 在非 macOS 平台上继续按平台根目录探测。
 *
 * @param options 可选的文件系统、命令解析与平台覆盖注入项
 * @returns 已探测到的平台 ID 列表
 * @throws 当调用方注入的异步探测回调抛出未捕获异常时向上传播
 */
export async function detectInstalledPlatforms(
  options: DetectInstalledPlatformsOptions = {},
): Promise<string[]> {
  const installed: string[] = [];
  const pathExists = options.pathExists ?? fileExists;
  const resolveExecutable =
    options.resolveExecutable ?? createNativeCommandRunner().resolve;
  const parseBinaryPlist =
    options.parseBinaryPlist ?? defaultParseBinaryPlistBundleId;
  const activePlatform = options.targetPlatform ?? process.platform;

  for (const platform of getSupportedPlatforms()) {
    if (platform.id === "antigravity") {
      // Shared customizations can be created by the CLI; they are not desktop installation evidence.
      let osKey: "darwin" | "win32" | "linux" = "linux";
      if (activePlatform === "darwin" || activePlatform === "win32") {
        osKey = activePlatform;
      }
      const appPaths = (platform.launchPaths?.[osKey] ?? []).map((candidate) =>
        candidate.replace(/^~/, os.homedir()),
      );
      const desktopRuntime = path.resolve(
        getPlatformRootDir(platform),
        "../antigravity",
      );
      if (
        (await Promise.all([...appPaths, desktopRuntime].map(pathExists))).some(
          Boolean,
        )
      )
        installed.push(platform.id);
      continue;
    }
    if (platform.macBundleId) {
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
        if (matched) {
          installed.push(platform.id);
        }
        continue;
      }
      if (await pathExists(getPlatformRootDir(platform))) {
        installed.push(platform.id);
      }
      continue;
    }
    if (
      platform.assetModel === "plugin-harness" ||
      platform.id === "antigravity-cli"
    ) {
      const rootExists = await pathExists(getPlatformRootDir(platform));
      let cliExists = false;
      for (const candidate of platform.cli?.executableCandidates || []) {
        if (await resolveExecutable(candidate)) {
          cliExists = true;
          break;
        }
      }
      if (rootExists || cliExists) installed.push(platform.id);
      continue;
    }
    const skillsDir = getPlatformSkillsDir(platform);
    // Check if the parent directory exists (e.g., ~/.claude means Claude Code is installed)
    const parentDir = path.dirname(skillsDir);

    if (await pathExists(parentDir)) {
      installed.push(platform.id);
    }
  }

  return installed;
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
