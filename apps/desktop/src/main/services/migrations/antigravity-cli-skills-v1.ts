import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { assertStoragePathComponentsSafe } from "@prompthub/core/runtime-storage-context";
import type { Skill } from "@prompthub/shared/types";

import {
  PLATFORM_ACTIVATION_STATE_FILE,
  type PlatformActivationMap,
  type PlatformActivationRecord,
} from "../skill-installer-platform";

/** Antigravity CLI 历史 Skills 目录迁移至共享 `~/.gemini/config/skills` 的版本标记。 */
export const ANTIGRAVITY_CLI_SKILLS_MIGRATION = "antigravity-cli-skills-v1";

const SKILL_ENTRY_FILE_NAME = "SKILL.md";
const PRIVATE_FILE_MODE = 0o600;
const UNSAFE_NAME_PATTERN = /[/\\\0:]/u;
const LEGACY_REPO_DIR_NAME = "repo";
const RECOVERY_DIR_NAME = "recovery";

type SkillIdentity = Pick<Skill, "id" | "name" | "local_repo_path">;

/** Antigravity CLI 历史受管 Skill 迁移参数。 */
export interface AntigravityCliSkillsMigrationOptions {
  profile: string;
  oldRoot: string;
  newRoot: string;
  managedSkillsRoot: string;
  workspaceRoot: string;
  skills: readonly SkillIdentity[];
}

interface PlannedMigrationItem {
  skillId: string;
  skillName: string;
  kind: "symlink" | "copy";
  source: string;
  target: string;
  activation: PlatformActivationRecord;
  workspace: string | null;
  storedLinkTarget: string | null;
  targetAlreadyOwnedBySameSkill: boolean;
}

/**
 * 判断路径节点是否存在（不跟随符号链接）。
 *
 * @param targetPath - 待检测路径
 * @returns 节点是否存在
 * @throws {Error} 本函数不主动抛出异常
 */
function pathNodeExists(targetPath: string): boolean {
  return fs.lstatSync(targetPath, { throwIfNoEntry: false }) !== undefined;
}

/**
 * 校验 Skill 名称或 ID 不含路径穿越与非法分隔符。
 *
 * @param value - 待校验名称或 ID
 * @throws {Error} 含非法字符或路径穿越段时抛出异常
 */
function assertSafeMigrationName(value: string): void {
  if (!value || value === "." || value === ".." || UNSAFE_NAME_PATTERN.test(value)) {
    throw new Error("Antigravity CLI skill migration name is unsafe");
  }
}

/**
 * 安全读取指定 Skills 目录下的 `.prompthub-platform-activations.json` 激活映射。
 *
 * @param directory - Skills 目录绝对路径
 * @returns 解析并校验后的激活记录映射
 * @throws {Error} 当激活文件为非常规文件或结构非法时抛出异常
 */
function readActivationMap(directory: string): PlatformActivationMap {
  const filePath = path.join(directory, PLATFORM_ACTIVATION_STATE_FILE);
  if (!pathNodeExists(filePath)) {
    return {};
  }
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) {
    throw new Error("Antigravity CLI migration activation path is unsafe");
  }

  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Antigravity CLI migration activation data is invalid");
  }

  const state: PlatformActivationMap = {};
  for (const [name, rawRecord] of Object.entries(parsed)) {
    assertSafeMigrationName(name);
    if (
      !rawRecord ||
      typeof rawRecord !== "object" ||
      !("skillId" in rawRecord) ||
      typeof rawRecord.skillId !== "string" ||
      !("skillName" in rawRecord) ||
      rawRecord.skillName !== name
    ) {
      throw new Error("Antigravity CLI migration activation identity is invalid");
    }
    assertSafeMigrationName(rawRecord.skillId);
    const normalized: PlatformActivationRecord = {
      skillId: rawRecord.skillId,
      skillName: name,
    };
    if (
      "installedFingerprint" in rawRecord &&
      typeof rawRecord.installedFingerprint === "string"
    ) {
      normalized.installedFingerprint = rawRecord.installedFingerprint;
    }
    if (
      "sourcePath" in rawRecord &&
      typeof rawRecord.sourcePath === "string"
    ) {
      normalized.sourcePath = rawRecord.sourcePath;
    }
    Object.defineProperty(state, name, {
      value: normalized,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return state;
}

/**
 * 原子写入 JSON 文件（先写唯一临时文件再 rename 替换）。
 *
 * @param filePath - 目标文件路径
 * @param payload - 可序列化对象
 * @throws {Error} 写入或重命名失败时抛出异常
 */
function writeJsonAtomic(filePath: string, payload: unknown): void {
  const stagePath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stagePath, `${JSON.stringify(payload, null, 2)}\n`, {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
      flush: true,
    });
    fs.renameSync(stagePath, filePath);
  } finally {
    fs.rmSync(stagePath, { force: true });
  }
}

