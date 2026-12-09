import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type {
  CleanupSkillDanglingResult,
  ResolveSkillSameNameConflictResult,
  SkillDanglingStatus,
  SkillDanglingTargetEntry,
  SkillSameNameConflictDecision,
  SkillSameNameConflictInfo,
  SkillSameNameVariantSummary,
} from "@prompthub/shared/types";
import { getSkillsDir } from "../runtime-paths";
import {
  PLATFORM_ACTIVATION_STATE_FILE,
  readActivationState,
  writeActivationState,
  type PlatformActivationRecord,
} from "./platform-activation";
import {
  getErrorCode,
  isInternalSkillRepoEntry,
  validateSkillName,
} from "./platform-files";
import type { SkillPlatformIdentity } from "./platform-types";

const MAX_EXCERPT_LENGTH = 280;
const SKILL_CONFLICT_BACKUP_DIR_NAME = "skill-conflicts";

/**
 * 比较两个文件系统路径是否指向同一位置（兼容 Windows 大小写不敏感）。
 *
 * @param {string} leftPath 左侧路径
 * @param {string} rightPath 右侧路径
 * @returns {boolean} 归一化后相等返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
function isSameFilesystemPath(leftPath: string, rightPath: string): boolean {
  const leftResolved = path.resolve(leftPath);
  const rightResolved = path.resolve(rightPath);
  if (process.platform === "win32") {
    return leftResolved.toLowerCase() === rightResolved.toLowerCase();
  }
  return leftResolved === rightResolved;
}

/**
 * 判定给定路径是否为远程 URL。
 *
 * @param {string} value 路径或 URL 文本
 * @returns {boolean} 是 URL 时返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
function isRemoteUrl(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(value);
}

/**
 * 检测 Skill 的本地托管源路径是否被外部删除（断链状态）。
 *
 * @param {Pick<SkillPlatformIdentity, "local_repo_path">} skill Skill 标识信息
 * @returns {Promise<boolean>} 当设置了本地源路径且磁盘路径缺失/失效时返回 true
 * @throws {Error} 本函数在非 `ENOENT` 错误时向上抛出
 */
export async function isSkillSourceDangling(
  skill: Pick<SkillPlatformIdentity, "local_repo_path">,
): Promise<boolean> {
  const rawPath = skill.local_repo_path?.trim();
  if (rawPath === undefined || rawPath.length === 0 || isRemoteUrl(rawPath)) {
    return false;
  }
  try {
    await fs.realpath(rawPath);
    return false;
  } catch (error: unknown) {
    const code = getErrorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return true;
    }
    throw error;
  }
}

/**
 * 检查单个目标路径是否为已损坏（指向不存在源）的软链接。
 *
 * @param {string} targetPath 平台侧 Skill 目标目录路径
 * @returns {Promise<{ isBroken: boolean; symlinkTarget?: string }>} 损坏状态与原软链接指向
 * @throws {Error} 本函数不主动抛出异常
 */
export async function inspectBrokenSymlink(
  targetPath: string,
): Promise<{ isBroken: boolean; symlinkTarget?: string }> {
  try {
    const linkStat = await fs.lstat(targetPath);
    if (linkStat === undefined || linkStat === null || !linkStat.isSymbolicLink()) {
      return { isBroken: false };
    }
    let symlinkTarget: string | undefined;
    try {
      symlinkTarget = await fs.readlink(targetPath);
    } catch {
      symlinkTarget = undefined;
    }
    try {
      await fs.realpath(targetPath);
      return { isBroken: false, symlinkTarget };
    } catch (error: unknown) {
      const code = getErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { isBroken: true, symlinkTarget };
      }
      return { isBroken: false, symlinkTarget };
    }
  } catch {
    return { isBroken: false };
  }
}

