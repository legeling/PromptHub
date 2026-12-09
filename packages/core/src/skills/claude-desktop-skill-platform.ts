import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import {
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
} from "../platform-paths";
import {
  CLAUDE_DESKTOP_MANAGED_MARKER_FILE,
  CLAUDE_DESKTOP_MANAGED_OWNER,
  CLAUDE_DESKTOP_MANIFEST_INDENT,
  CLAUDE_DESKTOP_PLATFORM_ID,
  CLAUDE_DESKTOP_SKILL_ENTRY_FILE,
  CLAUDE_DESKTOP_SKILLS_SUBDIR,
  discoverClaudeDesktopAccountRoots,
  discoverClaudeDesktopSkillScanRoots,
  findManifestSkillEntry,
  isEnoentError,
  isPromptHubManagedSkillCopy,
  isRealPathWithinRoot,
  isSafePathSegment,
  isSafeRegularDirectory,
  isSafeRegularFileWithin,
  isStrictChildRealPath,
  manifestHasManagedSkillEntry,
  readAccountManifestObject,
  readAccountManifestRaw,
  restoreAccountManifestRaw,
  updateAccountManifest,
  verifyAccountSkillsDirForMutation,
  type ManagedMarkerPayload,
} from "./claude-desktop-skill-manifest";
import { replaceSkillDestination } from "./destination";
import { SkillPlatformError } from "./platform-error";
import { isInternalSkillRepoEntry, validateSkillName } from "./platform-files";
import { parseSkillMd } from "./skill-frontmatter";

export {
  CLAUDE_DESKTOP_PLATFORM_ID,
  discoverClaudeDesktopAccountRoots,
  discoverClaudeDesktopSkillScanRoots,
};

const CLAUDE_DESKTOP_NO_ACCOUNTS_MESSAGE =
  "未检测到已初始化的 Claude Desktop Cowork 账号目录，请先登录 Claude Desktop 并初始化 Cowork 后再分发";

export interface ClaudeDesktopPlatformOptions {
  overrides?: Record<string, string>;
}

interface AccountInstallRollbackRecord {
  accountRoot: string;
  skillsDir: string;
  skillsDirExisted: boolean;
  targetSkillDir: string;
  previousSkillBackupDir: string | null;
  previousManifestRaw: Buffer | null;
  targetWritten: boolean;
  manifestWritten: boolean;
}

interface AccountUninstallPlanItem {
  accountRoot: string;
  targetSkillDir: string;
  removeDirectory: boolean;
}

interface AccountUninstallRollbackRecord {
  accountRoot: string;
  targetSkillDir: string;
  removedSkillBackupDir: string | null;
  previousManifestRaw: Buffer | null;
  directoryRemoved: boolean;
  manifestUpdated: boolean;
}

const mutationQueues = new Map<string, Promise<void>>();

/**
 * 判断给定平台 ID 是否为独立内置的 Claude Desktop 平台。
 *
 * @param platformId - 平台标识
 * @returns 为 `"claude-desktop"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isClaudeDesktopPlatform(platformId: string): boolean {
  return platformId === CLAUDE_DESKTOP_PLATFORM_ID;
}

/**
 * 解析当前生效的 Claude Desktop 配置根目录（优先采用调用方注入覆盖路径）。
 *
 * @param platform - 平台定义
 * @param options - 可选根目录覆盖项
 * @returns 规范化绝对根目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveDesktopRootDir(
  platform: SkillPlatform,
  options?: ClaudeDesktopPlatformOptions,
): string {
  const override = options?.overrides?.[platform.id]?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.resolve(getDefaultPlatformRootDir(platform));
}

/**
 * 对同一 Claude Desktop 根目录的写操作进行串行化加锁，避免并发修改 `manifest.json` 造成丢失。
 *
 * @param rootDir - 根目录绝对路径
 * @param operation - 临界区异步操作
 * @returns 操作返回值
 * @throws {Error} 向上传播临界区异常
 */
async function withDesktopMutationLock<T>(
  rootDir: string,
  operation: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(rootDir);
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  mutationQueues.set(key, chained);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (mutationQueues.get(key) === chained) {
      mutationQueues.delete(key);
    }
  }
}

