import fs from "node:fs";
import os from "os";
import path from "path";

import {
  getPlatformGlobalRuleTemplate,
  getPlatformRootTemplate,
  type SkillPlatform,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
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

function resolvePlatformPath(
  template: string,
  home = os.homedir(),
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const appData =
    environment.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
  return template
    .replace(/^~/, home)
    .replace(/%USERPROFILE%/gi, home)
    .replace(/%APPDATA%/gi, appData)
    .replace(/%LOCALAPPDATA%/gi, localAppData);
}

/**
 * 解析平台声明的外部 MCP 配置文件路径环境变量（如 Cline 的 `CLINE_MCP_SETTINGS_PATH`）。
 * 仅接受非空、无 NUL 字符的绝对路径，且必须通过祖先与末级软链安全校验（与 `hasUnsafeEnvironmentRootSymlink` 同源），
 * 同时拒绝目录或非常规文件；任一校验未通过时返回 `null` 以安全回退至平台默认 MCP 路径。
 *
 * @param platform - 平台定义
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @returns 通过安全校验的绝对 MCP 配置文件路径或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveEnvironmentMcpFilePath(
  platform: SkillPlatform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): string | null {
  const envVar = platform.mcpPathEnvironmentVariable?.trim();
  if (!envVar) {
    return null;
  }
  const raw = environment[envVar]?.trim();
  if (!raw || raw.includes("\0")) {
    return null;
  }
  const expanded = resolvePlatformPath(raw, homeDir, environment);
  if (!path.isAbsolute(expanded)) {
    return null;
  }
  const candidate = path.normalize(expanded);
  if (path.dirname(candidate) === candidate) {
    return null;
  }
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

export function getDefaultPlatformRootDir(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
  rootOverride?: string,
): string {
  let configured: string | undefined = rootOverride?.trim();
  let fromEnvironment = false;
  if (!configured && platform.rootEnvironmentVariable) {
    configured = environment[platform.rootEnvironmentVariable]?.trim();
    fromEnvironment = Boolean(configured);
  }
  if (configured && !configured.includes("\0")) {
    const expanded = resolvePlatformPath(configured, homeDir, environment);
    if (path.isAbsolute(expanded)) {
      let candidate = path.normalize(expanded);
      if (fromEnvironment && platform.rootEnvironmentSubdirectory) {
        candidate = path.join(candidate, platform.rootEnvironmentSubdirectory);
      }
      if (!fromEnvironment || !hasUnsafeEnvironmentRootSymlink(candidate)) {
        return candidate;
      }
    }
    if (fromEnvironment && platform.environmentRootRelativeToCwd) {
      const resolvedRelative = path.resolve(
        expanded,
        platform.rootEnvironmentSubdirectory ?? "",
      );
      if (!hasUnsafeEnvironmentRootSymlink(resolvedRelative)) {
        return resolvedRelative;
      }
    }
  }
  return resolvePlatformPath(
    getPlatformRootTemplate(platform, getPlatformOsKey(targetPlatform)),
    homeDir,
    environment,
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
  if (options.rootOverride?.trim()) return true;
  const homeDir = options.homeDir ?? os.homedir();
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const declared = getDefaultPlatformRootDir(
    platform,
    targetPlatform,
    {},
    homeDir,
  );
  let configured: string | undefined;
  if (platform.rootEnvironmentVariable) {
    configured = environment[platform.rootEnvironmentVariable]?.trim();
  }
  let hasEnvironmentRoot = false;
  if (configured && !configured.includes("\0")) {
    const expanded = resolvePlatformPath(configured, homeDir, environment);
    if (path.isAbsolute(expanded)) {
      let candidate = path.normalize(expanded);
      if (platform.rootEnvironmentSubdirectory) {
        candidate = path.join(candidate, platform.rootEnvironmentSubdirectory);
      }
      if (!hasUnsafeEnvironmentRootSymlink(candidate)) {
        hasEnvironmentRoot = true;
      }
    } else if (platform.environmentRootRelativeToCwd) {
      const candidate = path.resolve(
        expanded,
        platform.rootEnvironmentSubdirectory ?? "",
      );
      if (!hasUnsafeEnvironmentRootSymlink(candidate)) {
        hasEnvironmentRoot = true;
      }
    }
  }
  return (
    hasEnvironmentRoot || path.normalize(rootPath) !== path.normalize(declared)
  );
}

/**
 * 解析平台默认全局规则文件绝对路径：优先遵循显式 Agent 自定义根目录与规则相对路径覆盖项；
 * 若平台声明了 `globalRuleSettingsContextFile`（如 Qoder/Qoder CN 的 `settings.json`），
 * 会安全读取其中的 `context.fileName` 并在缺失、损坏、无权或非法时回退默认 `globalRuleFile`。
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
  if (trimmedRulesOverride) {
    const rootDir = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
      trimmedRootOverride,
    );
    return path.join(rootDir, trimmedRulesOverride);
  }
  if (!platform.globalRuleFile) {
    return null;
  }
  if (platform.globalRuleSettingsContextFile) {
    const rootDir = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
      trimmedRootOverride,
    );
    const fileName = resolveSettingsContextRuleFileName(
      rootDir,
      platform.globalRuleSettingsContextFile,
      platform.globalRuleFile,
      collectProtectedContextRuleFileNames(platform),
    );
    return path.join(rootDir, fileName);
  }
  if (trimmedRootOverride || platform.rootEnvironmentVariable) {
    return path.join(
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
  const template = getPlatformGlobalRuleTemplate(
    platform,
    getPlatformOsKey(targetPlatform),
  );
  if (!template) {
    return null;
  }
  return resolvePlatformPath(template, homeDir, environment);
}
