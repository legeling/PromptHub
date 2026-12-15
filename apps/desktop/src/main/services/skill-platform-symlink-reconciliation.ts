import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import {
  getPlatformById,
  resolvePlatformSkillDistributionMode,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import type { Skill } from "@prompthub/shared/types";

import { getErrorCode } from "./skill-installer-internal";
import { copyMaterializedSkillDirectory } from "./skill-installer-repo";
import {
  MAX_PLATFORM_ACTIVATION_RECORDS,
  parsePlatformActivationState,
  PLATFORM_ACTIVATION_STATE_FILE,
} from "./skill-installer-platform";

const MAX_PLATFORM_ACTIVATION_BYTES = 1024 * 1024;
const WINDOWS_EXTENDED_DRIVE_PREFIX = /^\\\\\?\\([A-Za-z]:[\\/])/u;
const SYMLINK_REPLACE_STRATEGY_AUTO = "auto" as const;
const SYMLINK_REPLACE_STRATEGY_DIRECT_WITH_FALLBACK =
  "direct-with-fallback" as const;
const SYMLINK_REPLACE_STRATEGY_BACKUP_FIRST = "backup-first" as const;
const WINDOWS_RENAME_REPLACE_ERROR_CODES = new Set([
  "EPERM",
  "EEXIST",
  "EISDIR",
  "ENOTEMPTY",
  "EACCES",
]);

export type ManagedSymlinkReplaceStrategy =
  | typeof SYMLINK_REPLACE_STRATEGY_AUTO
  | typeof SYMLINK_REPLACE_STRATEGY_DIRECT_WITH_FALLBACK
  | typeof SYMLINK_REPLACE_STRATEGY_BACKUP_FIRST;

/**
 * 按目标操作系统平台返回托管目录链接的默认替换策略：
 * Windows 默认先将旧链接移入备份槽再发布新链接，POSIX 优先直接原子替换并在目标冲突错误码时回退备份槽。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 目标平台对应的默认替换策略
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveManagedSymlinkReplaceStrategy(
  targetPlatform: NodeJS.Platform = process.platform,
): Exclude<ManagedSymlinkReplaceStrategy, "auto"> {
  if (targetPlatform === "win32") {
    return SYMLINK_REPLACE_STRATEGY_BACKUP_FIRST;
  }

  return SYMLINK_REPLACE_STRATEGY_DIRECT_WITH_FALLBACK;
}

/**
 * 返回当前平台用于目录链接的 `fs.symlink` 类型：
 * Windows 使用无需管理员权限的 `"junction"`，POSIX 平台使用 `"dir"`。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 目录符号链接类型
 * @throws {never} 本函数不主动抛出异常
 */
export function getManagedDirectoryLinkType(
  targetPlatform: NodeJS.Platform = process.platform,
): "dir" | "junction" {
  if (targetPlatform === "win32") {
    return "junction";
  }
  return "dir";
}

/**
 * 去除 Windows 扩展长度驱动器前缀（如 `\\?\C:\...`），保证 `readlink` 返回的联接目标可与普通路径一致比对。
 *
 * @param rawPath - 原始路径字符串
 * @returns 去除扩展前缀后的路径
 * @throws {never} 本函数不主动抛出异常
 */
export function stripWindowsExtendedPrefix(rawPath: string): string {
  return rawPath.replace(WINDOWS_EXTENDED_DRIVE_PREFIX, "$1");
}

/**
 * 将路径按目标平台解析并规范化为可比对形式（Windows 下忽略大小写并去除扩展前缀与尾部斜杠）。
 *
 * @param targetPath - 待规范化路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 规范化比对键
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeReconciliationPath(
  targetPath: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const cleaned = stripWindowsExtendedPrefix(targetPath);
  if (targetPlatform === "win32") {
    return path.win32.resolve(cleaned).toLowerCase();
  }
  return path.posix.resolve(cleaned);
}

/**
 * 判断两个路径在目标平台上是否指向同一位置。
 *
 * @param leftPath - 左侧路径
 * @param rightPath - 右侧路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 指向同一路径时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSameReconciliationPath(
  leftPath: string,
  rightPath: string,
  targetPlatform: NodeJS.Platform = process.platform,
): boolean {
  return (
    normalizeReconciliationPath(leftPath, targetPlatform) ===
    normalizeReconciliationPath(rightPath, targetPlatform)
  );
}

/**
 * 构造跨平台只读防跟随打开标志，兼容 Windows 缺失 `O_NOFOLLOW` 常量的运行时。
 *
 * @returns `fs.open` 标志位
 * @throws {never} 本函数不主动抛出异常
 */
function buildNoFollowOpenFlags(): number {
  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === "number") {
    flags = flags | fsConstants.O_NOFOLLOW;
  }
  return flags;
}