/**
 * 通过 `lstat` 检测路径是否存在（不跟随符号链接）。
 *
 * @param targetPath - 待检测路径
 * @returns 存在时返回 `true`，`ENOENT` 返回 `false`
 * @throws {Error} 非 `ENOENT` 文件系统错误时向上抛出
 */
async function pathExistsLstat(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (error) {
    if (isEnoentError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * 递归复制目录内常规文件与子目录（严格跳过符号链接，用于原子回滚备份与还原）。
 *
 * @param sourceDir - 源目录
 * @param destinationDir - 目标目录
 * @returns 复制完成时返回 resolved Promise
 * @throws {Error} 读写文件系统失败时抛出异常
 */
async function copyDirectoryPlain(
  sourceDir: string,
  destinationDir: string,
): Promise<void> {
  const realSource = await fs.realpath(sourceDir);
  await fs.mkdir(destinationDir, { recursive: true });
  async function walk(currentSrc: string, currentDest: string): Promise<void> {
    const entries = await fs.readdir(currentSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const srcPath = path.join(currentSrc, entry.name);
      const destPath = path.join(currentDest, entry.name);
      if (entry.isDirectory()) {
        const realChild = await fs.realpath(srcPath);
        if (!isRealPathWithinRoot(realSource, realChild)) {
          continue;
        }
        await fs.mkdir(destPath, { recursive: true });
        await walk(srcPath, destPath);
        continue;
      }
      if (entry.isFile()) {
        const realFile = await fs.realpath(srcPath);
        if (!isRealPathWithinRoot(realSource, realFile)) {
          continue;
        }
        await fs.copyFile(srcPath, destPath);
      }
    }
  }
  await walk(sourceDir, destinationDir);
}

/**
 * 在分发前校验源 Skill 包目录及 `SKILL.md` 入口文件真实有效、非符号链接且不逃逸源根，并提取简介。
 *
 * @param sourceDir - 规范 Skill 源目录
 * @returns 源目录真实路径与解析出的简介文本
 * @throws {SkillPlatformError} 源目录无效、缺少 `SKILL.md` 或 `SKILL.md` 为软链/逃逸边界时抛出异常
 */
async function validateAndReadSourceSkillEntry(
  sourceDir: string,
): Promise<{ realSource: string; description: string }> {
  let sourceStat;
  try {
    sourceStat = await fs.lstat(sourceDir);
  } catch {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop Skill 源目录不可访问: ${sourceDir}`,
    );
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop 拒绝分发符号链接或非目录 Skill 源路径: ${sourceDir}`,
    );
  }
  const realSource = await fs.realpath(sourceDir);
  const skillMdPath = path.join(sourceDir, CLAUDE_DESKTOP_SKILL_ENTRY_FILE);
  let entryStat;
  try {
    entryStat = await fs.lstat(skillMdPath);
  } catch {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop Skill 源包缺少合法 SKILL.md，已拒绝分发: ${skillMdPath}`,
    );
  }
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop 拒绝分发符号链接或非常规 SKILL.md: ${skillMdPath}`,
    );
  }
  const realEntry = await fs.realpath(skillMdPath);
  if (!isRealPathWithinRoot(realSource, realEntry)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop Skill 源包 SKILL.md 逃逸源目录边界: ${skillMdPath}`,
    );
  }
  const raw = await fs.readFile(skillMdPath, "utf8");
  const parsed = parseSkillMd(raw);
  let description = "";
  if (parsed?.frontmatter.description) {
    description = parsed.frontmatter.description.trim();
  }
  return { realSource, description };
}

/**
 * 递归复制源 Skill 包目录到暂存目录（严格跳过符号链接与内部元数据文件），并在根目录写入托管标记文件。
 *
 * @param sourceDir - 源 Skill 目录
 * @param realSource - 已验证的源目录真实路径
 * @param targetDir - 目标 `skills/<skillName>` 目录
 * @param skillName - Skill 名称
 * @returns 写入完成时返回 resolved Promise
 * @throws {Error} 复制、缺少合法 `SKILL.md` 或原子替换失败时抛出异常
 */
async function copySkillPackageToAccount(
  sourceDir: string,
  realSource: string,
  targetDir: string,
  skillName: string,
): Promise<void> {
  await replaceSkillDestination(targetDir, async (stageDir) => {
    await fs.mkdir(stageDir, { recursive: true });
    async function copyDir(currentSrc: string, currentDest: string): Promise<void> {
      const entries = await fs.readdir(currentSrc, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.isSymbolicLink() ||
          isInternalSkillRepoEntry(entry.name) ||
          entry.name === CLAUDE_DESKTOP_MANAGED_MARKER_FILE
        ) {
          continue;
        }
        const srcPath = path.join(currentSrc, entry.name);
        const destPath = path.join(currentDest, entry.name);
        if (entry.isDirectory()) {
          const realChild = await fs.realpath(srcPath);
          if (!isRealPathWithinRoot(realSource, realChild)) {
            continue;
          }
          await fs.mkdir(destPath, { recursive: true });
          await copyDir(srcPath, destPath);
          continue;
        }
        if (entry.isFile()) {
          const realFile = await fs.realpath(srcPath);
          if (!isRealPathWithinRoot(realSource, realFile)) {
            continue;
          }
          await fs.copyFile(srcPath, destPath);
        }
      }
    }
    await copyDir(sourceDir, stageDir);
    const stagedRealDir = await fs.realpath(stageDir);
    const stagedEntry = path.join(stageDir, CLAUDE_DESKTOP_SKILL_ENTRY_FILE);
    if (!(await isSafeRegularFileWithin(stagedEntry, stagedRealDir))) {
      throw new SkillPlatformError(
        "path-unavailable",
        `Claude Desktop 暂存包缺少合法 SKILL.md，已中止落盘: ${skillName}`,
      );
    }
    const marker: ManagedMarkerPayload = {
      managedBy: CLAUDE_DESKTOP_MANAGED_OWNER,
      skillName,
      updatedAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(stageDir, CLAUDE_DESKTOP_MANAGED_MARKER_FILE),
      `${JSON.stringify(marker, null, CLAUDE_DESKTOP_MANIFEST_INDENT)}\n`,
      "utf8",
    );
  });
}

/**
 * 回滚多账号分发过程中已写入的副本目录与 `manifest.json` 变更。
 *
 * @param records - 本次分发过程记录的账号状态快照列表
 * @returns 回滚完成时返回 resolved Promise
 * @throws {never} 回滚尽力恢复全部账号并吞掉次生清理错误
 */
async function rollbackAccountInstalls(
  records: AccountInstallRollbackRecord[],
): Promise<void> {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const rec = records[index];
    if (rec.manifestWritten) {
      await restoreAccountManifestRaw(
        rec.accountRoot,
        rec.previousManifestRaw,
      ).catch(() => undefined);
    }
    if (rec.targetWritten) {
      if (rec.previousSkillBackupDir) {
        const backupDir = rec.previousSkillBackupDir;
        await replaceSkillDestination(rec.targetSkillDir, async (stageDir) => {
          await copyDirectoryPlain(backupDir, stageDir);
        }).catch(() => undefined);
      } else {
        await fs
          .rm(rec.targetSkillDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
    if (!rec.skillsDirExisted) {
      await fs.rmdir(rec.skillsDir).catch(() => undefined);
    }
  }
}

/**
 * 回滚卸载过程中已删除的副本目录与已修改的 `manifest.json`。
 *
 * @param records - 本次卸载过程记录的账号状态快照列表
 * @returns 回滚完成时返回 resolved Promise
 * @throws {never} 回滚尽力恢复全部账号并吞掉次生清理错误
 */
async function rollbackAccountUninstalls(
  records: AccountUninstallRollbackRecord[],
): Promise<void> {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const rec = records[index];
    if (rec.manifestUpdated) {
      await restoreAccountManifestRaw(
        rec.accountRoot,
        rec.previousManifestRaw,
      ).catch(() => undefined);
    }
    if (rec.directoryRemoved && rec.removedSkillBackupDir) {
      const backupDir = rec.removedSkillBackupDir;
      await replaceSkillDestination(rec.targetSkillDir, async (stageDir) => {
        await copyDirectoryPlain(backupDir, stageDir);
      }).catch(() => undefined);
    }
  }
}

/**
 * 以 copy 模式将受管 Skill 原子分发到所有已初始化 Claude Desktop Cowork 账号目录并维护 `manifest.json`。
 * - 源包缺少合法非软链 `SKILL.md` 时严拒分发；
 * - 无已初始化账号目录时 fail-closed 抛错，绝不创建伪造目录结构；
 * - 任一账号已存在同名但非 PromptHub 托管的条目或软链时，拒写以保护用户原有未托管条目；
 * - 任一账号写副本或写 `manifest.json` 失败时，原子回滚所有已改动账号至原状。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param sourceDir - 规范 Skill 源目录
 * @param options - 可选根目录覆盖项
 * @returns 分发完成时返回 resolved Promise
 * @throws {SkillPlatformError} 源包非法、账号未初始化、存在软链或同名未托管冲突时抛出结构化错误
 */
export async function installClaudeDesktopSkill(
  platform: SkillPlatform,
  skillName: string,
  sourceDir: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<void> {
  validateSkillName(skillName);
  const rootDir = resolveDesktopRootDir(platform, options);
  if (hasUnsafeEnvironmentRootSymlink(rootDir)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop root: ${rootDir}`,
    );
  }

  await withDesktopMutationLock(rootDir, async () => {
    const { realSource, description } =
      await validateAndReadSourceSkillEntry(sourceDir);

    const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
    if (accountRoots.length === 0) {
      throw new SkillPlatformError(
        "path-unavailable",
        CLAUDE_DESKTOP_NO_ACCOUNTS_MESSAGE,
      );
    }

    // 预检全部账号，避免部分账号写入后在后续账号撞到未托管冲突或软链
    for (const accountRoot of accountRoots) {
      const verifiedSkills = await verifyAccountSkillsDirForMutation(
        rootDir,
        accountRoot,
        { allowMissing: true },
      );
      const manifest = await readAccountManifestObject(accountRoot);
      const targetSkillDir = path.join(verifiedSkills.skillsDir, skillName);
      let targetStat = null;
      try {
        targetStat = await fs.lstat(targetSkillDir);
      } catch (error) {
        if (!isEnoentError(error)) {
          throw error;
        }
      }
      if (targetStat) {
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
          throw new SkillPlatformError(
            "path-unavailable",
            `Refusing to overwrite symlinked or non-directory Claude Desktop skill: ${targetSkillDir}`,
          );
        }
        if (verifiedSkills.realSkillsDir) {
          const realTarget = await fs.realpath(targetSkillDir);
          if (!isStrictChildRealPath(verifiedSkills.realSkillsDir, realTarget)) {
            throw new SkillPlatformError(
              "path-unavailable",
              `Claude Desktop skill target escapes skills directory: ${targetSkillDir}`,
            );
          }
        }
        const managed = await isPromptHubManagedSkillCopy(
          targetSkillDir,
          skillName,
        );
        if (!managed) {
          throw new SkillPlatformError(
            "target-conflict",
            `Claude Desktop 已存在同名未托管 Skill，已拒绝覆盖: ${skillName}`,
          );
        }
      } else {
        const existingEntry = findManifestSkillEntry(manifest, skillName);
        if (existingEntry && !manifestHasManagedSkillEntry(manifest, skillName)) {
          throw new SkillPlatformError(
            "target-conflict",
            `Claude Desktop manifest 已存在同名未托管 Skill 条目，已拒绝覆盖: ${skillName}`,
          );
        }
      }
    }

    const rollbackRecords: AccountInstallRollbackRecord[] = [];
    const rollbackScratchRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-cd-install-rollback-"),
    );
    try {
      for (let index = 0; index < accountRoots.length; index += 1) {
        const accountRoot = accountRoots[index];
        const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
        const targetSkillDir = path.join(skillsDir, skillName);
        const skillsDirExisted = await pathExistsLstat(skillsDir);
        const targetExisted = await pathExistsLstat(targetSkillDir);
        let previousSkillBackupDir: string | null = null;
        if (targetExisted) {
          previousSkillBackupDir = path.join(
            rollbackScratchRoot,
            `prev-skill-${index}`,
          );
          await copyDirectoryPlain(targetSkillDir, previousSkillBackupDir);
        }
        const previousManifestRaw = await readAccountManifestRaw(accountRoot);
        const record: AccountInstallRollbackRecord = {
          accountRoot,
          skillsDir,
          skillsDirExisted,
          targetSkillDir,
          previousSkillBackupDir,
          previousManifestRaw,
          targetWritten: false,
          manifestWritten: false,
        };
        rollbackRecords.push(record);

        if (!skillsDirExisted) {
          await fs.mkdir(skillsDir, { recursive: true });
        }
        await copySkillPackageToAccount(
          sourceDir,
          realSource,
          targetSkillDir,
          skillName,
        );
        record.targetWritten = true;
        await updateAccountManifest(accountRoot, {
          upsert: { skillId: skillName, description },
        });
        record.manifestWritten = true;
      }
    } catch (error) {
      await rollbackAccountInstalls(rollbackRecords);
      throw error;
    } finally {
      await fs
        .rm(rollbackScratchRoot, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });
}

