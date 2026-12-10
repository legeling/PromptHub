import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { isStrictAbsoluteDevecoPath } from "@prompthub/core/deveco-config-dir";
import { hasUnsafeEnvironmentRootSymlink } from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import {
  hasSubstantiveLegacySkillsDirectory,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

/** DevEco Code 内置平台唯一标识。 */
export const DEVECO_PLATFORM_ID = "deveco";

const DEVECO_CONFIG_FILES = [
  "deveco.json",
  "deveco.jsonc",
  "config.json",
  "AGENTS.md",
] as const;
const DEVECO_AUTH_FILE = "auth.json";
const POSIX_EXECUTABLE_MODE_MASK = 0o111;

/** DevEco Code 探测所需的目录与文件检查依赖。 */
export interface DevecoDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** DevEco Code 探测所需的 CLI 可执行文件解析依赖。 */
export interface DevecoDetectProbeOptions {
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
 * 核验候选文件在磁盘上是否为真实存在的非符号链接常规文件（且其祖先无不安全符号链接）。
 *
 * @param candidatePath - 文件绝对路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实常规文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveRegularFile(
  candidatePath: string,
  inspectOpts: DevecoDetectInspectOptions,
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
 * 核验解析到的 `deveco` CLI 可执行文件满足安全实体要求：
 * - 允许 Homebrew / `npm -g` 在 PATH 中以软链指向真实可执行文件；
 * - 拒绝断链、目录、零字节空文件与 POSIX `0644` 不可执行文件误判为 `cli-only`。
 *
 * @param resolvedPath - 解析得到的 CLI 绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param probeOpts - CLI 探测依赖
 * @returns 满足合法可执行 DevEco CLI 证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveDevecoCliExecutable(
  resolvedPath: string,
  activePlatform: NodeJS.Platform,
  probeOpts: DevecoDetectProbeOptions,
): Promise<boolean> {
  const trimmed = resolvedPath.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  try {
    await fs.lstat(normalized);
  } catch (error) {
    if (isNotFoundError(error) && probeOpts.customResolveExecutableInjected) {
      return true;
    }
    return false;
  }

  try {
    await fs.realpath(normalized);
  } catch {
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
 * 解析 DevEco Code 数据目录下的 `auth.json` 候选路径：
 * 严格遵循 XDG Base Directory 规范校验 `$XDG_DATA_HOME`（非空、无 NUL、且满足目标平台严格绝对路径，
 * Windows 拒绝 `\drive-relative`），非法或未设置时回退至 `<homeDir>/.local/share/deveco/auth.json`。
 *
 * @param homeDir - 当前用户主目录
 * @param activePlatform - 目标操作系统平台
 * @returns `auth.json` 绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveDevecoAuthFilePath(
  homeDir: string,
  activePlatform: NodeJS.Platform,
): string {
  let pathApi: path.PlatformPath = path.posix;
  if (activePlatform === "win32") {
    pathApi = path.win32;
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (
    xdgDataHome &&
    !xdgDataHome.includes("\0") &&
    isStrictAbsoluteDevecoPath(xdgDataHome, activePlatform)
  ) {
    const normalizedXdgData = pathApi.normalize(xdgDataHome);
    return pathApi.join(normalizedXdgData, "deveco", DEVECO_AUTH_FILE);
  }
  return pathApi.join(homeDir, ".local", "share", "deveco", DEVECO_AUTH_FILE);
}

/**
 * 精准探测 DevEco Code（`deveco` CLI）安装状态，防止空目录、空 `skills/`、`logs`/`cache`/`.DS_Store`、
 * 软链、非法环境变量与 `0644`/空文件误报：
 * 1. 若解析后的配置根目录（`$DEVECO_CONFIG_DIR` → `$XDG_CONFIG_HOME/deveco` → `~/.config/deveco`）
 *    及祖先无不安全符号链接，且存在非软链常规 `deveco.json` / `deveco.jsonc` / `config.json` / `AGENTS.md`
 *    或含实质 `SKILL.md` 的非软链 `skills/`，判 `installed`；
 * 2. 若未指定自定义 `rootOverride`，核验数据目录 `$XDG_DATA_HOME/deveco/auth.json`
 *    （非绝对路径回退 `~/.local/share/deveco/auth.json`）存在非软链常规文件时判 `installed`；
 * 3. 仅当以上均不满足但 PATH 解析到真实非空、具可执行权限的 `deveco` CLI（兼容 Homebrew/`npm -g` 软链）
 *    时判 `cli-only`；其余返回 `not-installed`。
 *
 * @param platform - DevEco Code 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 目录与文件探测依赖
 * @param probeOpts - CLI 解析依赖
 * @param rootOverride - 可选的用户显式自定义根目录
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectDevecoInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: DevecoDetectInspectOptions,
  probeOpts: DevecoDetectProbeOptions,
  rootOverride?: string,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = resolveDetectionHomeDir(activePlatform);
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
    for (const fileName of DEVECO_CONFIG_FILES) {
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

  if (!rootOverride?.trim()) {
    const authFilePath = resolveDevecoAuthFilePath(homeDir, activePlatform);
    if (await isSubstantiveRegularFile(authFilePath, inspectOpts)) {
      return "installed";
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    const resolvedBinary = await probeOpts.resolveExecutable(candidate);
    if (
      resolvedBinary &&
      (await isSubstantiveDevecoCliExecutable(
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