/**
 * 沿最长存在祖先解析物理路径，确保目标目录路径可比较。
 *
 * @param directory - 目录路径
 * @returns 规范化后的物理路径
 * @throws {Error} 文件系统不可访问时抛出异常
 */
function resolveDirectoryPath(directory: string): string {
  if (pathNodeExists(directory)) {
    return fs.realpathSync(directory);
  }
  const parent = path.dirname(directory);
  if (parent === directory) {
    return directory;
  }
  return path.join(resolveDirectoryPath(parent), path.basename(directory));
}

/**
 * 在节点存在时尝试解析真实物理路径以消除 macOS `/var` 与 `/private/var` 差异，不存在时回退词法绝对路径。
 *
 * @param candidatePath - 待规范化路径
 * @returns 规范化绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeComparablePath(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 判断软链目标是否指向 PromptHub 托管的 Skill 仓库或规范工作区，避免误迁用户外部软链。
 *
 * @param options - 迁移上下文
 * @param sourcePath - 软链路径
 * @param rawLinkTarget - `readlink` 读取出的原始指向
 * @param legacyWorkspacePath - 历史工作区目录路径
 * @param skillLocalRepoPath - 当前 Skill 记录的受管本地包路径
 * @returns 是否归属 PromptHub 托管目标
 * @throws {Error} 本函数不主动抛出异常
 */
function isManagedSkillLinkTarget(
  options: AntigravityCliSkillsMigrationOptions,
  sourcePath: string,
  rawLinkTarget: string,
  legacyWorkspacePath: string,
  skillLocalRepoPath: string | null | undefined,
): boolean {
  const resolved = path.resolve(path.dirname(sourcePath), rawLinkTarget);
  const comparableResolved = normalizeComparablePath(resolved);
  if (
    resolved === path.resolve(legacyWorkspacePath) ||
    comparableResolved === normalizeComparablePath(legacyWorkspacePath)
  ) {
    return true;
  }
  if (
    skillLocalRepoPath &&
    (resolved === path.resolve(skillLocalRepoPath) ||
      comparableResolved === normalizeComparablePath(skillLocalRepoPath))
  ) {
    return true;
  }
  if (path.basename(resolved) !== LEGACY_REPO_DIR_NAME) {
    return false;
  }
  const parentRoot = path.dirname(path.dirname(resolved));
  if (!fs.existsSync(parentRoot) || !fs.existsSync(options.managedSkillsRoot)) {
    return false;
  }
  return fs.realpathSync(parentRoot) === fs.realpathSync(options.managedSkillsRoot);
}

/**
 * 校验目标目录安全（若目标尚未存在则放行；若已存在则检查是否为同 `skillId` 既有受管安装，否则 fail-closed 报错）。
 *
 * @param targetPath - 新目录中的目标 Skill 路径
 * @param targetState - 新目录激活映射
 * @param skill - 当前待迁 Skill 元数据
 * @returns 目标是否已由同一 Skill 合法占用
 * @throws {Error} 当目标被不同 Skill 或用户自建目录占用时抛出冲突异常
 */
function inspectTargetOwnership(
  targetPath: string,
  targetState: PlatformActivationMap,
  skill: SkillIdentity,
): boolean {
  let existingActivation: PlatformActivationRecord | undefined;
  if (Object.hasOwn(targetState, skill.name)) {
    existingActivation = targetState[skill.name];
  }
  if (existingActivation && existingActivation.skillId !== skill.id) {
    throw new Error("Antigravity CLI migration activation conflict");
  }

  if (!pathNodeExists(targetPath)) {
    return false;
  }

  if (existingActivation && existingActivation.skillId === skill.id) {
    return true;
  }

  throw new Error("Antigravity CLI migration destination conflict");
}

