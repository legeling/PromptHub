import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** StepCode（阶跃星辰）内置平台唯一标识。 */
export const STEPCODE_PLATFORM_ID = "stepcode";

/** StepCode 全局规则文件名。 */
export const STEPCODE_GLOBAL_RULE_FILE_NAME = "AGENTS.md";

/** StepCode 同目录高优先级只读覆写规则文件名。 */
export const STEPCODE_GLOBAL_RULE_OVERRIDE_FILE_NAME = "AGENTS.override.md";

const STEP_CODING_AGENT_DIR_ENV_VARIABLE = "STEP_CODING_AGENT_DIR";
const STEPCODE_CONFIG_DIR_ENV_VARIABLE = "STEPCODE_CONFIG_DIR";
const STEPCODE_DEFAULT_DIR_NAME = ".stepcode";
const STEPCODE_AGENT_SUBDIR_NAME = "agent";
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\/]+[\\/][^\\/]+/;
const WINDOWS_DRIVE_RELATIVE_PATTERN = /^[A-Za-z]:/;

/** StepCode 解析结果：同时提供配置根目录与规则所在 agent 目录。 */
export interface StepCodeResolvedPaths {
  configDir: string;
  agentDir: string;
  source: "step-coding-agent-dir" | "stepcode-config-dir" | "default";
}