/**
 * 汇总单个 Skill 目录的文件数、最新修改时间与 `SKILL.md` 摘要，供同名冲突双向对比弹窗展示。
 *
 * @param {string} dirPath Skill 目录绝对路径
 * @param {string} fallbackExcerpt 若目录不可读时的回退摘要文本
 * @returns {Promise<SkillSameNameVariantSummary>} 结构化单侧对比摘要
 * @throws {Error} 本函数对不可读文件做降级处理，不主动抛出异常
 */
export async function summarizeSkillVariantDirectory(
  dirPath: string,
  fallbackExcerpt = "",
): Promise<SkillSameNameVariantSummary> {
  let fileCount = 0;
  let latestUpdatedAt = 0;
  let excerpt = fallbackExcerpt.trim().slice(0, MAX_EXCERPT_LENGTH);

  try {
    const rootStat = await fs.stat(dirPath);
    latestUpdatedAt = Math.round(rootStat.mtimeMs);
  } catch {
    return {
      path: dirPath,
      updatedAt: latestUpdatedAt,
      fileCount,
      excerpt,
    };
  }

  const queue: string[] = [dirPath];
  while (queue.length > 0) {
    const currentDir = queue.shift();
    if (currentDir === undefined) {
      break;
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relative = path.relative(dirPath, fullPath);
      if (isInternalSkillRepoEntry(relative)) {
        continue;
      }
      if (entry.isDirectory()) {
        queue.push(fullPath);
        continue;
      }
      fileCount += 1;
      try {
        const fileStat = await fs.stat(fullPath);
        const mtime = Math.round(fileStat.mtimeMs);
        if (mtime > latestUpdatedAt) {
          latestUpdatedAt = mtime;
        }
      } catch {
        // 忽略单个文件 stat 异常
      }
    }
  }

  try {
    const skillMdContent = await fs.readFile(
      path.join(dirPath, "SKILL.md"),
      "utf8",
    );
    const trimmed = skillMdContent.trim();
    if (trimmed.length > 0) {
      excerpt = trimmed.slice(0, MAX_EXCERPT_LENGTH);
    }
  } catch {
    // 若缺少 SKILL.md 则沿用 fallbackExcerpt
  }

  return {
    path: dirPath,
    updatedAt: latestUpdatedAt,
    fileCount,
    excerpt,
  };
}

/**
 * 检测目标 Agent 平台目录下是否存在非 PromptHub 托管的外部同名 Skill 冲突，并生成双侧对比元数据。
 *
 * @param {{ skill: SkillPlatformIdentity; platform: SkillPlatform; platformSkillsDir: string; activationRecord?: PlatformActivationRecord }} params 检测上下文
 * @returns {Promise<SkillSameNameConflictInfo | null>} 存在外部同名冲突时返回双侧对比信息，否则返回 null
 * @throws {Error} 当 Skill 名称非法时抛出异常
 */
export async function inspectSkillSameNameConflict(params: {
  skill: SkillPlatformIdentity;
  platform: SkillPlatform;
  platformSkillsDir: string;
  activationRecord?: PlatformActivationRecord;
}): Promise<SkillSameNameConflictInfo | null> {
  if (params.platform.skillsSupported === false) {
    return null;
  }
  validateSkillName(params.skill.name);
  const targetDir = path.join(params.platformSkillsDir, params.skill.name);

  let targetStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    targetStat = await fs.lstat(targetDir);
  } catch {
    return null;
  }
  if (targetStat === undefined || targetStat === null) {
    return null;
  }

  if (params.activationRecord?.skillId === params.skill.id) {
    return null;
  }
  if (params.activationRecord !== undefined) {
    // 已被 PromptHub 托管给其他 Skill 项，属于库内跨 Skill 激活而非外部非托管同名冲突
    return null;
  }

  const localRepoPath = params.skill.local_repo_path?.trim();
  if (
    localRepoPath !== undefined &&
    localRepoPath.length > 0 &&
    isSameFilesystemPath(targetDir, localRepoPath)
  ) {
    return null;
  }

  if (targetStat.isSymbolicLink()) {
    try {
      const linked = path.resolve(
        path.dirname(targetDir),
        await fs.readlink(targetDir),
      );
      if (
        localRepoPath !== undefined &&
        localRepoPath.length > 0 &&
        isSameFilesystemPath(linked, localRepoPath)
      ) {
        return null;
      }
    } catch {
      // 软链接不可读时交由后续逻辑判断
    }
    const brokenCheck = await inspectBrokenSymlink(targetDir);
    if (brokenCheck.isBroken) {
      return null;
    }
  }

  const agentVariant = await summarizeSkillVariantDirectory(targetDir);
  let libraryVariant: SkillSameNameVariantSummary;
  if (localRepoPath !== undefined && localRepoPath.length > 0) {
    libraryVariant = await summarizeSkillVariantDirectory(localRepoPath);
  } else {
    libraryVariant = {
      path: "",
      updatedAt: 0,
      fileCount: 1,
      excerpt: params.skill.name,
    };
  }

  return {
    skillId: params.skill.id,
    skillName: params.skill.name,
    platformId: params.platform.id,
    platformName: params.platform.name,
    agentVariant,
    libraryVariant,
  };
}

