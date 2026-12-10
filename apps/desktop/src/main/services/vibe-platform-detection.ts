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

/** Mistral Vibe 内置平台唯一标识。 */
export const VIBE_PLATFORM_ID = "vibe";

const VIBE_CONFIG_FILES = ["config.toml", "AGENTS.md"] as const;
const VIBE_MAC_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "ai.mistral.lechat.desktop",
]);
const MAC_INFO_PLIST_RELATIVE = path.join("Contents", "Info.plist");
const POSIX_EXECUTABLE_MODE_MASK = 0o111;
const AVIBE_SEGMENT_BOUNDARY_PATTERN = /(?:^|[^a-z0-9])avibe(?:$|[^a-z0-9])/;

/** Mistral Vibe 探测所需的目录与文件检查依赖。 */
export interface VibeDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** Mistral Vibe 探测所需的 Bundle 读取与 CLI 可执行文件解析依赖。 */
export interface VibeDetectProbeOptions {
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
 * 判断候选 `vibe` 可执行文件路径或其符号链接目标是否属于同名工具 `avibe`
 *（对齐 Magpie `vibeNotAvibe` 实证，按路径段词边界匹配 `avibe`、`avibe-*`、`@avibe` 等形态，
 * 避免裸子串误杀 `lavibelle/bin/vibe` 等无关目录名）。
 *
 * @param candidatePath - 原始可执行文件路径
 * @param resolvedRealPath - 可选的符号链接真实目标路径
 * @returns 命中 `avibe` 路径段边界特征时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isAvibeBinaryPath(
  candidatePath: string,
  resolvedRealPath?: string,
): boolean {
  const candidates = [candidatePath];
  if (resolvedRealPath) {
    candidates.push(resolvedRealPath);
  }
  for (const candidate of candidates) {
    const segments = candidate.replace(/\\/g, "/").toLowerCase().split("/");
    for (const segment of segments) {
      if (
        segment.length > 0 &&
        AVIBE_SEGMENT_BOUNDARY_PATTERN.test(segment)
      ) {
        return true;
      }
    }
  }
  return false;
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
  const expandedHome = template.replace(/^~(?=$|[\\/])/, () => homeDir);
  if (activePlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    process.env.APPDATA?.trim() || path.win32.join(homeDir, "AppData", "Roaming");
  const localAppData =
    process.env.LOCALAPPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => homeDir)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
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
  inspectOpts: VibeDetectInspectOptions,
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
 * 核验 macOS `Vibe.app` 应用包路径在真实文件系统上为非符号链接目录，且其 `Contents/Info.plist`
 * 同样为非符号链接常规文件，防止软链伪造 `.app` 触发 `installed` 误报。
 *
 * @param appPath - macOS `.app` 路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实 `.app` 目录证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveMacAppBundle(
  appPath: string,
  inspectOpts: VibeDetectInspectOptions,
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
  inspectOpts: VibeDetectInspectOptions,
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
 * 核验解析到的 `vibe` CLI 可执行文件满足安全实体与身份要求：
 * - 允许 Homebrew / `uv` / `pipx` 在 PATH 中以软链指向真实可执行文件；
 * - 对原始路径与 `realpath` 同时应用 `isAvibeBinaryPath` 排除同名命令行 `avibe`；
 * - 拒绝断链、目录、零字节空文件与 POSIX `0644` 不可执行文件误判为 `cli-only`。
 *
 * @param resolvedPath - 解析得到的 CLI 绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param probeOpts - CLI 探测依赖
 * @returns 满足合法可执行 Mistral Vibe CLI 证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveVibeCliExecutable(
  resolvedPath: string,
  activePlatform: NodeJS.Platform,
  probeOpts: VibeDetectProbeOptions,
): Promise<boolean> {
  const trimmed = resolvedPath.trim();
  if (trimmed.length === 0 || isAvibeBinaryPath(trimmed)) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  try {
    await fs.lstat(normalized);
  } catch (error) {
    if (isNotFoundError(error) && probeOpts.customResolveExecutableInjected) {
      return !isAvibeBinaryPath(normalized);
    }
    return false;
  }

  let realPath: string;
  try {
    realPath = await fs.realpath(normalized);
  } catch {
    return false;
  }
  if (isAvibeBinaryPath(normalized, realPath)) {
    return false;
  }

  let targetStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    targetStat = await fs.stat(normalized);
  } catch {
    return false;
  }
  if (!targetStat.isFile() || targetStat.size === 0) {
    return false;
  }
  if (activePlatform !== "win32") {
    if ((targetStat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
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
 * 精准探测 Mistral Vibe（`vibe` CLI + Vibe Desktop）安装状态，
 * 防止空目录、空 `skills/`、`logs`/`cache`/`.DS_Store`、软链 `.app`、错误 Bundle ID、
 * 同名 `avibe` 与不可执行 `0644`/空文件误报：
 * 1. macOS 核验非软链 `Vibe.app`（`Contents/Info.plist` 非软链且 Bundle ID 为
 *    `ai.mistral.lechat.desktop`），Windows 核验非软链非空 `%LOCALAPPDATA%\Programs\le-chat-desktop\Vibe.exe`；
 * 2. 任一系统若解析后的 `$VIBE_HOME` / `~/.vibe` 及祖先无符号链接，且存在非软链常规
 *    `config.toml` / `AGENTS.md` 或含实质 `SKILL.md` 的非软链 `skills/`，判 `installed`；
 * 3. 仅当以上均不满足但 PATH 解析到真实非空、具可执行权限且不属于 `avibe` 的 `vibe` CLI 时判 `cli-only`；
 *    其余返回 `not-installed`。
 *
 * @param platform - Mistral Vibe 平台定义
 * @param rootDir - 解析后的权威主目录
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 目录与文件探测依赖
 * @param probeOpts - Bundle 与 CLI 探测依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectVibeInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: VibeDetectInspectOptions,
  probeOpts: VibeDetectProbeOptions,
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
      if (bundleId && VIBE_MAC_BUNDLE_IDS.has(bundleId)) {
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
    for (const fileName of VIBE_CONFIG_FILES) {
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
      (await isSubstantiveVibeCliExecutable(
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
