import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import {
  hasSubstantiveLegacySkillsDirectory,
  readMacBundleIdentifier,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

/** MiniMax Code 内置平台唯一标识。 */
export const MINIMAX_CODE_PLATFORM_ID = "minimax-code";

const MINIMAX_CONFIG_FILES = ["config.yaml", "mcp.json", "AGENTS.md"] as const;
const MINIMAX_MAC_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.minimax.agent.cn",
  "com.minimax.agent",
]);
const MAC_INFO_PLIST_RELATIVE = path.join("Contents", "Info.plist");
const POSIX_EXECUTABLE_MODE_MASK = 0o111;

/** MiniMax Code 探测所需的目录与文件检查依赖。 */
export interface MiniMaxCodeDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** MiniMax Code 探测所需的 Bundle 读取与 CLI 可执行文件解析依赖。 */
export interface MiniMaxCodeDetectProbeOptions {
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  resolveExecutable: (candidate: string) => Promise<string | null>;
  customResolveExecutableInjected: boolean;
}

/**
 * 判断错误对象是否为文件系统缺失错误（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {never} 本函数不主动抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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
 * 展开启动路径模板中的 `~` 或 Windows 环境变量占位符。
 *
 * @param template - 启动路径模板
 * @param homeDir - 用户主目录
 * @param activePlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandLaunchPath(
  template: string,
  homeDir: string,
  activePlatform: NodeJS.Platform,
): string {
  const expandedHome = template.replace(/^~(?=$|[\\/])/, homeDir);
  if (activePlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    process.env.APPDATA?.trim() || path.win32.join(homeDir, "AppData", "Roaming");
  const localAppData =
    process.env.LOCALAPPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, homeDir)
    .replace(/%APPDATA%/gi, appData)
    .replace(/%LOCALAPPDATA%/gi, localAppData);
}

/**
 * 核验候选文件在磁盘上是否为真实存在的非符号链接常规文件（且其祖先无不安全符号链接）。
 *
 * @param candidatePath - 文件绝对路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实常规文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveRegularFile(
  candidatePath: string,
  inspectOpts: MiniMaxCodeDetectInspectOptions,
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
 * 核验 macOS `.app` 应用包路径在真实文件系统上为非符号链接目录，且其 `Contents/Info.plist`
 * 同样为非符号链接常规文件，防止软链伪造 `.app` 触发 `installed` 误报。
 *
 * @param appPath - macOS `.app` 路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实 `.app` 目录证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveMacAppBundle(
  appPath: string,
  inspectOpts: MiniMaxCodeDetectInspectOptions,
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
 * 核验桌面端启动可执行文件为非符号链接、非空常规文件；POSIX 上同时校验 `0o111` 与 `X_OK`。
 *
 * @param candidatePath - 启动可执行文件绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 路径探测依赖
 * @returns 满足实质可执行文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveLaunchExecutable(
  candidatePath: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: MiniMaxCodeDetectInspectOptions,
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
 * 核验解析到的 `mcode` CLI 可执行文件满足安全实体要求：
 * 拒绝软链、零字节空文件与 `0644` 不可执行文件误判为 `cli-only`。
 *
 * @param resolvedPath - 解析得到的 CLI 绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param probeOpts - CLI 探测依赖
 * @returns 满足合法可执行文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveCliExecutable(
  resolvedPath: string,
  activePlatform: NodeJS.Platform,
  probeOpts: MiniMaxCodeDetectProbeOptions,
): Promise<boolean> {
  const trimmed = resolvedPath.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(normalized);
  } catch (error) {
    if (isNotFoundError(error) && probeOpts.customResolveExecutableInjected) {
      return true;
    }
    return false;
  }
  if (hasUnsafeEnvironmentRootSymlink(normalized)) {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
    return false;
  }
  if (activePlatform !== "win32") {
    if ((stat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
      return false;
    }
    try {
      await fs.access(normalized, fsConstants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 精准探测 MiniMax Code（`mcode` CLI + MiniMax Code Desktop）安装状态，
 * 防止空目录、空 `skills/`、`logs`/`cache`/`.DS_Store`、软链与不可执行 `0644` 文件误报：
 * 1. macOS 核验非软链 `MiniMax Code.app`（`Contents/Info.plist` 非软链且 Bundle ID 属于
 *    `com.minimax.agent.cn` 或 `com.minimax.agent`），Windows 核验非软链非空 `MiniMax Code.exe`；
 * 2. 任一系统若解析后的数据目录及祖先无符号链接，且存在非软链常规 `config.yaml` / `mcp.json` / `AGENTS.md`
 *    或含实质 `SKILL.md` 的非软链 `skills/`，判 `installed`；
 * 3. 仅当以上均不满足但 PATH 解析到真实非软链、非空、具可执行权限的 `mcode` CLI 时判 `cli-only`；
 *    其余返回 `not-installed`。
 *
 * @param platform - MiniMax Code 平台定义
 * @param rootDir - 解析后的权威数据根目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 目录与文件探测依赖
 * @param probeOpts - Bundle 与 CLI 探测依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectMiniMaxCodeInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: MiniMaxCodeDetectInspectOptions,
  probeOpts: MiniMaxCodeDetectProbeOptions,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = resolveDetectionHomeDir(activePlatform);

  if (activePlatform === "darwin") {
    const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
      expandLaunchPath(candidate, homeDir, activePlatform),
    );
    for (const appPath of appPaths) {
      if (!(await isSubstantiveMacAppBundle(appPath, inspectOpts))) {
        continue;
      }
      const bundleId = await readMacBundleIdentifier(
        appPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId && MINIMAX_MAC_BUNDLE_IDS.has(bundleId)) {
        return "installed";
      }
    }
  } else {
    const launchCandidates = platform.launchPaths?.[osKey] ?? [];
    for (const candidate of launchCandidates) {
      const expanded = expandLaunchPath(candidate, homeDir, activePlatform);
      if (
        await isSubstantiveLaunchExecutable(
          expanded,
          activePlatform,
          inspectOpts,
        )
      ) {
        return "installed";
      }
    }
  }

  let pathApi: path.PlatformPath = path;
  let resolvedRoot = path.resolve(rootDir);
  if (inspectOpts.customPathExistsInjected && activePlatform === "win32") {
    pathApi = path.win32;
    resolvedRoot = path.win32.normalize(rootDir);
  }
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);

  if (rootSafe) {
    for (const fileName of MINIMAX_CONFIG_FILES) {
      const candidatePath = pathApi.join(resolvedRoot, fileName);
      if (await isSubstantiveRegularFile(candidatePath, inspectOpts)) {
        return "installed";
      }
    }

    const skillsDir = pathApi.join(resolvedRoot, platform.skillsRelativePath);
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
    const resolvedBinary = await probeOpts.resolveExecutable(candidate);
    if (
      resolvedBinary &&
      (await isSubstantiveCliExecutable(
        resolvedBinary,
        activePlatform,
        probeOpts,
      ))
    ) {
      return "cli-only";
    }
  }

  return "not-installed";
}