/**
 * 生成安全的同名冲突原件备份目录，确保在替换为库版前完整留存 Agent 原件。
 *
 * @param {string} backupsDir PromptHub 备份根目录
 * @param {string} platformId 目标平台 ID
 * @param {string} skillName Skill 名称
 * @returns {string} 唯一备份目录绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function buildConflictBackupPath(
  backupsDir: string,
  platformId: string,
  skillName: string,
): string {
  const safePlatform = platformId.replace(/[^a-zA-Z0-9._-]+/gu, "_");
  const timestamp = new Date().toISOString().replace(/[:.]/gu, "-");
  return path.join(
    backupsDir,
    SKILL_CONFLICT_BACKUP_DIR_NAME,
    safePlatform,
    `${skillName}-${timestamp}`,
  );
}

/**
 * 解析文件系统真实路径，若目标不存在则回退到绝对规范路径。
 *
 * @param {string} targetPath 待解析路径
 * @returns {Promise<string>} 解析后的真实路径或绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
async function resolveCanonicalOrRawPath(targetPath: string): Promise<string> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * 核验目标路径上的悬空软链接是否确实归属于当前 Skill：
 * - 若平台激活记录存在：仅当 `activationRecord.skillId === skill.id` 时归属当前 Skill；
 * - 若平台激活记录缺失：仅当软链接指向当前 Skill 的 `local_repo_path` 或 PromptHub 托管库内同名目录时归属当前 Skill。
 *
 * @param {{ skill: SkillPlatformIdentity; targetPath: string; symlinkTarget?: string; activationRecord?: PlatformActivationRecord }} params 归属核验上下文
 * @returns {boolean} 确属当前 Skill 时返回 true，否则返回 false
 * @throws {Error} 本函数不主动抛出异常
 */
function isOwnedBrokenSymlink(params: {
  skill: SkillPlatformIdentity;
  targetPath: string;
  symlinkTarget?: string;
  activationRecord?: PlatformActivationRecord;
}): boolean {
  if (params.activationRecord !== undefined) {
    return params.activationRecord.skillId === params.skill.id;
  }
  const rawLinkTarget = params.symlinkTarget?.trim();
  if (rawLinkTarget === undefined || rawLinkTarget.length === 0) {
    return false;
  }
  const resolvedLinkTarget = path.resolve(
    path.dirname(params.targetPath),
    rawLinkTarget,
  );
  const localRepoPath = params.skill.local_repo_path?.trim();
  if (
    localRepoPath !== undefined &&
    localRepoPath.length > 0 &&
    !isRemoteUrl(localRepoPath) &&
    isSameFilesystemPath(resolvedLinkTarget, localRepoPath)
  ) {
    return true;
  }
  try {
    const managedSkillPath = path.join(getSkillsDir(), params.skill.name);
    if (isSameFilesystemPath(resolvedLinkTarget, managedSkillPath)) {
      return true;
    }
  } catch {
    // 若运行路径未初始化则不扩大归属范围
  }
  return false;
}