type SkillIdentity = Pick<Skill, "id" | "name">;

export interface ManagedSkillSymlinkPlatform {
  id: string;
  skillsDir: string;
  /** 目标平台的 Skill 分发约束：`"copy-only"` 平台严禁重建软链，需将既有托管软链安全转为真实目录复制。 */
  skillDistributionMode?: "default" | "copy-only";
  skillDistributionModeByOs?: SkillPlatform["skillDistributionModeByOs"];
}

export interface ReconcileManagedSkillSymlinksOptions {
  managedSkillsRoot: string;
  canonicalWorkspaceRoot: string;
  skills: readonly SkillIdentity[];
  platforms: readonly ManagedSkillSymlinkPlatform[];
  injectBeforePublish?: (linkPath: string) => void;
  openActivationFile?: typeof fs.open;
  /** 可选替换策略覆写（默认 `"auto"` 按宿主平台自动决策，主要用于跨平台单元测试覆盖两条分支）。 */
  symlinkReplaceStrategy?: ManagedSymlinkReplaceStrategy;
}

export interface ManagedSkillSymlinkReconciliationResult {
  inspected: number;
  rebound: number;
  healthy: number;
  skipped: number;
  failed: number;
}

function emptyResult(): ManagedSkillSymlinkReconciliationResult {
  return { inspected: 0, rebound: 0, healthy: 0, skipped: 0, failed: 0 };
}

function isDirectChild(
  rootPath: string,
  candidatePath: string,
  targetPlatform: NodeJS.Platform = process.platform,
): boolean {
  let pathApi = path.posix;
  if (targetPlatform === "win32") {
    pathApi = path.win32;
  }
  const root = normalizeReconciliationPath(rootPath, targetPlatform);
  const candidate = normalizeReconciliationPath(candidatePath, targetPlatform);
  return pathApi.dirname(candidate) === root && candidate !== root;
}

