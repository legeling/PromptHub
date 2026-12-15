import fs from "node:fs";
import os from "os";
import path from "path";

import {
  getPlatformGlobalRuleTemplate,
  getPlatformRootEnvironmentVariables,
  getPlatformRootTemplate,
  type SkillPlatform,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import {
  MINIMAX_CODE_PLATFORM_ID,
  resolveMiniMaxCodeDataDirWithGuard,
  type MiniMaxDataDirResolveOptions,
} from "./minimax-data-dir";
import {
  resolveValidVibeHomeEnvDirWithGuard,
  resolveVibeHomeDirWithGuard,
  VIBE_PLATFORM_ID,
  type VibeHomeDirResolveOptions,
} from "./vibe-home-dir";
import {
  DEVECO_PLATFORM_ID,
  resolveDevecoConfigDirWithGuard,
  resolveValidDevecoEnvDirWithGuard,
  type DevecoConfigDirResolveOptions,
} from "./deveco-config-dir";
import {
  resolveStepCodePathsWithGuard,
  resolveValidStepCodeEnvPathsWithGuard,
  STEPCODE_GLOBAL_RULE_FILE_NAME,
  STEPCODE_PLATFORM_ID,
  type StepCodePathsResolveOptions,
  type StepCodeResolvedPaths,
} from "./stepcode-paths";
import {
  PI_DESKTOP_PLATFORM_ID,
  resolvePiDesktopAgentsDirWithGuard,
  resolvePiDesktopDataDirWithGuard,
  resolveValidPiDesktopAgentsEnvDirWithGuard,
  type PiDesktopPathsResolveOptions,
} from "./pi-desktop-paths";
import {
  collectProtectedContextRuleFileNames,
  resolveSettingsContextRuleFileName,
} from "./rules-context-filename";

const MACOS_SYSTEM_SYMLINK_TARGETS: Readonly<Record<string, string>> = {
  "/var": "/private/var",
  "/tmp": "/private/tmp",
  "/etc": "/private/etc",
};
const WINDOWS_PATH_SEPARATOR_PATTERN = /[\\/]+/;
const POSIX_PATH_SEPARATOR_PATTERN = /\/+/;
const HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const ASCII_CONTROL_CHAR_MAX = 0x1f;
const ASCII_DEL_CHAR_CODE = 0x7f;

/**
 * 判断字符串是否包含 ASCII 控制字符（0x00–0x1F 或 0x7F），拦截 NUL、换行等非法路径载荷。
 *
 * @param value - 待检查的路径字符串
 * @returns 包含任意控制字符时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= ASCII_CONTROL_CHAR_MAX || code === ASCII_DEL_CHAR_CODE) {
      return true;
    }
  }
  return false;
}

/**
 * 判断指定路径节点是否为 macOS 合法的系统根符号链接（如 `/var -> /private/var`、
 * `/tmp -> /private/tmp`、`/etc -> /private/etc`），避免误伤系统临时目录与标准系统路径。
 *
 * @param candidatePath - 当前遍历到的祖先路径
 * @returns 属于已验证的 macOS 系统符号根时返回 `true`
 * @throws {Error} 本函数不主动抛出异常
 */
function isAllowedMacSystemSymlink(candidatePath: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = MACOS_SYSTEM_SYMLINK_TARGETS[candidatePath];
  if (!expectedTarget) {
    return false;
  }
  try {
    return fs.realpathSync(candidatePath) === expectedTarget;
  } catch {
    return false;
  }
}

/**
 * 检查环境变量自定义根目录及其所有已存在的非系统祖先段中是否包含符号链接。
 * 合法跳过 macOS 系统符号根（`/var`、`/tmp`、`/etc`）；若任意自定义祖先目录或末级节点
 * 为符号链接，或在检查过程中出现无法核验的文件系统错误，均 fail-closed 返回 `true`。
 *
 * @param candidatePath - 待检查的绝对路径
 * @returns 存在不安全符号链接或无法核验时返回 `true`
 * @throws {Error} 本函数不主动抛出异常
 */
export function hasUnsafeEnvironmentRootSymlink(candidatePath: string): boolean {
  const normalized = path.normalize(candidatePath);
  const parsed = path.parse(normalized);
  if (!parsed.root) {
    return true;
  }
  const remainder = normalized.slice(parsed.root.length);
  let separatorPattern = POSIX_PATH_SEPARATOR_PATTERN;
  if (process.platform === "win32") {
    separatorPattern = WINDOWS_PATH_SEPARATOR_PATTERN;
  }
  const segments = remainder.split(separatorPattern).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    } catch {
      return true;
    }
    if (!stat) {
      return false;
    }
    if (stat.isSymbolicLink()) {
      if (isAllowedMacSystemSymlink(cursor)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * 按目标操作系统展开路径模板中的主目录与 Windows 环境变量占位符：
 * - `~` 仅匹配整段前缀（`/^~(?=$|[\\/])/`），拒绝把 `~other/file` 误展开为绝对路径；
 * - 仅当 `targetPlatform === "win32"` 时展开 `%USERPROFILE%`、`%APPDATA%` 与 `%LOCALAPPDATA%`
 *   （并使用 `path.win32.join` 构造默认值以避免混合分隔符），POSIX 平台保留字面量目录名。
 *
 * @param template - 原始路径模板或环境变量值
 * @param home - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function resolvePlatformPath(
  template: string,
  home = os.homedir(),
  environment: NodeJS.ProcessEnv = process.env,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const expandedHome = template.replace(HOME_PREFIX_PATTERN, () => home);
  if (targetPlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    environment.APPDATA?.trim() || path.win32.join(home, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    path.win32.join(home, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, () => home)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
}

/**
 * 按目标平台返回对应的 Node 路径操作模块（`win32` 返回 `path.win32`，其余平台返回 `path.posix`）。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 对应平台的 path 实现
 * @throws {never} 本函数不主动抛出异常
 */
function getPlatformPathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 解析平台声明的外部 MCP 配置文件路径环境变量（如 Cline 的 `CLINE_MCP_SETTINGS_PATH`）。
 * 仅接受非空、无 NUL 字符的绝对路径，且必须通过祖先与末级软链安全校验（与 `hasUnsafeEnvironmentRootSymlink` 同源），
 * 同时拒绝目录或非常规文件；任一校验未通过时返回 `null` 以安全回退至平台默认 MCP 路径。
 *
 * @param platform - 平台定义
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统平台
 * @returns 通过安全校验的绝对 MCP 配置文件路径或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveEnvironmentMcpFilePath(
  platform: SkillPlatform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  targetPlatform: NodeJS.Platform = process.platform,
): string | null {
  const envVar = platform.mcpPathEnvironmentVariable?.trim();
  if (!envVar) {
    return null;
  }
  const raw = environment[envVar]?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const expanded = resolvePlatformPath(
    raw,
    homeDir,
    environment,
    targetPlatform,
  );
  const pathApi = getPlatformPathApi(targetPlatform);
  if (!pathApi.isAbsolute(expanded)) {
    return null;
  }
  const candidate = pathApi.normalize(expanded);
  if (pathApi.dirname(candidate) === candidate) {
    return null;
  }
  if (targetPlatform === process.platform) {
    if (hasUnsafeEnvironmentRootSymlink(candidate)) {
      return null;
    }
    try {
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return candidate;
}

function getPlatformOsKey(
  platform: NodeJS.Platform = process.platform,
): SkillPlatformOsKey {
  if (platform === "darwin" || platform === "win32") {
    return platform;
  }

  return "linux";
}

function isSameFilesystemFamily(targetPlatform: NodeJS.Platform): boolean {
  if (targetPlatform === process.platform) {
    return true;
  }
  return targetPlatform !== "win32" && process.platform !== "win32";
}

function isEnvironmentRootEnabledOnPlatform(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform,
): boolean {
  if (getPlatformRootEnvironmentVariables(platform).length === 0) {
    return false;
  }
  if (!platform.rootEnvironmentPlatforms) {
    return true;
  }
  return platform.rootEnvironmentPlatforms.includes(
    getPlatformOsKey(targetPlatform),
  );
}

/**
 * 按平台声明的有序根目录环境变量候选列表（`rootEnvironmentVariables` 优先，兼容单变量 `rootEnvironmentVariable`）
 * 依次校验并返回首个合法且通过软链安全检查的绝对根目录路径。
 * 空串、纯空白、含控制字符、非法相对路径（未启用 `environmentRootRelativeToCwd`）或命中不安全软链的候选
 * 会安全跳过并降级至下一个候选；均未命中时返回 `null`。
 *
 * @param platform - 平台定义
 * @param targetPlatform - 目标操作系统平台
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @param cwd - 相对路径解析基准目录（仅 `environmentRootRelativeToCwd` 为真时生效）
 * @returns 通过安全校验的环境变量根目录绝对路径；无合法候选时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePlatformEnvironmentRootDir(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  cwd = process.cwd(),
): string | null {
  if (!isEnvironmentRootEnabledOnPlatform(platform, targetPlatform)) {
    return null;
  }

  const candidates = getPlatformRootEnvironmentVariables(platform);
  const pathApi = getPlatformPathApi(targetPlatform);
  const sameFilesystemFamily = isSameFilesystemFamily(targetPlatform);

  for (const variableName of candidates) {
    const rawValue = environment[variableName];
    if (!rawValue || containsControlCharacter(rawValue)) {
      continue;
    }

    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const expanded = resolvePlatformPath(
      trimmed,
      homeDir,
      environment,
      targetPlatform,
    );
    if (pathApi.isAbsolute(expanded)) {
      let candidate = pathApi.normalize(expanded);
      if (platform.rootEnvironmentSubdirectory) {
        candidate = pathApi.join(
          candidate,
          platform.rootEnvironmentSubdirectory,
        );
      }
      if (
        !sameFilesystemFamily ||
        !hasUnsafeEnvironmentRootSymlink(candidate)
      ) {
        return candidate;
      }
      continue;
    }

    if (platform.environmentRootRelativeToCwd) {
      let resolvedRelative = pathApi.resolve(cwd, expanded);
      if (platform.rootEnvironmentSubdirectory) {
        resolvedRelative = pathApi.resolve(
          cwd,
          expanded,
          platform.rootEnvironmentSubdirectory,
        );
      }
      if (
        !sameFilesystemFamily ||
        !hasUnsafeEnvironmentRootSymlink(resolvedRelative)
      ) {
        return resolvedRelative;
      }
    }
  }

  return null;
}

/**
 * 解析 MiniMax Code 数据根目录（注入 `hasUnsafeEnvironmentRootSymlink` 软链防护），
 * 供 Core、CLI 与 Desktop 全链路共享单一路径真相来源。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns 解析后的 MiniMax Code 数据根目录路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveMiniMaxCodeDataDir(
  options: Omit<MiniMaxDataDirResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolveMiniMaxCodeDataDirWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

/**
 * 解析 Mistral Vibe 主目录（注入 `hasUnsafeEnvironmentRootSymlink` 软链防护），
 * 供 Core、CLI 与 Desktop 全链路共享单一路径真相来源。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns 解析后的 Mistral Vibe 主目录路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveVibeHomeDir(
  options: Omit<VibeHomeDirResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolveVibeHomeDirWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

/**
 * 解析 DevEco Code 配置根目录（注入 `hasUnsafeEnvironmentRootSymlink` 软链防护），
 * 按 `$DEVECO_CONFIG_DIR` → `$XDG_CONFIG_HOME/deveco` → `~/.config/deveco` 解析，
 * 供 Core、CLI 与 Desktop 全链路共享单一路径真相来源。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns 解析后的 DevEco Code 配置根目录路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveDevecoConfigDir(
  options: Omit<DevecoConfigDirResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolveDevecoConfigDirWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

/**
 * 解析 StepCode 配置根目录与 Rules 所在 `agentDir`（注入 `hasUnsafeEnvironmentRootSymlink` 软链防护），
 * 按 `$STEP_CODING_AGENT_DIR` → `$STEPCODE_CONFIG_DIR` → `~/.stepcode` 解析，
 * 供 Core、CLI 与 Desktop 全链路共享单一路径真相来源。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns 解析后的 StepCode `configDir`、`agentDir` 与来源标识
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodePaths(
  options: Omit<StepCodePathsResolveOptions, "isUnsafeSymlink"> = {},
): StepCodeResolvedPaths {
  return resolveStepCodePathsWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

/**
 * 解析 StepCode 配置根目录绝对路径（注入软链防护）。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns StepCode 配置根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodeConfigDir(
  options: Omit<StepCodePathsResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolveStepCodePaths(options).configDir;
}

/**
 * 解析 StepCode 全局 Rules 所在 `agentDir` 绝对路径（注入软链防护）。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns StepCode `agentDir` 绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStepCodeAgentDir(
  options: Omit<StepCodePathsResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolveStepCodePaths(options).agentDir;
}

/**
 * 解析 PI-Desktop Agents 根目录绝对路径（注入 `hasUnsafeEnvironmentRootSymlink` 软链防护），
 * 按 `$PI_DESKTOP_AGENTS_DIR` → `~/.agents`（Win `%USERPROFILE%\.agents`）解析。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns PI-Desktop Agents 根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePiDesktopAgentsDir(
  options: Omit<PiDesktopPathsResolveOptions, "isUnsafeSymlink"> = {},
): string {
  return resolvePiDesktopAgentsDirWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

/**
 * 解析 PI-Desktop 专属数据目录（存放 `pi.sqlite`，注入软链防护）。
 *
 * @param options - 可选平台、环境变量与主目录参数
 * @returns PI-Desktop 数据目录绝对路径；配置异常时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePiDesktopDataDir(
  options: Omit<PiDesktopPathsResolveOptions, "isUnsafeSymlink"> = {},
): string | null {
  return resolvePiDesktopDataDirWithGuard({
    ...options,
    isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
  });
}

export function getDefaultPlatformRootDir(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  rootOverride?: string,
): string {
  let configured: string | undefined = rootOverride?.trim();
  if (!configured && platform.id === MINIMAX_CODE_PLATFORM_ID) {
    return resolveMiniMaxCodeDataDir({
      targetPlatform,
      environment,
      homeDir,
    });
  }
  if (!configured && platform.id === VIBE_PLATFORM_ID) {
    return resolveVibeHomeDir({
      targetPlatform,
      environment,
      homeDir,
    });
  }
  if (!configured && platform.id === DEVECO_PLATFORM_ID) {
    return resolveDevecoConfigDir({
      targetPlatform,
      environment,
      homeDir,
    });
  }
  if (!configured && platform.id === STEPCODE_PLATFORM_ID) {
    return resolveStepCodeConfigDir({
      targetPlatform,
      environment,
      homeDir,
    });
  }
  if (!configured && platform.id === PI_DESKTOP_PLATFORM_ID) {
    return resolvePiDesktopAgentsDir({
      targetPlatform,
      environment,
      homeDir,
    });
  }
  if (configured && rootOverride && !containsControlCharacter(rootOverride)) {
    const expanded = resolvePlatformPath(
      configured,
      homeDir,
      environment,
      targetPlatform,
    );
    const pathApi = getPlatformPathApi(targetPlatform);
    if (pathApi.isAbsolute(expanded)) {
      return pathApi.normalize(expanded);
    }
  }
  if (!configured) {
    const environmentRoot = resolvePlatformEnvironmentRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
    );
    if (environmentRoot) {
      return environmentRoot;
    }
  }
  return resolvePlatformPath(
    getPlatformRootTemplate(platform, getPlatformOsKey(targetPlatform)),
    homeDir,
    environment,
    targetPlatform,
  );
}

export function isPlatformRootConfigured(
  platform: SkillPlatform,
  rootPath: string,
  options: {
    rootOverride?: string;
    environment?: NodeJS.ProcessEnv;
    homeDir?: string;
    targetPlatform?: NodeJS.Platform;
  } = {},
): boolean {
  if (options.rootOverride?.trim()) {
    return true;
  }
  const homeDir = options.homeDir ?? os.homedir();
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const pathApi = getPlatformPathApi(targetPlatform);
  const declared = getDefaultPlatformRootDir(
    platform,
    targetPlatform,
    {},
    homeDir,
  );
  const normalizedRoot = pathApi.normalize(rootPath);
  const normalizedDeclared = pathApi.normalize(declared);
  if (platform.id === VIBE_PLATFORM_ID) {
    const validVibeEnvRoot = resolveValidVibeHomeEnvDirWithGuard({
      targetPlatform,
      environment,
      homeDir,
      isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
    });
    return validVibeEnvRoot !== null || normalizedRoot !== normalizedDeclared;
  }
  if (platform.id === DEVECO_PLATFORM_ID) {
    const validDevecoEnvRoot = resolveValidDevecoEnvDirWithGuard({
      targetPlatform,
      environment,
      homeDir,
      isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
    });
    return validDevecoEnvRoot !== null || normalizedRoot !== normalizedDeclared;
  }
  if (platform.id === STEPCODE_PLATFORM_ID) {
    const validStepCodeEnv = resolveValidStepCodeEnvPathsWithGuard({
      targetPlatform,
      environment,
      homeDir,
      isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
    });
    return validStepCodeEnv !== null || normalizedRoot !== normalizedDeclared;
  }
  if (platform.id === PI_DESKTOP_PLATFORM_ID) {
    const validPiDesktopEnv = resolveValidPiDesktopAgentsEnvDirWithGuard({
      targetPlatform,
      environment,
      homeDir,
      isUnsafeSymlink: hasUnsafeEnvironmentRootSymlink,
    });
    return validPiDesktopEnv !== null || normalizedRoot !== normalizedDeclared;
  }
  const hasEnvironmentRoot =
    resolvePlatformEnvironmentRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
    ) !== null;
  return hasEnvironmentRoot || normalizedRoot !== normalizedDeclared;
}

/**
 * 解析平台全局规则文件名：
 * - 若声明 `globalRuleSettingsContextFile`（如 Qoder/Qoder CN 的 `settings.json`），安全读取 `context.fileName`；
 * - 若声明 `globalRuleFallbackFiles`（如 Devin 的 `["AGENT.md"]`）且主 `globalRuleFile` 不存在，
 *   在根目录及祖先无符号链接的前提下，优先平滑回退至真实存在的非软链常规文件；
 * - 其余情况（含首次新建、空目录或软链回退候选）一律返回默认 `globalRuleFile`。
 *
 * @param rootDir - 解析后的平台根目录绝对路径
 * @param platform - 平台定义
 * @returns 生效的全局规则文件名或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePlatformGlobalRuleFileName(
  rootDir: string,
  platform: SkillPlatform,
): string | null {
  if (!platform.globalRuleFile) {
    return null;
  }
  if (platform.globalRuleSettingsContextFile) {
    return resolveSettingsContextRuleFileName(
      rootDir,
      platform.globalRuleSettingsContextFile,
      platform.globalRuleFile,
      collectProtectedContextRuleFileNames(platform),
    );
  }
  const fallbacks = platform.globalRuleFallbackFiles;
  if (!fallbacks || fallbacks.length === 0) {
    return platform.globalRuleFile;
  }
  const resolvedRoot = path.resolve(rootDir);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    return platform.globalRuleFile;
  }
  const primaryPath = path.join(resolvedRoot, platform.globalRuleFile);
  let primaryExists = false;
  try {
    primaryExists =
      fs.lstatSync(primaryPath, { throwIfNoEntry: false }) !== undefined;
  } catch {
    primaryExists = true;
  }
  if (primaryExists) {
    return platform.globalRuleFile;
  }
  for (const fallbackName of fallbacks) {
    const trimmed = fallbackName.trim();
    if (
      !trimmed ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed.includes("\0")
    ) {
      continue;
    }
    const candidatePath = path.join(resolvedRoot, trimmed);
    try {
      const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) {
        return trimmed;
      }
    } catch {
      // Ignore unreadable fallback candidate and keep default globalRuleFile.
    }
  }
  return platform.globalRuleFile;
}

/**
 * 解析平台默认全局规则文件绝对路径：优先遵循显式 Agent 自定义根目录与规则相对路径覆盖项；
 * 若平台声明了 `globalRuleSettingsContextFile`（如 Qoder/Qoder CN 的 `settings.json`）或
 * `globalRuleFallbackFiles`（如 Devin 的 `AGENT.md`），统一经 `resolvePlatformGlobalRuleFileName` 安全解析。
 *
 * @param platform - 平台定义
 * @param targetPlatform - 目标操作系统平台
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @param rootOverride - 可选的显式保存自定义根目录路径
 * @param rulesRelativePathOverride - 可选的显式保存自定义规则相对路径
 * @returns 全局规则文件绝对路径或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function getDefaultPlatformGlobalRulePath(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  rootOverride?: string,
  rulesRelativePathOverride?: string,
): string | null {
  const trimmedRulesOverride = rulesRelativePathOverride?.trim();
  const trimmedRootOverride = rootOverride?.trim();
  const pathApi = getPlatformPathApi(targetPlatform);
  if (trimmedRulesOverride) {
    const rootDir = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
      trimmedRootOverride,
    );
    return pathApi.join(rootDir, trimmedRulesOverride);
  }
  if (!platform.globalRuleFile) {
    return null;
  }
  const osKey = getPlatformOsKey(targetPlatform);
  if (!trimmedRootOverride && platform.id === STEPCODE_PLATFORM_ID) {
    const stepCodeAgentDir = resolveStepCodeAgentDir({
      targetPlatform,
      environment,
      homeDir,
    });
    return pathApi.join(stepCodeAgentDir, STEPCODE_GLOBAL_RULE_FILE_NAME);
  }
  const osRuleRootTemplate = platform.globalRuleRootDirByOs?.[osKey]?.trim();
  const keepIndependentGlobalRuleRoot = platform.id === PI_DESKTOP_PLATFORM_ID;
  if ((!trimmedRootOverride || keepIndependentGlobalRuleRoot) && osRuleRootTemplate) {
    const envVarName = platform.globalRuleRootEnvironmentVariable?.trim();
    if (envVarName) {
      const configured = environment[envVarName]?.trim();
      if (configured && !configured.includes("\0")) {
        const expanded = resolvePlatformPath(
          configured,
          homeDir,
          environment,
          targetPlatform,
        );
        if (pathApi.isAbsolute(expanded)) {
          let candidateRoot = pathApi.normalize(expanded);
          if (platform.globalRuleRootEnvironmentSubdirectory) {
            candidateRoot = pathApi.join(
              candidateRoot,
              platform.globalRuleRootEnvironmentSubdirectory,
            );
          }
          if (
            !isSameFilesystemFamily(targetPlatform) ||
            !hasUnsafeEnvironmentRootSymlink(candidateRoot)
          ) {
            return pathApi.join(candidateRoot, platform.globalRuleFile);
          }
        }
      }
    }
    const expandedOsRuleRoot = resolvePlatformPath(
      osRuleRootTemplate,
      homeDir,
      environment,
      targetPlatform,
    );
    return pathApi.join(expandedOsRuleRoot, platform.globalRuleFile);
  }
  if (
    platform.globalRuleSettingsContextFile ||
    (platform.globalRuleFallbackFiles &&
      platform.globalRuleFallbackFiles.length > 0)
  ) {
    const rootDir = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
      trimmedRootOverride,
    );
    const fileName = resolvePlatformGlobalRuleFileName(rootDir, platform);
    if (!fileName) {
      return null;
    }
    return pathApi.join(rootDir, fileName);
  }
  if (
    trimmedRootOverride ||
    getPlatformRootEnvironmentVariables(platform).length > 0
  ) {
    return pathApi.join(
      getDefaultPlatformRootDir(
        platform,
        targetPlatform,
        environment,
        homeDir,
        trimmedRootOverride,
      ),
      platform.globalRuleFile,
    );
  }
  const template = getPlatformGlobalRuleTemplate(platform, osKey);
  if (!template) {
    return null;
  }
  return resolvePlatformPath(template, homeDir, environment, targetPlatform);
}