/**
 * 双向裁决外部同名 Skill 冲突：
 * - `keep_agent`: 保留 Agent 原件不覆盖，直接跳过；
 * - `use_library`: 校验非同路径自删后，先将 Agent 原件完整备份至 `backups/skill-conflicts/`，再替换为 PromptHub 托管库版；若替换失败则自动将原件恢复回原位。
 *
 * @param {{ skill: SkillPlatformIdentity; platform: SkillPlatform; platformSkillsDir: string; backupsDir: string; decision: SkillSameNameConflictDecision; installLibrarySkill: () => Promise<void> }} params 裁决上下文与安装回调
 * @returns {Promise<ResolveSkillSameNameConflictResult>} 裁决结果（含备份路径）
 * @throws {Error} 当 `decision` 非法、目标与源为同一路径、原件备份失败或库版替换失败时抛出异常
 */
export async function resolveSkillSameNameConflict(params: {
  skill: SkillPlatformIdentity;
  platform: SkillPlatform;
  platformSkillsDir: string;
  backupsDir: string;
  decision: SkillSameNameConflictDecision;
  installLibrarySkill: () => Promise<void>;
}): Promise<ResolveSkillSameNameConflictResult> {
  if (params.platform.skillsSupported === false) {
    throw new Error(`${params.platform.name} does not support local Skills`);
  }
  validateSkillName(params.skill.name);

  if (params.decision === "keep_agent") {
    return {
      skillId: params.skill.id,
      platformId: params.platform.id,
      decision: "keep_agent",
    };
  }

  if (params.decision !== "use_library") {
    throw new Error(`不支持的同名冲突裁决动作: ${String(params.decision)}`);
  }

  const targetDir = path.join(params.platformSkillsDir, params.skill.name);
  const localRepoPath = params.skill.local_repo_path?.trim();
  if (
    localRepoPath !== undefined &&
    localRepoPath.length > 0 &&
    !isRemoteUrl(localRepoPath)
  ) {
    if (isSameFilesystemPath(targetDir, localRepoPath)) {
      throw new Error("目标路径与 Skill 源目录指向同一位置，已拒绝覆盖删除");
    }
    const canonicalTarget = await resolveCanonicalOrRawPath(targetDir);
    const canonicalSource = await resolveCanonicalOrRawPath(localRepoPath);
    if (isSameFilesystemPath(canonicalTarget, canonicalSource)) {
      throw new Error("目标路径与 Skill 源目录解析后指向同一位置，已拒绝覆盖删除");
    }
  }

  let backupPath: string | undefined;
  let originalSymlinkTarget: string | undefined;

  let targetStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    targetStat = await fs.lstat(targetDir);
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  if (targetStat !== null) {
    backupPath = buildConflictBackupPath(
      params.backupsDir,
      params.platform.id,
      params.skill.name,
    );
    await fs.mkdir(path.dirname(backupPath), { recursive: true });
    if (targetStat.isSymbolicLink()) {
      const brokenCheck = await inspectBrokenSymlink(targetDir);
      originalSymlinkTarget = brokenCheck.symlinkTarget;
      if (brokenCheck.isBroken) {
        await fs.mkdir(backupPath, { recursive: true });
        await fs.writeFile(
          path.join(backupPath, "symlink-target.txt"),
          `${brokenCheck.symlinkTarget ?? ""}\n`,
          "utf8",
        );
      } else {
        const resolvedSource = await fs.realpath(targetDir);
        await fs.cp(resolvedSource, backupPath, { recursive: true });
      }
    } else {
      await fs.cp(targetDir, backupPath, { recursive: true });
    }
    await fs.rm(targetDir, { recursive: true, force: true });
  }

  try {
    await params.installLibrarySkill();
  } catch (installError: unknown) {
    if (backupPath !== undefined) {
      let targetMissing = false;
      try {
        await fs.lstat(targetDir);
      } catch (statError: unknown) {
        if (getErrorCode(statError) === "ENOENT") {
          targetMissing = true;
        }
      }
      if (targetMissing) {
        try {
          if (originalSymlinkTarget !== undefined) {
            await fs.symlink(originalSymlinkTarget, targetDir, "dir");
          } else {
            await fs.cp(backupPath, targetDir, { recursive: true });
          }
        } catch {
          // 若软链回滚失败则尽力尝试从备份副本恢复目录
          if (originalSymlinkTarget !== undefined) {
            try {
              await fs.cp(backupPath, targetDir, { recursive: true });
            } catch {
              // 备份目录本身仍完整保留于 backups/skill-conflicts
            }
          }
        }
      }
    }
    throw installError;
  }

  return {
    skillId: params.skill.id,
    platformId: params.platform.id,
    decision: "use_library",
    backupPath,
    installedPath: targetDir,
  };
}