/**
 * 解析 `readlink` 读取出的软链或 Windows junction 指向目标，兼容相对路径、`\\?\` 前缀及尾部反斜杠。
 *
 * @param linkPath - 链接自身路径
 * @param storedTarget - `readlink` 返回的原始目标字符串
 * @param targetPlatform - 目标操作系统平台
 * @returns 解析后的绝对目标路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStoredLinkTarget(
  linkPath: string,
  storedTarget: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  let pathApi = path.posix;
  if (targetPlatform === "win32") {
    pathApi = path.win32;
  }
  const cleanedTarget = stripWindowsExtendedPrefix(storedTarget);
  if (pathApi.isAbsolute(cleanedTarget)) {
    return pathApi.resolve(cleanedTarget);
  }
  return pathApi.resolve(pathApi.dirname(linkPath), cleanedTarget);
}

function isLegacyManagedRepoTarget(
  managedSkillsRoot: string,
  targetPath: string,
  targetPlatform: NodeJS.Platform = process.platform,
): boolean {
  let pathApi = path.posix;
  if (targetPlatform === "win32") {
    pathApi = path.win32;
  }
  const baseName = pathApi.basename(targetPath);
  let isRepoSegment = baseName === "repo";
  if (targetPlatform === "win32") {
    isRepoSegment = baseName.toLowerCase() === "repo";
  }
  return (
    isRepoSegment &&
    isDirectChild(managedSkillsRoot, pathApi.dirname(targetPath), targetPlatform)
  );
}

async function readBoundedActivationState(
  skillsDir: string,
  openFile: typeof fs.open,
) {
  const rootStats = await fs.lstat(skillsDir).catch(() => null);
  if (!rootStats?.isDirectory()) return null;
  const statePath = path.join(skillsDir, PLATFORM_ACTIVATION_STATE_FILE);
  const stateStats = await fs.lstat(statePath).catch(() => null);
  if (!stateStats?.isFile()) return null;
  const flags = buildNoFollowOpenFlags();
  const handle = await openFile(statePath, flags).catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(MAX_PLATFORM_ACTIVATION_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_PLATFORM_ACTIVATION_BYTES) return null;
    const parsed = parsePlatformActivationState(
      buffer.subarray(0, bytesRead).toString("utf8"),
    );
    return Object.keys(parsed).length <= MAX_PLATFORM_ACTIVATION_RECORDS
      ? parsed
      : null;
  } finally {
    await handle.close();
  }
}

async function isSafeCanonicalWorkspace(
  canonicalWorkspaceRoot: string,
  workspacePath: string,
): Promise<boolean> {
  if (!isDirectChild(canonicalWorkspaceRoot, workspacePath)) return false;
  const rootStats = await fs.lstat(canonicalWorkspaceRoot).catch(() => null);
  const workspaceStats = await fs.lstat(workspacePath).catch(() => null);
  const skillFileStats = await fs
    .lstat(path.join(workspacePath, "SKILL.md"))
    .catch(() => null);
  return Boolean(
    rootStats?.isDirectory() &&
    workspaceStats?.isDirectory() &&
    skillFileStats?.isFile(),
  );
}

/**
 * 安全替换既有的托管目录符号链接或 Windows junction：
 * - POSIX 优先通过同目录暂存链接单次 `rename` 原子替换；
 * - Windows（或直替返回目标冲突错误码）改走「备份槽移出 -> 暂存迁入 -> 清理备份」流程，并在失败时回滚恢复原链接。
 *
 * @param input - 链接路径、期望原目标、规范工作区路径与可选测试注入钩子
 * @returns 无返回值
 * @throws {Error} 检测到并发变更或文件系统替换失败时抛出异常
 */
async function replaceManagedSymlink(input: {
  linkPath: string;
  storedTarget: string;
  workspacePath: string;
  injectBeforePublish?: (linkPath: string) => void;
  symlinkReplaceStrategy?: ManagedSymlinkReplaceStrategy;
}): Promise<void> {
  const suffix = `prompthub-rebind-${process.pid}-${randomUUID()}`;
  const stagePath = `${input.linkPath}.${suffix}.stage`;
  const backupPath = `${input.linkPath}.${suffix}.backup`;
  const linkType = getManagedDirectoryLinkType();
  const resolvedWorkspace = path.resolve(input.workspacePath);
  let effectiveStrategy = input.symlinkReplaceStrategy;
  if (
    !effectiveStrategy ||
    effectiveStrategy === SYMLINK_REPLACE_STRATEGY_AUTO
  ) {
    effectiveStrategy = resolveManagedSymlinkReplaceStrategy(process.platform);
  }

  let stageExists = false;
  let backupExists = false;
  try {
    await fs.symlink(resolvedWorkspace, stagePath, linkType);
    stageExists = true;
    input.injectBeforePublish?.(input.linkPath);
    if ((await fs.readlink(input.linkPath)) !== input.storedTarget) {
      throw new Error("Managed Skill link changed during reconciliation");
    }

    if (effectiveStrategy === SYMLINK_REPLACE_STRATEGY_BACKUP_FIRST) {
      await fs.rename(input.linkPath, backupPath);
      backupExists = true;
      await fs.rename(stagePath, input.linkPath);
      stageExists = false;
      await fs.rm(backupPath, { force: true });
      backupExists = false;
      return;
    }

    try {
      await fs.rename(stagePath, input.linkPath);
      stageExists = false;
    } catch (renameError) {
      const code = getErrorCode(renameError);
      if (!code || !WINDOWS_RENAME_REPLACE_ERROR_CODES.has(code)) {
        throw renameError;
      }
      await fs.rename(input.linkPath, backupPath);
      backupExists = true;
      await fs.rename(stagePath, input.linkPath);
      stageExists = false;
      await fs.rm(backupPath, { force: true });
      backupExists = false;
    }
  } catch (error) {
    if (backupExists) {
      await fs.rename(backupPath, input.linkPath).catch(() => undefined);
    }
    throw error;
  } finally {
    if (stageExists) {
      await fs.rm(stagePath, { force: true });
    }
  }
}