/**
 * 为单条受管 Skill 生成迁移计划项；非受管或已失联条目返回 `null` 以保持原样。
 *
 * @param options - 迁移上下文
 * @param skill - Skill 元数据
 * @param activation - 旧目录激活记录
 * @param targetState - 目标目录激活记录
 * @returns 迁移计划项或 `null`
 * @throws {Error} 遇到目标冲突、非法路径或源包损坏时抛出异常
 */
function planManagedSkillMigration(
  options: AntigravityCliSkillsMigrationOptions,
  skill: SkillIdentity,
  activation: PlatformActivationRecord,
  targetState: PlatformActivationMap,
): PlannedMigrationItem | null {
  assertSafeMigrationName(skill.id);
  const source = path.join(options.oldRoot, skill.name);
  const target = path.join(options.newRoot, skill.name);
  const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat) {
    return null;
  }

  const targetAlreadyOwnedBySameSkill = inspectTargetOwnership(
    target,
    targetState,
    skill,
  );

  if (sourceStat.isSymbolicLink()) {
    const storedLinkTarget = fs.readlinkSync(source);
    const legacyWorkspace = path.join(options.workspaceRoot, skill.id);
    if (
      !isManagedSkillLinkTarget(
        options,
        source,
        storedLinkTarget,
        legacyWorkspace,
        skill.local_repo_path,
      )
    ) {
      return null;
    }
    const workspace = skill.local_repo_path;
    if (!workspace) {
      throw new Error("Antigravity CLI migration source package is missing");
    }
    assertStoragePathComponentsSafe(
      options.profile,
      path.join(workspace, SKILL_ENTRY_FILE_NAME),
    );
    if (!fs.statSync(path.join(workspace, SKILL_ENTRY_FILE_NAME)).isFile()) {
      throw new Error("Antigravity CLI migration source package is missing");
    }
    return {
      skillId: skill.id,
      skillName: skill.name,
      kind: "symlink",
      source,
      target,
      activation,
      workspace,
      storedLinkTarget,
      targetAlreadyOwnedBySameSkill,
    };
  }

  if (!sourceStat.isDirectory()) {
    return null;
  }
  const sourceEntryStat = fs.lstatSync(
    path.join(source, SKILL_ENTRY_FILE_NAME),
    { throwIfNoEntry: false },
  );
  if (!sourceEntryStat || !sourceEntryStat.isFile()) {
    return null;
  }
  return {
    skillId: skill.id,
    skillName: skill.name,
    kind: "copy",
    source,
    target,
    activation,
    workspace: skill.local_repo_path ?? null,
    storedLinkTarget: null,
    targetAlreadyOwnedBySameSkill,
  };
}

/**
 * 将单条受管 Skill 发布到共享目标目录 `~/.gemini/config/skills`；若目标已由同 `skillId` 占用则保留不动。
 *
 * @param options - 迁移上下文
 * @param item - 迁移计划项
 * @throws {Error} 写入恢复记录或复制/建链失败时抛出异常
 */