/** StepCode 路径解析可选依赖。 */
export interface StepCodePathsResolveOptions {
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
function getStepCodePathApi(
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
 * 展开 StepCode 环境变量中的波浪号及 Windows 环境变量占位符：
 * - 所有 `replace` 替换均采用函数回调，防止 `homeDir` 或环境变量含 `$&`/`$1` 时被误解析；
 * - POSIX（`darwin`/`linux`）仅展开 `~` 与 `~/...`，严禁展开 `~\relative`；
 * - Windows（`win32`）展开 `~`、`~/...`、`~\...` 及 `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%`。
 *
 * @param rawValue - 原始路径字符串
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandStepCodePathTemplate(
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
export function isStrictAbsoluteStepCodePath(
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
 * 检测候选路径是否已作为非目录文件系统条目存在（如普通文件、FIFO、Socket 或符号链接）；
 * 当路径不存在（`ENOENT`）时返回 `false`，允许尚待初始化的目录通过校验。
 *
 * @param candidatePath - 候选目录路径
 * @returns 存在且非目录（或无法安全读取 stat）时返回 `true`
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
 * 校验 StepCode 配置根与 agent 目录均不含不安全符号链接且不是已存在的普通文件。
 *
 * @param configDir - 配置根目录
 * @param agentDir - Rules 所在 agent 目录
 * @param options - 安全校验依赖
 * @param sameFamily - 目标平台与宿主机是否同文件系统族
 * @returns 安全可用时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function areStepCodeDirsSafe(
  configDir: string,
  agentDir: string,
  options: StepCodePathsResolveOptions,
  sameFamily: boolean,
): boolean {
  if (sameFamily && options.isUnsafeSymlink) {
    if (
      options.isUnsafeSymlink(configDir) ||
      options.isUnsafeSymlink(agentDir)
    ) {
      return false;
    }
  }
  if (options.isNonDirectoryPath) {
    if (
      options.isNonDirectoryPath(configDir) ||
      options.isNonDirectoryPath(agentDir)
    ) {
      return false;
    }
  } else if (sameFamily) {
    if (
      isExistingNonDirectoryPath(configDir) ||
      isExistingNonDirectoryPath(agentDir)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 检测原始路径值中是否包含 `..` 路径穿越段（同时兼容 `/` 与 `\` 分隔符）。
 *
 * @param rawValue - 原始或展开前路径字符串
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
 * 拦截以 `~` 开头但通过 `..` 逃逸 `homeDir` 的波浪号路径穿越（如 `~/../sibling`、`~\..\sibling`）。
 *
 * @param rawValue - 展开前的原始环境变量值
 * @param normalizedExpanded - 展开并规范化后的绝对路径
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统平台
 * @returns 属于不安全的波浪号穿越路径时返回 `true`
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
  const pathApi = getStepCodePathApi(targetPlatform);
  const normalizedHome = pathApi.normalize(homeDir);
  const relativeToHome = pathApi.relative(normalizedHome, normalizedExpanded);
  return (
    relativeToHome === ".." ||
    relativeToHome.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativeToHome)
  );
}

/**
 * 将 `$STEPCODE_CONFIG_DIR` 的相对目录名安全解析于用户主目录下（对齐 Magpie `at.join(custom)`）：
 * - 拒绝任何 `..` 路径穿越段、`.` 或空相对路径；
 * - 拒绝未展开的 `~` 前缀（例如 POSIX 下的 `~\relative`）；
 * - 拒绝 Windows 无盘符驱动器相对路径（`\foo`、`/foo`、`C:foo`）；
 * - 校验最终路径严格位于 `homeDir` 内部。
 *
 * @param expandedValue - 已展开模板的非绝对路径值
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统平台
 * @returns 通过安全校验的绝对目录路径或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveSafeRelativeStepCodeConfigDir(
  expandedValue: string,
  homeDir: string,
  targetPlatform: NodeJS.Platform,
): string | null {
  if (expandedValue.startsWith("~")) {
    return null;
  }
  if (targetPlatform === "win32") {
    if (
      expandedValue.startsWith("/") ||
      expandedValue.startsWith("\\") ||
      WINDOWS_DRIVE_RELATIVE_PATTERN.test(expandedValue)
    ) {
      return null;
    }
  }
  if (containsDotDotSegment(expandedValue)) {
    return null;
  }
  const pathApi = getStepCodePathApi(targetPlatform);
  const normalizedHome = pathApi.normalize(homeDir);
  const candidate = pathApi.normalize(pathApi.join(normalizedHome, expandedValue));
  const relativeToHome = pathApi.relative(normalizedHome, candidate);
  if (
    !relativeToHome ||
    relativeToHome === "." ||
    relativeToHome === ".." ||
    relativeToHome.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativeToHome)
  ) {
    return null;
  }
  return candidate;
}

/**
 * 校验并解析 `$STEP_CODING_AGENT_DIR`：
 * 仅接受严格绝对路径，通过软链与非目录校验后返回 `configDir = dirname(agentDir)`、`agentDir = normalized`。
 *
 * @param rawValue - 原始 `$STEP_CODING_AGENT_DIR` 值
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 解析结果或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveFromStepCodingAgentDir(
  rawValue: string | undefined,
  options: StepCodePathsResolveOptions,
): StepCodeResolvedPaths | null {
  const raw = rawValue?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getStepCodePathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const expanded = expandStepCodePathTemplate(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  if (!isStrictAbsoluteStepCodePath(expanded, targetPlatform)) {
    return null;
  }
  const agentDir = pathApi.normalize(expanded);
  if (isUnsafeTildeTraversal(raw, agentDir, homeDir, targetPlatform)) {
    return null;
  }
  const configDir = pathApi.dirname(agentDir);
  if (!areStepCodeDirsSafe(configDir, agentDir, options, sameFamily)) {
    return null;
  }
  return {
    configDir,
    agentDir,
    source: "step-coding-agent-dir",
  };
}

/**
 * 校验并解析 `$STEPCODE_CONFIG_DIR`：
 * 支持严格绝对路径或无 `..` 路径穿越的安全相对目录名（拼于 `homeDir` 下），
 * 通过软链与非目录校验后返回 `configDir` 与 `agentDir = <configDir>/agent`。
 *
 * @param rawValue - 原始 `$STEPCODE_CONFIG_DIR` 值
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 解析结果或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveFromStepCodeConfigDir(
  rawValue: string | undefined,
  options: StepCodePathsResolveOptions,
): StepCodeResolvedPaths | null {
  const raw = rawValue?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getStepCodePathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  const expanded = expandStepCodePathTemplate(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  let configDir: string | null = null;
  if (isStrictAbsoluteStepCodePath(expanded, targetPlatform)) {
    const normalizedConfigDir = pathApi.normalize(expanded);
    if (
      isUnsafeTildeTraversal(raw, normalizedConfigDir, homeDir, targetPlatform)
    ) {
      return null;
    }
    configDir = normalizedConfigDir;
  } else {
    configDir = resolveSafeRelativeStepCodeConfigDir(
      expanded,
      homeDir,
      targetPlatform,
    );
  }
  if (!configDir) {
    return null;
  }
  const agentDir = pathApi.join(configDir, STEPCODE_AGENT_SUBDIR_NAME);
  if (!areStepCodeDirsSafe(configDir, agentDir, options, sameFamily)) {
    return null;
  }
  return {
    configDir,
    agentDir,
    source: "stepcode-config-dir",
  };
}

/**
 * 按优先级校验并解析 StepCode 环境变量覆盖路径：
 * 1. `$STEP_CODING_AGENT_DIR`（严格绝对路径，`configDir = dirname(agentDir)`）；
 * 2. `$STEPCODE_CONFIG_DIR`（严格绝对路径或安全相对名拼于 `homeDir` 下，`agentDir = <configDir>/agent`）。
 * 任一候选非法时安全跳过；均未设置或均不合法时返回 `null`。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 合法的环境变量覆盖路径对或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveValidStepCodeEnvPathsWithGuard(
  options: StepCodePathsResolveOptions = {},
): StepCodeResolvedPaths | null {
  const environment = options.environment ?? process.env;

  const fromAgentDir = resolveFromStepCodingAgentDir(
    environment[STEP_CODING_AGENT_DIR_ENV_VARIABLE],
    options,
  );
  if (fromAgentDir) {
    return fromAgentDir;
  }

  return resolveFromStepCodeConfigDir(
    environment[STEPCODE_CONFIG_DIR_ENV_VARIABLE],
    options,
  );
}

/**
 * 解析 StepCode 的权威配置根目录与 agent 规则目录（对齐 Magpie `stepcodeDir` 与 `targets.go`）：
 * 1. `$STEP_CODING_AGENT_DIR` → `configDir = dirname(...)`、`agentDir = ...`；
 * 2. `$STEPCODE_CONFIG_DIR` → `configDir = <custom>`（绝对路径或安全相对名拼于 `homeDir`）、`agentDir = <configDir>/agent`；
 * 3. 默认 `~/.stepcode`（Win `%USERPROFILE%\.stepcode`）与 `<configDir>/agent`。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns 解析后的 `configDir`、`agentDir` 与来源标识
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodePathsWithGuard(
  options: StepCodePathsResolveOptions = {},
): StepCodeResolvedPaths {
  const validEnv = resolveValidStepCodeEnvPathsWithGuard(options);
  if (validEnv) {
    return validEnv;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getStepCodePathApi(targetPlatform);
  const configDir = pathApi.join(homeDir, STEPCODE_DEFAULT_DIR_NAME);
  return {
    configDir,
    agentDir: pathApi.join(configDir, STEPCODE_AGENT_SUBDIR_NAME),
    source: "default",
  };
}

/**
 * 解析 StepCode 配置根目录绝对路径（带可选软链/非目录守卫注入）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns StepCode 配置根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodeConfigDirWithGuard(
  options: StepCodePathsResolveOptions = {},
): string {
  return resolveStepCodePathsWithGuard(options).configDir;
}

/**
 * 解析 StepCode 全局 Rules 所在 `agentDir` 绝对路径（带可选软链/非目录守卫注入）。
 *
 * @param options - 平台、环境变量、主目录与安全校验依赖
 * @returns StepCode `agentDir` 绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodeAgentDirWithGuard(
  options: StepCodePathsResolveOptions = {},
): string {
  return resolveStepCodePathsWithGuard(options).agentDir;
}