/**
 * 从所有已初始化 Claude Desktop Cowork 账号目录卸载 PromptHub 托管的 Skill 副本及对应 `manifest.json` 条目。
 * - 逐层校验 `<rootDir>` 到账号 `skills/` 父目录及目标自身无软链与越界；
 * - 严格跳过并保留无 PromptHub 托管标记的用户原有未托管条目；
 * - 若目标目录已不存在但 `manifest.json` 仍残留该 Skill 的 PromptHub 托管条目，一并清理以确保重试收敛；
 * - 任一账号删除或写清单失败时自动回滚已改动账号。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param options - 可选根目录覆盖项
 * @returns 卸载完成时返回 resolved Promise
 * @throws {SkillPlatformError} 根目录/父目录/目标命中软链或 manifest 损坏时抛出异常
 */
export async function uninstallClaudeDesktopSkill(
  platform: SkillPlatform,
  skillName: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<void> {
  validateSkillName(skillName);
  const rootDir = resolveDesktopRootDir(platform, options);
  if (hasUnsafeEnvironmentRootSymlink(rootDir)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop root: ${rootDir}`,
    );
  }

  await withDesktopMutationLock(rootDir, async () => {
    const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
    const plan: AccountUninstallPlanItem[] = [];

    for (const accountRoot of accountRoots) {
      const verifiedSkills = await verifyAccountSkillsDirForMutation(
        rootDir,
        accountRoot,
        { allowMissing: true },
      );
      const manifest = await readAccountManifestObject(accountRoot);
      const targetSkillDir = path.join(verifiedSkills.skillsDir, skillName);

      let targetStat = null;
      if (verifiedSkills.exists) {
        try {
          targetStat = await fs.lstat(targetSkillDir);
        } catch (error) {
          if (!isEnoentError(error)) {
            throw error;
          }
        }
      }

      if (targetStat) {
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
          throw new SkillPlatformError(
            "path-unavailable",
            `Refusing to remove symlinked or non-directory Claude Desktop skill: ${targetSkillDir}`,
          );
        }
        const realTarget = await fs.realpath(targetSkillDir);
        if (
          !verifiedSkills.realSkillsDir ||
          !isStrictChildRealPath(verifiedSkills.realSkillsDir, realTarget)
        ) {
          throw new SkillPlatformError(
            "path-unavailable",
            `Path traversal detected: skill realpath escapes Claude Desktop account skills directory`,
          );
        }
        const managed = await isPromptHubManagedSkillCopy(
          targetSkillDir,
          skillName,
        );
        if (managed) {
          plan.push({
            accountRoot,
            targetSkillDir,
            removeDirectory: true,
          });
        }
        continue;
      }

      if (manifestHasManagedSkillEntry(manifest, skillName)) {
        plan.push({
          accountRoot,
          targetSkillDir,
          removeDirectory: false,
        });
      }
    }

    if (plan.length === 0) {
      return;
    }

    const rollbackRecords: AccountUninstallRollbackRecord[] = [];
    const rollbackScratchRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-cd-uninstall-rollback-"),
    );
    try {
      for (let index = 0; index < plan.length; index += 1) {
        const item = plan[index];
        let removedSkillBackupDir: string | null = null;
        if (item.removeDirectory) {
          removedSkillBackupDir = path.join(
            rollbackScratchRoot,
            `removed-skill-${index}`,
          );
          await copyDirectoryPlain(item.targetSkillDir, removedSkillBackupDir);
        }
        const previousManifestRaw = await readAccountManifestRaw(
          item.accountRoot,
        );
        const record: AccountUninstallRollbackRecord = {
          accountRoot: item.accountRoot,
          targetSkillDir: item.targetSkillDir,
          removedSkillBackupDir,
          previousManifestRaw,
          directoryRemoved: false,
          manifestUpdated: false,
        };
        rollbackRecords.push(record);

        if (item.removeDirectory) {
          await fs.rm(item.targetSkillDir, { recursive: true, force: true });
          record.directoryRemoved = true;
        }
        await updateAccountManifest(item.accountRoot, {
          removeSkillId: skillName,
        });
        record.manifestUpdated = true;
      }
    } catch (error) {
      await rollbackAccountUninstalls(rollbackRecords);
      throw error;
    } finally {
      await fs
        .rm(rollbackScratchRoot, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });
}

/**
 * 在 Agent Skills 视图中按具体绝对路径卸载单个账号下的 Claude Desktop 受管 Skill 目录，
 * 并同步清理该账号 `manifest.json` 对应托管条目。
 * - 逐层校验 `<rootDir>` 到账号 `skills/` 父目录及目标自身无软链且严格位于已初始化账号 `skills/` 内；
 * - 强制要求目标目录具备有效 `.prompthub-managed.json` 托管标记，若为用户未托管目录则严格拒删并保留原目录与清单项；
 * - 若目标目录已缺失但 `manifest.json` 残留该 Skill 的 PromptHub 托管条目，允许重试清理该失效托管清单项。
 *
 * @param platform - Claude Desktop 平台定义
 * @param platformSkillPath - 具体账号内的 Skill 目录路径
 * @param options - 可选根目录覆盖项
 * @returns 卸载完成时返回 resolved Promise
 * @throws {SkillPlatformError} 路径越界、命中软链、目标非 PromptHub 托管或不属于已初始化账号时抛出异常
 */
export async function uninstallClaudeDesktopPlatformSkill(
  platform: SkillPlatform,
  platformSkillPath: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<void> {
  const rootDir = resolveDesktopRootDir(platform, options);
  if (hasUnsafeEnvironmentRootSymlink(rootDir)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop root: ${rootDir}`,
    );
  }
  const resolvedTarget = path.resolve(platformSkillPath);

  await withDesktopMutationLock(rootDir, async () => {
    const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
    let matchedAccountRoot: string | null = null;
    let matchedSkillName: string | null = null;

    for (const accountRoot of accountRoots) {
      const skillsDir = path.resolve(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
      const relative = path.relative(skillsDir, resolvedTarget);
      if (
        !relative ||
        relative === "." ||
        relative.startsWith("..") ||
        path.isAbsolute(relative)
      ) {
        continue;
      }
      const segments = relative.split(path.sep).filter(Boolean);
      if (segments.length === 1 && isSafePathSegment(segments[0])) {
        matchedAccountRoot = accountRoot;
        matchedSkillName = segments[0];
        break;
      }
    }

    if (!matchedAccountRoot || !matchedSkillName) {
      throw new SkillPlatformError(
        "path-unavailable",
        "Path traversal detected: skill path is outside initialized Claude Desktop accounts",
      );
    }

    const verifiedSkills = await verifyAccountSkillsDirForMutation(
      rootDir,
      matchedAccountRoot,
      { allowMissing: true },
    );
    const manifest = await readAccountManifestObject(matchedAccountRoot);

    let stat = null;
    if (verifiedSkills.exists) {
      try {
        stat = await fs.lstat(resolvedTarget);
      } catch (error) {
        if (!isEnoentError(error)) {
          throw error;
        }
      }
    }

    if (!stat) {
      if (manifestHasManagedSkillEntry(manifest, matchedSkillName)) {
        await updateAccountManifest(matchedAccountRoot, {
          removeSkillId: matchedSkillName,
        });
      }
      return;
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SkillPlatformError(
        "path-unavailable",
        `Refusing to remove symlinked or non-directory Claude Desktop skill: ${resolvedTarget}`,
      );
    }
    const realTarget = await fs.realpath(resolvedTarget);
    if (
      !verifiedSkills.realSkillsDir ||
      !isStrictChildRealPath(verifiedSkills.realSkillsDir, realTarget)
    ) {
      throw new SkillPlatformError(
        "path-unavailable",
        "Path traversal detected: skill realpath escapes Claude Desktop account skills directory",
      );
    }

    const managed = await isPromptHubManagedSkillCopy(
      resolvedTarget,
      matchedSkillName,
    );
    if (!managed) {
      throw new SkillPlatformError(
        "target-conflict",
        `Claude Desktop 该 Skill 目录并非由 PromptHub 托管，已拒绝删除: ${matchedSkillName}`,
      );
    }

    const rollbackScratchRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-cd-path-uninstall-rollback-"),
    );
    const backupDir = path.join(rollbackScratchRoot, "removed-skill");
    const previousManifestRaw =
      await readAccountManifestRaw(matchedAccountRoot);
    const record: AccountUninstallRollbackRecord = {
      accountRoot: matchedAccountRoot,
      targetSkillDir: resolvedTarget,
      removedSkillBackupDir: backupDir,
      previousManifestRaw,
      directoryRemoved: false,
      manifestUpdated: false,
    };
    try {
      await copyDirectoryPlain(resolvedTarget, backupDir);
      await fs.rm(resolvedTarget, { recursive: true, force: true });
      record.directoryRemoved = true;
      await updateAccountManifest(matchedAccountRoot, {
        removeSkillId: matchedSkillName,
      });
      record.manifestUpdated = true;
    } catch (error) {
      await rollbackAccountUninstalls([record]);
      throw error;
    } finally {
      await fs
        .rm(rollbackScratchRoot, { recursive: true, force: true })
        .catch(() => undefined);
    }
  });
}

