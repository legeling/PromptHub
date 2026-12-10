import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  isValidPiDesktopMcpSchemaObject,
  isValidPiDesktopServerId,
} from "@prompthub/core/mcp-pi-desktop-dir";
import {
  PI_DESKTOP_PLATFORM_ID,
  PI_DESKTOP_SERVERS_SUBDIR_NAME,
  PI_DESKTOP_SQLITE_FILE_NAME,
} from "@prompthub/core/pi-desktop-paths";
import {
  hasUnsafeEnvironmentRootSymlink,
  resolvePiDesktopDataDir,
} from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";
import { parseMcpJsonConfigContent } from "@prompthub/shared/utils/mcp-config";

import {
  readMacBundleIdentifier,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

export { PI_DESKTOP_PLATFORM_ID };

const PI_DESKTOP_MAC_BUNDLE_ID = "net.aiuo.pi-desktop";
const MAC_INFO_PLIST_RELATIVE = path.join("Contents", "Info.plist");
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const POSIX_EXECUTABLE_MODE_MASK = 0o111;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** PI-Desktop 探测所需的目录与文件检查依赖。 */
export interface PiDesktopDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** PI-Desktop 探测所需的 plist 解析依赖。 */
export interface PiDesktopDetectProbeOptions {
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist: (plistPath: string) => Promise<string | null>;
}

/**
 * 解析探测阶段的用户主目录：`win32` 优先读取 `USERPROFILE` 再回退 `os.homedir()`。
 *
 * @param activePlatform - 目标操作系统平台
 * @returns 用户主目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveDetectionHomeDir(activePlatform: NodeJS.Platform): string {
  if (activePlatform === "win32") {
    const userProfile = process.env.USERPROFILE?.trim();
    if (userProfile) {
      return userProfile;
    }
  }
  return os.homedir();
}

/**
 * 展开 PI-Desktop 启动路径模板中的 `~` 与 Windows 环境变量占位符（全部使用函数回调防止 `$&` 转义）。
 *
 * @param template - 启动路径模板
 * @param homeDir - 用户主目录
 * @param activePlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandLaunchTemplate(
  template: string,
  homeDir: string,
  activePlatform: NodeJS.Platform,
): string {
  let homePrefixPattern = POSIX_HOME_PREFIX_PATTERN;
  if (activePlatform === "win32") {
    homePrefixPattern = WINDOWS_HOME_PREFIX_PATTERN;
  }
  const expandedHome = template.replace(homePrefixPattern, () => homeDir);
  if (activePlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    process.env.APPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Roaming");
  const localAppData =
    process.env.LOCALAPPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => homeDir)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
}

/**
 * 核验候选文件为真实存在的非符号链接常规文件（且祖先无不安全符号链接）。
 *
 * @param candidatePath - 文件绝对路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实常规文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveRegularFile(
  candidatePath: string,
  inspectOpts: PiDesktopDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    return inspectOpts.pathExists(candidatePath);
  }
  const resolved = path.resolve(candidatePath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    return false;
  }
  if (!(await inspectOpts.pathExists(resolved))) {
    return false;
  }
  try {
    const stat = await fs.lstat(resolved);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/**
 * 核验 macOS `PI-Desktop.app` 为非符号链接目录且 `Contents/Info.plist` 为非符号链接常规文件。
 *
 * @param appPath - `.app` 目录路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实 `.app` 包证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveMacAppBundle(
  appPath: string,
  inspectOpts: PiDesktopDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    return true;
  }
  const resolved = path.resolve(appPath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    return false;
  }
  try {
    const appStat = await fs.lstat(resolved);
    if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
      return false;
    }
    const plistPath = path.join(resolved, MAC_INFO_PLIST_RELATIVE);
    if (hasUnsafeEnvironmentRootSymlink(plistPath)) {
      return false;
    }
    const plistStat = await fs.lstat(plistPath);
    return !plistStat.isSymbolicLink() && plistStat.isFile();
  } catch {
    return false;
  }
}

/**
 * 核验桌面端启动可执行文件为非符号链接、非空常规文件（POSIX 额外校验可执行位）。
 *
 * @param candidatePath - 可执行文件路径
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 路径探测依赖
 * @returns 满足实质可执行文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveLaunchExecutable(
  candidatePath: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: PiDesktopDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    return inspectOpts.pathExists(candidatePath);
  }
  const resolved = path.resolve(candidatePath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    return false;
  }
  if (!(await inspectOpts.pathExists(resolved))) {
    return false;
  }
  try {
    const stat = await fs.lstat(resolved);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      return false;
    }
    if (activePlatform !== "win32") {
      if ((stat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
        return false;
      }
      await fs.access(resolved, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 核验 `<agentsDir>/servers/` 目录中是否包含至少一个非软链、合法 UTF-8 且符合 PI-Desktop `McpConfig`
 * 结构的 `*.json` 服务文件（绝不把空目录、坏 JSON 或通用 `~/.agents/skills` 误判为 PI-Desktop 已安装）。
 *
 * @param serversDir - `<agentsDir>/servers` 路径
 * @param inspectOpts - 目录与文件探测依赖
 * @returns 存在至少一个合法 PI-Desktop 服务配置文件时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function hasSubstantivePiDesktopServersDir(
  serversDir: string,
  inspectOpts: PiDesktopDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    if (inspectOpts.listDirectoryEntries) {
      const entries = await inspectOpts.listDirectoryEntries(serversDir);
      if (!entries) {
        return false;
      }
      return entries.some(
        (entry) =>
          !entry.isDirectory &&
          path.extname(entry.name).toLowerCase() === ".json" &&
          isValidPiDesktopServerId(
            entry.name.slice(0, entry.name.length - ".json".length),
          ),
      );
    }
    return false;
  }

  const resolvedDir = path.resolve(serversDir);
  if (hasUnsafeEnvironmentRootSymlink(resolvedDir)) {
    return false;
  }
  try {
    const dirStat = await fs.lstat(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
    const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
    for (const entry of entries) {
      if (path.extname(entry.name).toLowerCase() !== ".json") {
        continue;
      }
      const filePath = path.join(resolvedDir, entry.name);
      const stat = await fs.lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
        continue;
      }
      const rawBytes = await fs.readFile(filePath);
      const text = STRICT_UTF8_DECODER.decode(rawBytes);
      let body = text;
      if (text.startsWith("\uFEFF")) {
        body = text.slice(1);
      }
      const parsed: unknown = parseMcpJsonConfigContent(body);
      if (
        isValidPiDesktopMcpSchemaObject(parsed) &&
        isValidPiDesktopServerId(parsed.id as string)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * 精准探测 PI-Desktop（`vastsa/pi-desktop`）安装状态，严防将通用共享目录 `~/.agents`、
 * 其他助手留下的 `~/.agents/skills` 或 Pi 独有的 `~/.pi/agent/AGENTS.md` 误判为 PI-Desktop 已安装：
 * 1. macOS 核验非软链 `PI-Desktop.app`（非软链 `Contents/Info.plist` + Bundle ID `net.aiuo.pi-desktop`），
 *    Windows 核验非软链 `PI-Desktop.exe`；
 * 2. 核验 PI-Desktop 专属数据目录（`$PI_DESKTOP_DATA_DIR` → `storage-location.json` → `~/.pi-desktop`）
 *    下存在非软链常规 `pi.sqlite`；
 * 3. 核验 `<agentsDir>/servers/`（非软链目录）中存在至少一个非软链合法 PI-Desktop `*.json` 服务文件；
 * 以上三类专属信号任一命中判 `installed`，其余一律返回 `not-installed`。
 *
 * @param platform - PI-Desktop 平台定义
 * @param rootDir - 解析后的 Agents 根目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 目录与文件探测依赖
 * @param probeOpts - plist 解析依赖
 * @returns 分层安装态（`installed` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectPiDesktopInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: PiDesktopDetectInspectOptions,
  probeOpts: PiDesktopDetectProbeOptions,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = resolveDetectionHomeDir(activePlatform);
  const expectedBundleId = platform.macBundleId ?? PI_DESKTOP_MAC_BUNDLE_ID;

  // 1. 专属桌面应用包 / 可执行文件核验
  for (const launchTemplate of platform.launchPaths?.[osKey] ?? []) {
    const launchPath = expandLaunchTemplate(
      launchTemplate,
      homeDir,
      activePlatform,
    );
    if (osKey === "darwin" && launchPath.endsWith(".app")) {
      if (!(await inspectOpts.pathExists(launchPath))) {
        continue;
      }
      if (!(await isSubstantiveMacAppBundle(launchPath, inspectOpts))) {
        continue;
      }
      const bundleId = await readMacBundleIdentifier(
        launchPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId === expectedBundleId) {
        return "installed";
      }
      continue;
    }
    if (
      await isSubstantiveLaunchExecutable(
        launchPath,
        activePlatform,
        inspectOpts,
      )
    ) {
      return "installed";
    }
  }

  // 2. PI-Desktop 专属数据目录 pi.sqlite 核验
  const dataDir = resolvePiDesktopDataDir({
    targetPlatform: activePlatform,
    environment: process.env,
    homeDir,
  });
  if (dataDir) {
    let dataPathApi: path.PlatformPath = path.posix;
    if (activePlatform === "win32") {
      dataPathApi = path.win32;
    }
    const sqlitePath = dataPathApi.join(dataDir, PI_DESKTOP_SQLITE_FILE_NAME);
    if (await isSubstantiveRegularFile(sqlitePath, inspectOpts)) {
      return "installed";
    }
  }

  // 3. PI-Desktop 专属 <agentsDir>/servers/*.json 服务文件核验（严禁仅凭 ~/.agents 或 skills/ 判已安装）
  let rootPathApi: path.PlatformPath = path;
  let resolvedRoot = path.resolve(rootDir);
  if (inspectOpts.customPathExistsInjected && activePlatform === "win32") {
    rootPathApi = path.win32;
    resolvedRoot = path.win32.normalize(rootDir);
  }
  const serversDir = rootPathApi.join(
    resolvedRoot,
    PI_DESKTOP_SERVERS_SUBDIR_NAME,
  );
  if (await hasSubstantivePiDesktopServersDir(serversDir, inspectOpts)) {
    return "installed";
  }

  return "not-installed";
}
