import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** PI-Desktop（`vastsa/pi-desktop`）内置平台唯一标识。 */
export const PI_DESKTOP_PLATFORM_ID = "pi-desktop";

/** PI-Desktop 共享全局规则文件名（位于 `~/.pi/agent/AGENTS.md`）。 */
export const PI_DESKTOP_GLOBAL_RULE_FILE_NAME = "AGENTS.md";

/** PI-Desktop MCP 目录名（位于 `<agentsDir>/servers`）。 */
export const PI_DESKTOP_SERVERS_SUBDIR_NAME = "servers";

/** PI-Desktop Skills 目录名（位于 `<agentsDir>/skills`）。 */
export const PI_DESKTOP_SKILLS_SUBDIR_NAME = "skills";

/** PI-Desktop 专属 SQLite 数据库文件名（位于数据目录 `<dataDir>/pi.sqlite`）。 */
export const PI_DESKTOP_SQLITE_FILE_NAME = "pi.sqlite";

const PI_DESKTOP_AGENTS_DIR_ENV_VARIABLE = "PI_DESKTOP_AGENTS_DIR";
const PI_DESKTOP_DATA_DIR_ENV_VARIABLE = "PI_DESKTOP_DATA_DIR";
const PI_DESKTOP_DEFAULT_AGENTS_DIR_NAME = ".agents";
const PI_DESKTOP_DEFAULT_DATA_DIR_NAME = ".pi-desktop";
const PI_DESKTOP_APP_DATA_FOLDER_NAME = "PI-Desktop";
const PI_DESKTOP_STORAGE_LOCATION_FILE_NAME = "storage-location.json";
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\/]+[\\/][^\\/]+/;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** PI-Desktop 路径解析可选依赖。 */
export interface PiDesktopPathsResolveOptions {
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
function getPiDesktopPathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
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
 * 检测原始路径值是否包含 `..` 路径穿越段（同时兼容 `/` 与 `\` 分隔符）。
 *
 * @param rawValue - 原始路径字符串
 * @returns 含 `..` 路径段时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function containsDotDotSegment(rawValue: string): boolean {
  const segments = rawValue.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === "..") {
      return true;
    }
  }
  return false;
}

/**
 * 展开 PI-Desktop 环境变量中的波浪号与 Windows 环境变量占位符：
 * - 所有 `replace` 均使用函数回调，防止 `homeDir`/环境变量含 `$&`/`$1` 时被误解析；
 * - POSIX（`darwin`/`linux`）严格仅匹配 `~` 与 `~/...`，严禁展开 `~\relative`；
 * - Windows（`win32`）允许 `~`、`~/...`、`~\...` 并展开 `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%`。
 *
 * @param rawValue - 原始路径字符串
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandPiDesktopPathTemplate(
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
 * - `win32` 仅接受带盘符绝对路径（`C:\...` / `C:/...`）或合法 UNC 路径（`\\server\share...`），
 *   拒绝无盘符驱动器相对路径（如 `\foo`、`/foo`、`C:foo`）；
 * - POSIX 平台采用 `path.posix.isAbsolute`。
 *
 * @param candidatePath - 候选路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 属于严格绝对路径时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isStrictAbsolutePiDesktopPath(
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
 * 拦截以 `~` 开头但通过 `..` 逃逸 `homeDir` 的波浪号路径穿越（如 `~/../sibling`、`~\..\sibling`）。
 *
 * @param rawValue - 展开前原始值
 * @param normalizedExpanded - 展开规范化后的绝对路径
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统平台
 * @returns 属于不安全波浪号穿越时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isUnsafeTildeTraversal(
  rawValue: string,
  normalizedExpanded: string,
  homeDir: string,
  targetPlatform: NodeJS.Platform,
): boolean {
  if (!rawValue.startsWith("~")) {
    return false;
  }
  if (containsDotDotSegment(rawValue)) {
    return true;
  }
  const pathApi = getPiDesktopPathApi(targetPlatform);
  const normalizedHome = pathApi.normalize(homeDir);
  const relativeToHome = pathApi.relative(normalizedHome, normalizedExpanded);
  return (
    relativeToHome === ".." ||
    relativeToHome.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativeToHome)
  );
}

/**
 * 检测候选路径是否已作为非目录条目存在（普通文件、符号链接等）；
 * 路径不存在（`ENOENT`）时返回 `false`，允许尚待初始化的目录通过校验。
 *
 * @param candidatePath - 候选目录路径
 * @returns 已存在且非目录（或无法安全读取 stat）时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isExistingNonDirectoryPath(candidatePath: string): boolean {
  try {
    const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
    if (stat === undefined) {
      return false;
    }
    return !stat.isDirectory();
  } catch {
    return true;
  }
}

/**
 * 校验单个 PI-Desktop 目录环境变量候选路径（如 `$PI_DESKTOP_AGENTS_DIR` / `$PI_DESKTOP_DATA_DIR`）：
 * 拒绝空值、NUL、`~/../` 穿越、非严格绝对路径、不安全软链与已存在的非目录文件。
 *
 * @param rawValue - 原始环境变量值
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 通过安全校验的绝对目录路径或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveGuardedStrictEnvDir(
  rawValue: string | undefined,
  options: PiDesktopPathsResolveOptions,
): string | null {
  const raw = rawValue?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getPiDesktopPathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const expanded = expandPiDesktopPathTemplate(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  if (!isStrictAbsolutePiDesktopPath(expanded, targetPlatform)) {
    return null;
  }
  const normalized = pathApi.normalize(expanded);
  if (isUnsafeTildeTraversal(raw, normalized, homeDir, targetPlatform)) {
    return null;
  }
  if (sameFamily && options.isUnsafeSymlink) {
    if (options.isUnsafeSymlink(normalized)) {
      return null;
    }
  }
  if (options.isNonDirectoryPath) {
    if (options.isNonDirectoryPath(normalized)) {
      return null;
    }
  } else if (sameFamily) {
    if (isExistingNonDirectoryPath(normalized)) {
      return null;
    }
  }
  return normalized;
}

/**
 * 校验并解析 `$PI_DESKTOP_AGENTS_DIR` 覆盖目录；未设置或非法时返回 `null`。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 合法的 `$PI_DESKTOP_AGENTS_DIR` 绝对路径或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveValidPiDesktopAgentsEnvDirWithGuard(
  options: PiDesktopPathsResolveOptions = {},
): string | null {
  const environment = options.environment ?? process.env;
  return resolveGuardedStrictEnvDir(
    environment[PI_DESKTOP_AGENTS_DIR_ENV_VARIABLE],
    options,
  );
}

/**
 * 解析 PI-Desktop 的权威 Agents 根目录路径（对齐 Magpie `piDesktopAgentsDir`）：
 * 1. `$PI_DESKTOP_AGENTS_DIR`（通过严格绝对路径、非穿越、非软链、非普通文件校验）；
 * 2. 默认 `~/.agents`（Windows `%USERPROFILE%\.agents`）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns PI-Desktop Agents 根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePiDesktopAgentsDirWithGuard(
  options: PiDesktopPathsResolveOptions = {},
): string {
  const validEnv = resolveValidPiDesktopAgentsEnvDirWithGuard(options);
  if (validEnv) {
    return validEnv;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getPiDesktopPathApi(targetPlatform);
  return pathApi.join(homeDir, PI_DESKTOP_DEFAULT_AGENTS_DIR_NAME);
}

/**
 * 解析 PI-Desktop 全局规则文件路径（固定 `~/.pi/agent/AGENTS.md`，Win `%USERPROFILE%\.pi\agent\AGENTS.md`，
 * 与 Pi 共享且不受 `PI_CODING_AGENT_DIR` 影响）。
 *
 * @param options - 平台与主目录参数
 * @returns PI-Desktop 全局规则文件绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePiDesktopGlobalRulePathWithGuard(
  options: Pick<PiDesktopPathsResolveOptions, "targetPlatform" | "homeDir"> = {},
): string {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getPiDesktopPathApi(targetPlatform);
  return pathApi.join(homeDir, ".pi", "agent", PI_DESKTOP_GLOBAL_RULE_FILE_NAME);
}

/**
 * 解析当前系统用于存放 `PI-Desktop/storage-location.json` 的应用配置父目录。
 *
 * @param targetPlatform - 目标操作系统平台
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @returns 应用配置父目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolvePiDesktopAppConfigParentDir(
  targetPlatform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  homeDir: string,
): string {
  if (targetPlatform === "darwin") {
    return path.posix.join(homeDir, "Library", "Application Support");
  }
  if (targetPlatform === "win32") {
    const appData = environment.APPDATA?.trim();
    if (appData && isStrictAbsolutePiDesktopPath(appData, "win32")) {
      return path.win32.normalize(appData);
    }
    return path.win32.join(homeDir, "AppData", "Roaming");
  }
  const xdgConfigHome = environment.XDG_CONFIG_HOME?.trim();
  if (
    xdgConfigHome &&
    !xdgConfigHome.includes("\0") &&
    isStrictAbsolutePiDesktopPath(xdgConfigHome, "linux")
  ) {
    return path.posix.normalize(xdgConfigHome);
  }
  return path.posix.join(homeDir, ".config");
}

/**
 * 解析 PI-Desktop 专属数据目录（存放 `pi.sqlite`，对齐 Magpie `sessions.PIDesktopDataIn`）：
 * 1. `$PI_DESKTOP_DATA_DIR`（严格绝对路径且通过安全校验；若非空但非法则返回 `null` 拒绝误回退）；
 * 2. `<appData>/PI-Desktop/storage-location.json`（若存在且非软链，读取 `version === 1` 的严格绝对 `roots.data`；
 *    若文件损坏或格式不合法则返回 `null` fail-closed）；
 * 3. 默认 `~/.pi-desktop`（Windows `%USERPROFILE%\.pi-desktop`）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns PI-Desktop 专属数据目录绝对路径；配置损坏或 env 非法时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePiDesktopDataDirWithGuard(
  options: PiDesktopPathsResolveOptions = {},
): string | null {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getPiDesktopPathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const rawEnvDataDir = environment[PI_DESKTOP_DATA_DIR_ENV_VARIABLE]?.trim();
  if (rawEnvDataDir) {
    return resolveGuardedStrictEnvDir(rawEnvDataDir, options);
  }

  const appConfigParent = resolvePiDesktopAppConfigParentDir(
    targetPlatform,
    environment,
    homeDir,
  );
  const storageLocationPath = pathApi.join(
    appConfigParent,
    PI_DESKTOP_APP_DATA_FOLDER_NAME,
    PI_DESKTOP_STORAGE_LOCATION_FILE_NAME,
  );

  if (sameFamily) {
    try {
      const stat = fs.lstatSync(storageLocationPath, { throwIfNoEntry: false });
      if (stat !== undefined) {
        if (stat.isSymbolicLink() || !stat.isFile()) {
          return null;
        }
        if (options.isUnsafeSymlink && options.isUnsafeSymlink(storageLocationPath)) {
          return null;
        }
        const rawBytes = fs.readFileSync(storageLocationPath);
        const decoded = STRICT_UTF8_DECODER.decode(rawBytes);
        const parsed: unknown = JSON.parse(decoded);
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          (parsed as { version?: unknown }).version !== 1
        ) {
          return null;
        }
        const roots = (parsed as { roots?: unknown }).roots;
        if (!roots || typeof roots !== "object" || Array.isArray(roots)) {
          return null;
        }
        const rawDataRoot = (roots as { data?: unknown }).data;
        if (typeof rawDataRoot !== "string" || rawDataRoot.includes("\0")) {
          return null;
        }
        const trimmedDataRoot = rawDataRoot.trim();
        if (!isStrictAbsolutePiDesktopPath(trimmedDataRoot, targetPlatform)) {
          return null;
        }
        const normalizedDataRoot = pathApi.normalize(trimmedDataRoot);
        if (
          options.isUnsafeSymlink &&
          options.isUnsafeSymlink(normalizedDataRoot)
        ) {
          return null;
        }
        if (isExistingNonDirectoryPath(normalizedDataRoot)) {
          return null;
        }
        return normalizedDataRoot;
      }
    } catch {
      return null;
    }
  }

  return pathApi.join(homeDir, PI_DESKTOP_DEFAULT_DATA_DIR_NAME);
}