/**
 * 扫描单个 Skill 的源目录与各 Agent 平台目标，识别源目录被删或归属本 Skill 的软链接断链异常状态。
 *
 * @param {{ skill: SkillPlatformIdentity; platforms: SkillPlatform[]; getPlatformSkillsDir: (platform: SkillPlatform) => string }} params 扫描上下文
 * @returns {Promise<SkillDanglingStatus>} 结构化断链检测结果
 * @throws {Error} 当 Skill 名称非法或读取目录遇到非预期错误时抛出异常
 */
export async function inspectSkillDanglingStatus(params: {
  skill: SkillPlatformIdentity;
  platforms: SkillPlatform[];
  getPlatformSkillsDir: (platform: SkillPlatform) => string;
}): Promise<SkillDanglingStatus> {
  validateSkillName(params.skill.name);
  const sourceMissing = await isSkillSourceDangling(params.skill);
  const danglingTargets: SkillDanglingTargetEntry[] = [];

  for (const platform of params.platforms) {
    if (platform.skillsSupported === false) {
      continue;
    }
    const skillsDir = params.getPlatformSkillsDir(platform);
    const targetPath = path.join(skillsDir, params.skill.name);
    const activationPath = path.join(skillsDir, PLATFORM_ACTIVATION_STATE_FILE);
    const activationState = await readActivationState(activationPath);
    const activationRecord = activationState[params.skill.name];

    const broken = await inspectBrokenSymlink(targetPath);
    if (broken.isBroken) {
      const owned = isOwnedBrokenSymlink({
        skill: params.skill,
        targetPath,
        symlinkTarget: broken.symlinkTarget,
        activationRecord,
      });
      if (owned) {
        danglingTargets.push({
          platformId: platform.id,
          platformName: platform.name,
          targetPath,
          reason: "broken-symlink",
          symlinkTarget: broken.symlinkTarget,
        });
      }
      continue;
    }

    if (sourceMissing && activationRecord?.skillId === params.skill.id) {
      danglingTargets.push({
        platformId: platform.id,
        platformName: platform.name,
        targetPath,
        reason: "source-deleted",
      });
    }
  }

  return {
    skillId: params.skill.id,
    skillName: params.skill.name,
    isDangling: sourceMissing || danglingTargets.length > 0,
    sourceMissing,
    sourcePath: params.skill.local_repo_path,
    danglingTargets,
  };
}

/**
 * 清理 Skill 的断链目标：删除前复核 `lstat` 仍为归属本 Skill 的悬空软链并以 `unlink` 移除，同时清理平台失效激活记录并按需解除孤立源绑定。
 *
 * @param {{ skill: SkillPlatformIdentity; platforms: SkillPlatform[]; getPlatformSkillsDir: (platform: SkillPlatform) => string; platformIds?: string[]; clearOrphanedSourcePath?: () => void }} params 清理上下文
 * @returns {Promise<CleanupSkillDanglingResult>} 清理统计与剩余断链目标
 * @throws {Error} 当 Skill 名称非法或删除软链接失败时抛出异常
 */
