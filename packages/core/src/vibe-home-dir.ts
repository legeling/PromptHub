import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Mistral Vibe 内置平台唯一标识。 */
export const VIBE_PLATFORM_ID = "vibe";

const VIBE_HOME_ENV_VARIABLE = "VIBE_HOME";
const VIBE_FOLDER_NAME = ".vibe";
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\/]+[\\/][^\\/]+/;

/** Mistral Vibe 主目录解析可选依赖。 */
export interface VibeHomeDirResolveOptions {
  targetPlatform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  homeDir?: string;
  isUnsafeSymlink?: (candidatePath: string) => boolean;
  isNonDirectoryPath?: (candidatePath: string) => boolean;
}

/**
 * 按目标平台返回对应的 Node 路径操作模块（`win32` 返回 `path.win32`，其余返回 `path.posix`）。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 对应平台的 path 实现
 * @throws {never} 本函数不主动抛出异常
 */
function getVibePathApi(targetPlatform: NodeJS.Platform): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 判断目标操作系统与当前宿主机是否属于同一文件系统族（POSIX 族或 Windows）。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 同一文件系统族时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSameFilesystemFamily(targetPlatform: NodeJS.Platform): boolean {
  if (targetPlatform === process.platform) {
    return true;
  }
  return targetPlatform !== "win32" && process.platform !== "win32";
}

/**
 * 展开 `$VIBE_HOME` 中的波浪号及 Windows 环境变量占位符：
 * - POSIX（`darwin`/`linux`）严格仅匹配 `~` 或 `~/...`，严禁把 `~\relative` 误展开为绝对路径；
 * - Windows（`win32`）允许 `~`、`~/...` 与 `~\...`，并展开 `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%`。
 *
 * @param rawValue - 原始路径字符串
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandVibePathTemplate(
  rawValue: string,
  homeDir: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform,
): string {
  let homePrefixPattern = POSIX_HOME_PREFIX_PATTERN;
  if (targetPlatform === "win32") {
    homePrefixPattern = WINDOWS_HOME_PREFIX_PATTERN;
  }
  const expandedHome = rawValue.replace(homePrefixPattern, () => homeDir);
  if (targetPlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    environment.APPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => homeDir)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
}

/**
 * 严格判定展开后的路径是否为目标平台的绝对路径：
 * - `win32` 拒绝无盘符驱动器相对路径（如 `\currentdrive` 或 `/foo`），仅接受带盘符绝对路径（`C:\...` / `C:/...`）
 *   或合法 UNC 路径（`\\server\share...`）；
 * - POSIX 平台采用 `path.posix.isAbsolute`。
 *
 * @param candidatePath - 展开后的候选路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 属于严格绝对路径时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isStrictAbsoluteVibePath(
  candidatePath: string,
  targetPlatform: NodeJS.Platform,
): boolean {
  if (targetPlatform === "win32") {
    return (
      WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(candidatePath) ||
      WINDOWS_UNC_ABSOLUTE_PATTERN.test(candidatePath)
    );
  }
  return path.posix.isAbsolute(candidatePath);
}

/**
 * 检查候选主目录在磁盘上是否已存在但并非目录（如普通文件、符号链接或设备节点）。
 * 尚不存在的路径返回 `false`（允许按需首次创建）；元数据读取异常时 fail-closed 返回 `true`。
 *
 * @param candidatePath - 候选绝对路径
 * @returns 已存在且非目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isExistingNonDirectoryPath(candidatePath: string): boolean {
  try {
    const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
    if (!stat) {
      return false;
    }
    return !stat.isDirectory();
  } catch {
    return true;
  }
}

/**
 * 校验并解析 `$VIBE_HOME` 环境变量指向的安全绝对目录路径：
 * 拒绝空值、NUL 字符、POSIX `~\` 相对路径、非绝对路径、祖先/末级不安全符号链接与已存在的非目录文件。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 合法的 `$VIBE_HOME` 绝对路径；未设置或校验不通过时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveValidVibeHomeEnvDirWithGuard(
  options: VibeHomeDirResolveOptions = {},
): string | null {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getVibePathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const raw = environment[VIBE_HOME_ENV_VARIABLE]?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const expanded = expandVibePathTemplate(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  if (!isStrictAbsoluteVibePath(expanded, targetPlatform)) {
    return null;
  }
  const candidate = pathApi.normalize(expanded);
  if (
    sameFamily &&
    options.isUnsafeSymlink &&
    options.isUnsafeSymlink(candidate)
  ) {
    return null;
  }
  if (
    (options.isNonDirectoryPath && options.isNonDirectoryPath(candidate)) ||
    (sameFamily &&
      !options.isNonDirectoryPath &&
      isExistingNonDirectoryPath(candidate))
  ) {
    return null;
  }
  return candidate;
}

/**
 * 解析 Mistral Vibe 的权威主目录路径（对齐 Magpie `vibeDir` 与 `vibe/utils/vibe_home.py`）：
 * 1. `$VIBE_HOME`（通过平台波浪号、绝对路径、无不安全软链与非普通文件校验）；
 * 2. 回退默认 `~/.vibe`（Windows `%USERPROFILE%\.vibe`）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 解析后的 Mistral Vibe 主目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveVibeHomeDirWithGuard(
  options: VibeHomeDirResolveOptions = {},
): string {
  const validEnvDir = resolveValidVibeHomeEnvDirWithGuard(options);
  if (validEnvDir) {
    return validEnvDir;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getVibePathApi(targetPlatform);
  return pathApi.join(homeDir, VIBE_FOLDER_NAME);
}