function publishMigratedSkillItem(
  options: AntigravityCliSkillsMigrationOptions,
  item: PlannedMigrationItem,
): void {
  if (item.targetAlreadyOwnedBySameSkill) {
    return;
  }

  const recoveryPath = path.join(
    options.profile,
    RECOVERY_DIR_NAME,
    ANTIGRAVITY_CLI_SKILLS_MIGRATION,
    `${item.skillId}.json`,
  );
  assertStoragePathComponentsSafe(options.profile, recoveryPath);
  if (!pathNodeExists(recoveryPath)) {
    fs.mkdirSync(path.dirname(recoveryPath), { recursive: true });
    writeJsonAtomic(recoveryPath, {
      skillId: item.skillId,
      skillName: item.skillName,
      kind: item.kind,
      source: item.source,
      target: item.target,
    });
  }

  fs.mkdirSync(options.newRoot, { recursive: true });

  if (item.kind === "symlink") {
    if (!item.workspace) {
      throw new Error("Antigravity CLI migration symlink target is missing");
    }
    fs.symlinkSync(item.workspace, item.target, "dir");
    if (fs.realpathSync(item.target) !== fs.realpathSync(item.workspace)) {
      throw new Error("Antigravity CLI migration symlink verification failed");
    }
    return;
  }

  const stageDir = `${item.target}.${randomUUID()}.stage`;
  try {
    fs.cpSync(item.source, stageDir, {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
    });
    fs.renameSync(stageDir, item.target);
  } catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 安全退役旧目录中已完成共享发布的受管 Skill 条目（二次校验防止并发篡改）。
 *
 * @param item - 已发布迁移项
 * @throws {Error} 当旧软链在迁移途中被并发改写时抛出异常
 */
function retireMigratedSourceItem(item: PlannedMigrationItem): void {
  if (!pathNodeExists(item.source)) {
    return;
  }
  const currentStat = fs.lstatSync(item.source);
  if (item.kind === "symlink") {
    if (
      !currentStat.isSymbolicLink() ||
      fs.readlinkSync(item.source) !== item.storedLinkTarget
    ) {
      throw new Error("Antigravity CLI migration source changed during run");
    }
    fs.unlinkSync(item.source);
    return;
  }
  if (!currentStat.isDirectory() || currentStat.isSymbolicLink()) {
    throw new Error("Antigravity CLI migration source changed during run");
  }
  fs.rmSync(item.source, { recursive: true, force: true });
}

/**
 * 将历史 `~/.gemini/antigravity-cli/skills` 下 PromptHub 受管 Skill（含软链与复制目录）
 * 安全平滑迁移到共享 `~/.gemini/config/skills`，同时保留非托管用户 Skill 与冲突现场。
 *
 * @param options - 迁移上下文参数
 * @returns 实际迁移或去重收敛的受管 Skill 数量
 * @throws {Error} 遇到旧目录软链越界、目标冲突或损坏激活数据时抛出 fail-closed 异常
 */
export function migrateAntigravityCliSkillsV1(
  options: AntigravityCliSkillsMigrationOptions,
): number {
  if (!pathNodeExists(options.oldRoot)) {
    return 0;
  }
  const oldRootStat = fs.lstatSync(options.oldRoot);
  if (oldRootStat.isSymbolicLink()) {
    const resolvedLink = fs.realpathSync(options.oldRoot);
    const resolvedTarget = resolveDirectoryPath(options.newRoot);
    if (resolvedLink === resolvedTarget) {
      return 0;
    }
    throw new Error(
      "Refusing to migrate Antigravity CLI skills through a symbolic link",
    );
  }
  if (!oldRootStat.isDirectory()) {
    return 0;
  }

  const oldRoot = fs.realpathSync(options.oldRoot);
  const newRoot = resolveDirectoryPath(options.newRoot);
  if (oldRoot === newRoot) {
    return 0;
  }

  const resolvedOptions: AntigravityCliSkillsMigrationOptions = {
    ...options,
    oldRoot,
    newRoot,
  };
  const sourceState = readActivationMap(oldRoot);
  const targetState = readActivationMap(newRoot);
  const skillsById = new Map(
    options.skills.map((skill) => [skill.id, skill]),
  );

  const planned: PlannedMigrationItem[] = [];
  for (const [name, activation] of Object.entries(sourceState)) {
    const skill = skillsById.get(activation.skillId);
    if (!skill || skill.name !== name) {
      continue;
    }
    const item = planManagedSkillMigration(
      resolvedOptions,
      skill,
      activation,
      targetState,
    );
    if (item) {
      planned.push(item);
    }
  }

  if (planned.length === 0) {
    return 0;
  }

  for (const item of planned) {
    publishMigratedSkillItem(resolvedOptions, item);
    if (!item.targetAlreadyOwnedBySameSkill) {
      Object.defineProperty(targetState, item.skillName, {
        value: item.activation,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  writeJsonAtomic(
    path.join(newRoot, PLATFORM_ACTIVATION_STATE_FILE),
    targetState,
  );

  for (const item of planned) {
    retireMigratedSourceItem(item);
    delete sourceState[item.skillName];
  }

  writeJsonAtomic(
    path.join(oldRoot, PLATFORM_ACTIVATION_STATE_FILE),
    sourceState,
  );

  return planned.length;
}
