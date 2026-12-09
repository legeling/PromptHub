import * as native from "@prompthub/core/skills/claude-desktop-skill-platform";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import {
  getPlatformRootDir,
  resolvePlatformPath,
} from "./skill-installer-utils";

export type { ClaudeDesktopPlatformOptions } from "@prompthub/core/skills/claude-desktop-skill-platform";
export const isClaudeDesktopPlatform = native.isClaudeDesktopPlatform;
export const discoverClaudeDesktopAccountRoots =
  native.discoverClaudeDesktopAccountRoots;
export const discoverClaudeDesktopSkillScanRoots =
  native.discoverClaudeDesktopSkillScanRoots;

/**
 * 构造绑定桌面端当前生效平台根目录的 Claude Desktop 操作参数。
 *
 * @param platform - 平台定义
 * @param options - 可选调用方根目录覆盖
 * @returns 合并后的操作选项
 * @throws {never} 本函数不主动抛出异常
 */
function optionsFor(
  platform: SkillPlatform,
  options?: native.ClaudeDesktopPlatformOptions,
): native.ClaudeDesktopPlatformOptions {
  const explicitOverride = options?.overrides?.[platform.id];
  let resolvedRoot = getPlatformRootDir(platform);
  if (explicitOverride) {
    resolvedRoot = resolvePlatformPath(explicitOverride);
  }
  return {
    ...options,
    overrides: {
      ...options?.overrides,
      [platform.id]: resolvedRoot,
    },
  };
}

/**
 * 以桌面端生效根目录调用 Claude Desktop Cowork Skills 分发。
 *
 * @param platform - 平台定义
 * @param name - Skill 名称
 * @param source - 规范 Skill 源目录
 * @param options - 可选覆盖项
 * @returns 分发完成 Promise
 * @throws {Error} 账号未初始化、存在软链或冲突时抛出异常
 */
export function installClaudeDesktopSkill(
  ...[platform, name, source, options]: Parameters<
    typeof native.installClaudeDesktopSkill
  >
): ReturnType<typeof native.installClaudeDesktopSkill> {
  return native.installClaudeDesktopSkill(
    platform,
    name,
    source,
    optionsFor(platform, options),
  );
}

/**
 * 以桌面端生效根目录卸载指定受管 Claude Desktop Skill。
 *
 * @param platform - 平台定义
 * @param name - Skill 名称
 * @param options - 可选覆盖项
 * @returns 卸载完成 Promise
 * @throws {Error} 根目录命中软链或 manifest 损坏时抛出异常
 */
export function uninstallClaudeDesktopSkill(
  ...[platform, name, options]: Parameters<
    typeof native.uninstallClaudeDesktopSkill
  >
): ReturnType<typeof native.uninstallClaudeDesktopSkill> {
  return native.uninstallClaudeDesktopSkill(
    platform,
    name,
    optionsFor(platform, options),
  );
}

/**
 * 以桌面端生效根目录按绝对路径卸载单个账号下的 Claude Desktop 受管 Skill
 *（强制校验祖先/父目录无软链与 `.prompthub-managed.json` 托管标记，严拒删除用户未托管目录）。
 *
 * @param platform - 平台定义
 * @param targetPath - 具体账号内的 Skill 目录路径
 * @param options - 可选覆盖项
 * @returns 卸载完成 Promise
 * @throws {Error} 路径越界、命中软链或目标非 PromptHub 托管时抛出异常
 */
export function uninstallClaudeDesktopPlatformSkill(
  ...[platform, targetPath, options]: Parameters<
    typeof native.uninstallClaudeDesktopPlatformSkill
  >
): ReturnType<typeof native.uninstallClaudeDesktopPlatformSkill> {
  return native.uninstallClaudeDesktopPlatformSkill(
    platform,
    targetPath,
    optionsFor(platform, options),
  );
}

/**
 * 查询指定 Skill 在桌面端生效 Claude Desktop 账号目录中的安装状态。
 *
 * @param platform - 平台定义
 * @param name - Skill 名称
 * @param options - 可选覆盖项
 * @returns 是否已安装
 * @throws {never} 本函数不主动抛出异常
 */
export function getClaudeDesktopSkillStatus(
  ...[platform, name, options]: Parameters<
    typeof native.getClaudeDesktopSkillStatus
  >
): ReturnType<typeof native.getClaudeDesktopSkillStatus> {
  return native.getClaudeDesktopSkillStatus(
    platform,
    name,
    optionsFor(platform, options),
  );
}