/**
 * 判断目标平台是否声明为 `copy-only`（如 TRAE IDE / TRAE IDE CN），绝不允许新建或保留托管软链接。
 *
 * @param platform - 待核验的平台对象
 * @returns 是否为 `copy-only` 平台
 * @throws {never} 本函数不主动抛出异常
 */
function isCopyOnlyPlatform(platform: ManagedSkillSymlinkPlatform): boolean {
  if (resolvePlatformSkillDistributionMode(platform) === "copy-only") {
    return true;
  }
  if (platform.skillDistributionMode === "default") {
    return false;
  }
  const registered = getPlatformById(platform.id);
  if (!registered) {
    return false;
  }
  return resolvePlatformSkillDistributionMode(registered) === "copy-only";
}

/**
 * 将 `copy-only` 平台下的历史托管软链接安全转换为真实目录复制：
 * 先在同目录完成隔离暂存复制并复核软链未并发变更，再通过备份槽替换软链并在异常时回滚恢复原软链。
 *
 * @param input - 软链路径、期望目标、规范工作区路径及可选测试注入钩子
 * @returns 无返回值
 * @throws {Error} 当并发变更或文件系统替换失败时抛出异常并清理暂存目录
 */
async function materializeManagedSymlinkToCopy(input: {
  linkPath: string;
  storedTarget: string;
  workspacePath: string;
  injectBeforePublish?: (linkPath: string) => void;
}): Promise<void> {
  const suffix = `prompthub-rebind-${process.pid}-${randomUUID()}`;
  const stagePath = `${input.linkPath}.${suffix}.stage`;
  const backupPath = `${input.linkPath}.${suffix}.backup`;
  let stageExists = false;
  let backupExists = false;
  try {
    await copyMaterializedSkillDirectory(input.workspacePath, stagePath);
    stageExists = true;
    input.injectBeforePublish?.(input.linkPath);
    if ((await fs.readlink(input.linkPath)) !== input.storedTarget) {
      throw new Error("Managed Skill link changed during reconciliation");
    }
    await fs.rename(input.linkPath, backupPath);
    backupExists = true;
    await fs.rename(stagePath, input.linkPath);
    stageExists = false;
    await fs.rm(backupPath, { force: true });
    backupExists = false;
  } catch (error) {
    if (backupExists) {
      await fs.rename(backupPath, input.linkPath).catch(() => undefined);
    }
    throw error;
  } finally {
    if (stageExists) {
      await fs.rm(stagePath, { recursive: true, force: true });
    }
  }
}

/**
 * 对共享同一 `skillsDir` 的多个平台（例如 Antigravity 与 Antigravity CLI 共享 `~/.gemini/config/skills`）
 * 执行去重，避免重复巡检双计；若共享方中任一平台声明为 `copy-only`，则保留更严格的 `copy-only` 策略。
 *
 * @param platforms - 原始平台列表
 * @returns 按规范化 `skillsDir` 去重后的平台巡检条目
 * @throws {Error} 本函数不主动抛出异常
 */
function deduplicatePlatformsBySkillsDir(
  platforms: readonly ManagedSkillSymlinkPlatform[],
): Array<{ platform: ManagedSkillSymlinkPlatform; copyOnly: boolean }> {
  const byDir = new Map<
    string,
    { platform: ManagedSkillSymlinkPlatform; copyOnly: boolean }
  >();
  for (const platform of platforms) {
    let dirKey = path.resolve(platform.skillsDir);
    if (process.platform === "win32" || process.platform === "darwin") {
      dirKey = dirKey.toLowerCase();
    }
    const copyOnly = isCopyOnlyPlatform(platform);
    const existing = byDir.get(dirKey);
    if (!existing) {
      byDir.set(dirKey, { platform, copyOnly });
    } else if (copyOnly && !existing.copyOnly) {
      existing.copyOnly = true;
    }
  }
  return Array.from(byDir.values());
}