/**
 * 查询指定 Skill 是否已安装在任一已初始化 Claude Desktop Cowork 账号目录中。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param options - 可选根目录覆盖项
 * @returns 任一已初始化账号存在合法非软链 `SKILL.md` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function getClaudeDesktopSkillStatus(
  platform: SkillPlatform,
  skillName: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<boolean> {
  try {
    validateSkillName(skillName);
  } catch {
    return false;
  }
  const rootDir = resolveDesktopRootDir(platform, options);
  const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
  for (const accountRoot of accountRoots) {
    const realAccount = await fs.realpath(accountRoot).catch(() => null);
    if (!realAccount) {
      continue;
    }
    const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
    if (!(await isSafeRegularDirectory(skillsDir, realAccount))) {
      continue;
    }
    const realSkillsDir = await fs.realpath(skillsDir).catch(() => null);
    if (!realSkillsDir) {
      continue;
    }
    const skillDir = path.join(skillsDir, skillName);
    if (!(await isSafeRegularDirectory(skillDir, realSkillsDir))) {
      continue;
    }
    const skillMdPath = path.join(skillDir, CLAUDE_DESKTOP_SKILL_ENTRY_FILE);
    if (await isSafeRegularFileWithin(skillMdPath, realSkillsDir)) {
      return true;
    }
  }
  return false;
}

/**
 * 查询指定 Skill 在 Claude Desktop 已初始化账号目录中是否由 PromptHub 托管安装。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param options - 可选根目录覆盖项
 * @returns 任一已初始化账号存在 PromptHub 托管标记时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function isClaudeDesktopSkillManaged(
  platform: SkillPlatform,
  skillName: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<boolean> {
  try {
    validateSkillName(skillName);
  } catch {
    return false;
  }
  const rootDir = resolveDesktopRootDir(platform, options);
  const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
  for (const accountRoot of accountRoots) {
    const realAccount = await fs.realpath(accountRoot).catch(() => null);
    if (!realAccount) {
      continue;
    }
    const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
    if (!(await isSafeRegularDirectory(skillsDir, realAccount))) {
      continue;
    }
    const realSkillsDir = await fs.realpath(skillsDir).catch(() => null);
    if (!realSkillsDir) {
      continue;
    }
    const targetSkillDir = path.join(skillsDir, skillName);
    if (!(await isSafeRegularDirectory(targetSkillDir, realSkillsDir))) {
      continue;
    }
    if (await isPromptHubManagedSkillCopy(targetSkillDir, skillName)) {
      return true;
    }
  }
  return false;
}