export async function cleanupSkillDangling(params: {
  skill: SkillPlatformIdentity;
  platforms: SkillPlatform[];
  getPlatformSkillsDir: (platform: SkillPlatform) => string;
  platformIds?: string[];
  clearOrphanedSourcePath?: () => void;
}): Promise<CleanupSkillDanglingResult> {
  const skillPlatforms = params.platforms.filter(
    (platform) => platform.skillsSupported !== false,
  );
  const initialStatus = await inspectSkillDanglingStatus({
    skill: params.skill,
    platforms: skillPlatforms,
    getPlatformSkillsDir: params.getPlatformSkillsDir,
  });

  let filterSet: Set<string> | null = null;
  if (params.platformIds !== undefined && params.platformIds.length > 0) {
    filterSet = new Set(params.platformIds);
  }

  const cleanedPlatformIds: string[] = [];
  const removedPaths: string[] = [];
  const platformById = new Map<string, SkillPlatform>();
  for (const platform of skillPlatforms) {
    platformById.set(platform.id, platform);
  }

  for (const entry of initialStatus.danglingTargets) {
    if (filterSet !== null && !filterSet.has(entry.platformId)) {
      continue;
    }

    const platform = platformById.get(entry.platformId);
    let activationRecord: PlatformActivationRecord | undefined;
    let activationPath: string | undefined;
    let activationState: Record<string, PlatformActivationRecord> | undefined;
    if (platform !== undefined) {
      activationPath = path.join(
        params.getPlatformSkillsDir(platform),
        PLATFORM_ACTIVATION_STATE_FILE,
      );
      activationState = await readActivationState(activationPath);
      activationRecord = activationState[params.skill.name];
    }

    if (entry.reason === "broken-symlink") {
      let currentStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
      try {
        currentStat = await fs.lstat(entry.targetPath);
      } catch (error: unknown) {
        if (getErrorCode(error) !== "ENOENT") {
          throw error;
        }
      }
      if (currentStat !== null) {
        if (!currentStat.isSymbolicLink()) {
          // 已被替换为普通文件或目录，绝不删除
          continue;
        }
        const recheck = await inspectBrokenSymlink(entry.targetPath);
        if (!recheck.isBroken) {
          continue;
        }
        const stillOwned = isOwnedBrokenSymlink({
          skill: params.skill,
          targetPath: entry.targetPath,
          symlinkTarget: recheck.symlinkTarget,
          activationRecord,
        });
        if (!stillOwned) {
          continue;
        }
        await fs.unlink(entry.targetPath);
        removedPaths.push(entry.targetPath);
      }
    }

    if (
      activationPath !== undefined &&
      activationState !== undefined &&
      activationState[params.skill.name]?.skillId === params.skill.id
    ) {
      delete activationState[params.skill.name];
      await writeActivationState(activationPath, activationState);
    }
    cleanedPlatformIds.push(entry.platformId);
  }

  let clearedOrphanedSource = false;
  const remainingBeforeSourceClear = initialStatus.danglingTargets.filter(
    (entry) => !cleanedPlatformIds.includes(entry.platformId),
  );
  if (
    initialStatus.sourceMissing &&
    params.clearOrphanedSourcePath !== undefined &&
    (filterSet === null || remainingBeforeSourceClear.length === 0)
  ) {
    params.clearOrphanedSourcePath();
    clearedOrphanedSource = true;
  }

  let nextLocalRepoPath = params.skill.local_repo_path;
  if (clearedOrphanedSource) {
    nextLocalRepoPath = undefined;
  }
  const nextSkill: SkillPlatformIdentity = {
    ...params.skill,
    local_repo_path: nextLocalRepoPath,
  };
  const finalStatus = await inspectSkillDanglingStatus({
    skill: nextSkill,
    platforms: skillPlatforms,
    getPlatformSkillsDir: params.getPlatformSkillsDir,
  });

  return {
    skillId: params.skill.id,
    cleanedPlatformIds,
    removedPaths,
    clearedOrphanedSource,
    remainingDanglingTargets: finalStatus.danglingTargets,
  };
}