export async function reconcileManagedSkillSymlinks(
  options: ReconcileManagedSkillSymlinksOptions,
): Promise<ManagedSkillSymlinkReconciliationResult> {
  const result = emptyResult();
  const skillsById = new Map(options.skills.map((skill) => [skill.id, skill]));
  for (const { platform, copyOnly } of deduplicatePlatformsBySkillsDir(
    options.platforms,
  )) {
    const activations = await readBoundedActivationState(
      platform.skillsDir,
      options.openActivationFile ?? fs.open,
    );
    if (!activations) continue;
    for (const [activationName, activation] of Object.entries(activations)) {
      result.inspected += 1;
      const skill = skillsById.get(activation.skillId);
      const linkPath = path.join(platform.skillsDir, activationName);
      if (
        !skill ||
        skill.name !== activation.skillName ||
        activationName !== activation.skillName ||
        !isDirectChild(platform.skillsDir, linkPath)
      ) {
        result.skipped += 1;
        continue;
      }
      const linkStats = await fs.lstat(linkPath).catch(() => null);
      if (!linkStats?.isSymbolicLink()) {
        result.skipped += 1;
        continue;
      }
      const storedTarget = await fs.readlink(linkPath).catch(() => null);
      const workspacePath = path.join(options.canonicalWorkspaceRoot, skill.id);
      let resolvedTarget: string | null = null;
      if (storedTarget) {
        resolvedTarget = resolveStoredLinkTarget(linkPath, storedTarget);
      }
      const isLegacyManagedTarget = Boolean(
        resolvedTarget &&
        isLegacyManagedRepoTarget(options.managedSkillsRoot, resolvedTarget),
      );
      if (copyOnly) {
        const isManagedCanonicalLink = Boolean(
          resolvedTarget &&
            isSameReconciliationPath(resolvedTarget, workspacePath),
        );
        const isManagedSourceLink = Boolean(
          resolvedTarget &&
            activation.sourcePath &&
            isSameReconciliationPath(resolvedTarget, activation.sourcePath),
        );
        const isManagedCopyOnlyLink =
          isLegacyManagedTarget || isManagedCanonicalLink || isManagedSourceLink;
        if (!isManagedCopyOnlyLink || !storedTarget) {
          try {
            await fs.stat(linkPath);
            result.skipped += 1;
          } catch (error) {
            if (getErrorCode(error) === "ENOENT") {
              result.skipped += 1;
            } else {
              result.failed += 1;
            }
          }
          continue;
        }
        const safeWorkspace = await isSafeCanonicalWorkspace(
          options.canonicalWorkspaceRoot,
          workspacePath,
        );
        if (!safeWorkspace) {
          result.skipped += 1;
          continue;
        }
        try {
          await materializeManagedSymlinkToCopy({
            linkPath,
            storedTarget,
            workspacePath,
            injectBeforePublish: options.injectBeforePublish,
          });
          result.rebound += 1;
        } catch {
          result.failed += 1;
        }
        continue;
      }
      if (!isLegacyManagedTarget) {
        try {
          await fs.stat(linkPath);
          result.healthy += 1;
        } catch (error) {
          if (getErrorCode(error) === "ENOENT") result.skipped += 1;
          else result.failed += 1;
        }
        continue;
      }
      if (
        !(await isSafeCanonicalWorkspace(
          options.canonicalWorkspaceRoot,
          workspacePath,
        ))
      ) {
        result.skipped += 1;
        continue;
      }
      try {
        await replaceManagedSymlink({
          linkPath,
          storedTarget: storedTarget!,
          workspacePath,
          injectBeforePublish: options.injectBeforePublish,
          symlinkReplaceStrategy: options.symlinkReplaceStrategy,
        });
        result.rebound += 1;
      } catch {
        result.failed += 1;
      }
    }
  }
  return result;
}
