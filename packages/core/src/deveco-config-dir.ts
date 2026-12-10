import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** DevEco Code 内置平台唯一标识。 */
export const DEVECO_PLATFORM_ID = "deveco";

const DEVECO_CONFIG_DIR_ENV_VARIABLE = "DEVECO_CONFIG_DIR";
const XDG_CONFIG_HOME_ENV_VARIABLE = "XDG_CONFIG_HOME";
const DEVECO_SUBDIR_NAME = "deveco";
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\/]+[\\/][^\\/]+/;

/** DevEco Code 配置根目录解析可选依赖。 */
export interface DevecoConfigDirResolveOptions {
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
function getDevecoPathApi(targetPlatform: NodeJS.Platform): path.PlatformPath {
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
 * 展开环境变量中的波浪号及 Windows 环境变量占位符：
 * - 所有 `String.prototype.replace` 均使用函数回调，防止路径含 `$&`/`$1` 时被误转义；
 * - POSIX（`darwin`/`linux`）严格仅匹配 `~` 或 `~/...`，严禁展开 `~\relative`；
 * - Windows（`win32`）允许 `~`、`~/...` 与 `~\...`，并展开 `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%`。
 *
 * @param rawValue - 原始环境变量值
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandDevecoPathTemplate(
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
export function isStrictAbsoluteDevecoPath(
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
 * 检查候选配置根目录在磁盘上是否已存在但并非目录（如普通文件、符号链接或设备节点）。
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
 * 校验单个环境变量候选路径（支持可选子目录拼接），拒绝空值、NUL 字符、
 * 非严格绝对路径、祖先/末级不安全软链与已存在的非目录文件。
 *
 * @param rawValue - 原始环境变量值
 * @param subdirectory - 可选拼接子目录（如 `XDG_CONFIG_HOME` 下的 `"deveco"`）
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 通过安全校验的绝对目录路径或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveGuardedEnvCandidate(
  rawValue: string | undefined,
  subdirectory: string | undefined,
  options: DevecoConfigDirResolveOptions,
): string | null {
  const raw = rawValue?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getDevecoPathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const expanded = expandDevecoPathTemplate(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  if (!isStrictAbsoluteDevecoPath(expanded, targetPlatform)) {
    return null;
  }
  const baseNormalized = pathApi.normalize(expanded);
  let candidate = baseNormalized;
  if (subdirectory) {
    candidate = pathApi.join(baseNormalized, subdirectory);
  }

  if (sameFamily && options.isUnsafeSymlink) {
    if (
      options.isUnsafeSymlink(baseNormalized) ||
      options.isUnsafeSymlink(candidate)
    ) {
      return null;
    }
  }
  if (options.isNonDirectoryPath) {
    if (
      options.isNonDirectoryPath(baseNormalized) ||
      options.isNonDirectoryPath(candidate)
    ) {
      return null;
    }
  } else if (sameFamily) {
    if (
      isExistingNonDirectoryPath(baseNormalized) ||
      isExistingNonDirectoryPath(candidate)
    ) {
      return null;
    }
  }
  return candidate;
}

/**
 * 按优先级校验并解析 DevEco Code 环境变量覆盖根目录：
 * 1. `$DEVECO_CONFIG_DIR`；
 * 2. `$XDG_CONFIG_HOME/deveco`。
 * 任一候选非法（相对路径、POSIX `~\`、Win 无盘符 `\foo`、NUL、普通文件或不安全软链）时安全跳过。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 合法的环境变量覆盖绝对路径；均未设置或均不合法时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveValidDevecoEnvDirWithGuard(
  options: DevecoConfigDirResolveOptions = {},
): string | null {
  const environment = options.environment ?? process.env;

  const explicit = resolveGuardedEnvCandidate(
    environment[DEVECO_CONFIG_DIR_ENV_VARIABLE],
    undefined,
    options,
  );
  if (explicit) {
    return explicit;
  }

  return resolveGuardedEnvCandidate(
    environment[XDG_CONFIG_HOME_ENV_VARIABLE],
    DEVECO_SUBDIR_NAME,
    options,
  );
}

/**
 * 解析 DevEco Code 的权威配置根目录路径（对齐 Magpie `devecoDir`）：
 * 1. `$DEVECO_CONFIG_DIR`（通过严格绝对路径、非软链、非普通文件校验）；
 * 2. `$XDG_CONFIG_HOME/deveco`（同上校验）；
 * 3. 默认 `~/.config/deveco`（Windows `%USERPROFILE%\.config\deveco`）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 解析后的 DevEco Code 配置根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveDevecoConfigDirWithGuard(
  options: DevecoConfigDirResolveOptions = {},
): string {
  const validEnvDir = resolveValidDevecoEnvDirWithGuard(options);
  if (validEnvDir) {
    return validEnvDir;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getDevecoPathApi(targetPlatform);
  return pathApi.join(homeDir, ".config", DEVECO_SUBDIR_NAME);
}
