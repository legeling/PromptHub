import fs from "node:fs";
import os from "os";
import path from "path";

import {
  getPlatformGlobalRuleTemplate,
  getPlatformRootTemplate,
  type SkillPlatform,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import { resolveSettingsContextRuleFileName } from "./rules-context-filename";

/**
 * 判断候选路径节点本身是否为符号链接，防止环境变量指向软链造成配置目录越界。
 *
 * @param candidatePath - 待检查的绝对路径
 * @returns 节点存在且为符号链接时返回 `true`
 * @throws {Error} 本函数不主动抛出异常
 */
function isPathNodeSymbolicLink(candidatePath: string): boolean {
  const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
  return Boolean(stat && stat.isSymbolicLink());
}

function resolvePlatformPath(template: string, home = os.homedir()): string {
  return template
    .replace(/^~/, home)
    .replace(/%USERPROFILE%/gi, home)
    .replace(/%APPDATA%/gi, path.join(home, "AppData", "Roaming"));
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
    const expanded = resolvePlatformPath(configured, homeDir);
    if (path.isAbsolute(expanded)) {
      if (!fromEnvironment || !isPathNodeSymbolicLink(expanded)) {
        let subdirectory = "";
        if (fromEnvironment && platform.rootEnvironmentSubdirectory) {
          subdirectory = platform.rootEnvironmentSubdirectory;
        }
        return path.join(expanded, subdirectory);
      }
    }
    if (fromEnvironment && platform.environmentRootRelativeToCwd) {
      const resolvedRelative = path.resolve(
        expanded,
        platform.rootEnvironmentSubdirectory ?? "",
      );
      if (!isPathNodeSymbolicLink(resolvedRelative)) {
        return resolvedRelative;
      }
    }
  }
  return resolvePlatformPath(
    getPlatformRootTemplate(platform, getPlatformOsKey(targetPlatform)),
    homeDir,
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
    platform, targetPlatform, {}, homeDir,
  );
  let configured: string | undefined;
  if (platform.rootEnvironmentVariable) {
    configured = environment[platform.rootEnvironmentVariable]?.trim();
  }
  let hasEnvironmentRoot = false;
  if (configured && !configured.includes("\0")) {
    const expanded = resolvePlatformPath(configured, homeDir);
    if (path.isAbsolute(expanded) && !isPathNodeSymbolicLink(expanded)) {
      hasEnvironmentRoot = true;
    }
  }
  return hasEnvironmentRoot ||
    path.normalize(rootPath) !== path.normalize(declared);
}

/**
 * 解析平台默认全局规则文件绝对路径；若平台声明了 `globalRuleSettingsContextFile`（如 Qoder/Qoder CN 的 `settings.json`），
 * 会安全读取其中的 `context.fileName` 并在缺失、损坏或非法时回退默认 `globalRuleFile`。
 *
 * @param platform - 平台定义
 * @param targetPlatform - 目标操作系统平台
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @returns 全局规则文件绝对路径或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function getDefaultPlatformGlobalRulePath(
  platform: SkillPlatform,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): string | null {
  if (!platform.globalRuleFile) {
    return null;
  }
  if (platform.globalRuleSettingsContextFile) {
    const rootDir = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
    );
    const fileName = resolveSettingsContextRuleFileName(
      rootDir,
      platform.globalRuleSettingsContextFile,
      platform.globalRuleFile,
    );
    return path.join(rootDir, fileName);
  }
  if (platform.rootEnvironmentVariable) {
    return path.join(
      getDefaultPlatformRootDir(platform, targetPlatform, environment, homeDir),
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
  return resolvePlatformPath(template, homeDir);
}
