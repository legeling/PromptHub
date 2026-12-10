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

function isDirectChild(rootPath: string, candidatePath: string): boolean {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  return path.dirname(candidate) === root && candidate !== root;
}

function resolveStoredLinkTarget(
  linkPath: string,
  storedTarget: string,
): string {
  return path.resolve(
    path.isAbsolute(storedTarget)
      ? storedTarget
      : path.join(path.dirname(linkPath), storedTarget),
  );
}

function isLegacyManagedRepoTarget(
  managedSkillsRoot: string,
  targetPath: string,
): boolean {
  return (
    path.basename(targetPath) === "repo" &&
    isDirectChild(managedSkillsRoot, path.dirname(targetPath))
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
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW;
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

async function replaceManagedSymlink(input: {
  linkPath: string;
  storedTarget: string;
  workspacePath: string;
  injectBeforePublish?: (linkPath: string) => void;
}): Promise<void> {
  const suffix = `prompthub-rebind-${process.pid}-${randomUUID()}`;
  const stagePath = `${input.linkPath}.${suffix}.stage`;
  let stageExists = false;
  try {
    await fs.symlink(input.workspacePath, stagePath, "dir");
    stageExists = true;
    input.injectBeforePublish?.(input.linkPath);
    if ((await fs.readlink(input.linkPath)) !== input.storedTarget) {
      throw new Error("Managed Skill link changed during reconciliation");
    }
    await fs.rename(stagePath, input.linkPath);
    stageExists = false;
  } finally {
    if (stageExists) await fs.rm(stagePath, { force: true });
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
          resolvedTarget && resolvedTarget === path.resolve(workspacePath),
        );
        const isManagedSourceLink = Boolean(
          resolvedTarget &&
          activation.sourcePath &&
          resolvedTarget === path.resolve(activation.sourcePath),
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
        });
        result.rebound += 1;
      } catch {
        result.failed += 1;
      }
    }
  }
  return result;
}
