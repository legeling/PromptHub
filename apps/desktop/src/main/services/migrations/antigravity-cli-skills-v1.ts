import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { assertStoragePathComponentsSafe } from "@prompthub/core/runtime-storage-context";
import type { Skill } from "@prompthub/shared/types";
import {
  computeSkillPackageFingerprintV1Sync,
  type SkillPackageFingerprintEntry,
} from "@prompthub/shared/utils/skill-source-update";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";

import {
  PLATFORM_ACTIVATION_STATE_FILE,
  type PlatformActivationMap,
  type PlatformActivationRecord,
} from "../skill-installer-platform";

/** Antigravity CLI 历史 Skills 目录迁移至共享 `~/.gemini/config/skills` 的版本标记。 */
export const ANTIGRAVITY_CLI_SKILLS_MIGRATION = "antigravity-cli-skills-v1";

/** Antigravity CLI 迁移阶段检查点，用于中断恢复与故障注入验证。 */
export type AntigravityCliMigrationCheckpoint =
  | "items-published"
  | "target-activations-written"
  | "sources-retired";

const SKILL_ENTRY_FILE_NAME = "SKILL.md";
const PRIVATE_FILE_MODE = 0o600;
const UNSAFE_NAME_PATTERN = /[/\\\0:]/u;
const LEGACY_REPO_DIR_NAME = "repo";
const RECOVERY_DIR_NAME = "recovery";
const MAX_FINGERPRINT_WALK_DEPTH = 32;
const MAX_FINGERPRINT_ENTRIES = 50_000;

type SkillIdentity = Pick<Skill, "id" | "name" | "local_repo_path">;

/** Antigravity CLI 历史受管 Skill 迁移参数。 */
export interface AntigravityCliSkillsMigrationOptions {
  profile: string;
  oldRoot: string;
  newRoot: string;
  managedSkillsRoot: string;
  workspaceRoot: string;
  skills: readonly SkillIdentity[];
  checkpoint?: (phase: AntigravityCliMigrationCheckpoint) => void;
}

interface SkillDirectorySnapshot {
  fingerprint: string;
  strictHash: string;
  rawFileHashes: ReadonlyMap<string, string>;
}

interface AntigravityCliRecoveryRecord {
  skillId: string;
  skillName: string;
  kind: "symlink" | "copy";
  source: string;
  target: string;
  sourceFingerprint: string | null;
  sourceStrictHash: string | null;
  workspace: string | null;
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
  sourceFingerprint: string | null;
  sourceStrictHash: string | null;
  targetAlreadyPublished: boolean;
  targetActivationPresent: boolean;
  sourceAlreadyRetired: boolean;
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
 * 计算字节数组的 SHA-256 十六进制摘要。
 *
 * @param content - 原始字节或 UTF-8 字符串
 * @returns 小写十六进制 SHA-256 摘要
 * @throws {Error} 本函数不主动抛出异常
 */
function sha256Hex(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * 同步采集 Skill 目录快照，同时生成与平台激活记录同源的包指纹（`computeSkillPackageFingerprintV1Sync`）
 * 以及覆盖全部常规文件与子目录的严格清单哈希；遇到符号链接、非常规文件或超限目录时返回 `null`（fail-closed）。
 *
 * @param directory - 待检查目录绝对路径
 * @returns 目录快照，或在目录不可信/含符号链接/无常规文件时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectSkillDirectorySnapshot(
  directory: string,
): SkillDirectorySnapshot | null {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(directory);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }

  const fingerprintEntries: SkillPackageFingerprintEntry[] = [];
  const strictManifestLines: string[] = [];
  const rawFileHashes = new Map<string, string>();
  let visitedEntries = 0;

  const walk = (currentDir: string, depth: number): boolean => {
    if (depth > MAX_FINGERPRINT_WALK_DEPTH) {
      return false;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const dirent of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_FINGERPRINT_ENTRIES) {
        return false;
      }
      if (dirent.isSymbolicLink()) {
        return false;
      }
      const fullPath = path.join(currentDir, dirent.name);
      const relativePath = path
        .relative(directory, fullPath)
        .split(path.sep)
        .join("/");
      if (dirent.isDirectory()) {
        strictManifestLines.push(`dir:${relativePath}`);
        if (!walk(fullPath, depth + 1)) {
          return false;
        }
        continue;
      }
      if (!dirent.isFile()) {
        return false;
      }
      let data: Buffer;
      try {
        data = fs.readFileSync(fullPath);
      } catch {
        return false;
      }
      const fileHash = sha256Hex(data);
      fingerprintEntries.push({
        path: relativePath,
        data,
      });
      rawFileHashes.set(relativePath, fileHash);
      strictManifestLines.push(`file:${relativePath}:${fileHash}`);
    }
    return true;
  };

  if (!walk(directory, 0) || rawFileHashes.size === 0) {
    return null;
  }

  strictManifestLines.sort((left, right) => left.localeCompare(right));
  return {
    fingerprint: computeSkillPackageFingerprintV1Sync(fingerprintEntries).fingerprint,
    strictHash: sha256Hex(strictManifestLines.join("\n")),
    rawFileHashes,
  };
}

/**
 * 同步计算 Skill 目录内容指纹（与 `skill_platform_activations` 中 `installedFingerprint` 同源）；
 * 若目录不存在、包含符号链接或非常规文件则返回 `null`。
 *
 * @param directory - 待计算指纹的目录路径
 * @returns SHA-256 目录指纹或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function computeSkillDirectoryFingerprint(
  directory: string,
): string | null {
  const snapshot = inspectSkillDirectorySnapshot(directory);
  if (!snapshot) {
    return null;
  }
  return snapshot.fingerprint;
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
 * 读取历史中断迁移遗留的恢复记录，供重试时幂等续跑校验。
 *
 * @param recoveryPath - 恢复记录文件绝对路径
 * @returns 已解析的恢复记录或 `null`
 * @throws {Error} 当恢复记录为非常规文件或字段格式非法时抛出异常
 */
function readRecoveryRecord(
  recoveryPath: string,
): AntigravityCliRecoveryRecord | null {
  if (!pathNodeExists(recoveryPath)) {
    return null;
  }
  if (!fs.lstatSync(recoveryPath).isFile()) {
    throw new Error("Antigravity CLI migration recovery path is unsafe");
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(recoveryPath, "utf8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("skillId" in parsed) ||
    typeof parsed.skillId !== "string" ||
    !("skillName" in parsed) ||
    typeof parsed.skillName !== "string" ||
    !("kind" in parsed) ||
    (parsed.kind !== "symlink" && parsed.kind !== "copy") ||
    !("source" in parsed) ||
    typeof parsed.source !== "string" ||
    !("target" in parsed) ||
    typeof parsed.target !== "string"
  ) {
    throw new Error("Antigravity CLI migration recovery record is invalid");
  }
  let sourceFingerprint: string | null = null;
  if (
    "sourceFingerprint" in parsed &&
    typeof parsed.sourceFingerprint === "string"
  ) {
    sourceFingerprint = parsed.sourceFingerprint;
  }
  let sourceStrictHash: string | null = null;
  if (
    "sourceStrictHash" in parsed &&
    typeof parsed.sourceStrictHash === "string"
  ) {
    sourceStrictHash = parsed.sourceStrictHash;
  }
  let workspace: string | null = null;
  if ("workspace" in parsed && typeof parsed.workspace === "string") {
    workspace = parsed.workspace;
  }
  return {
    skillId: parsed.skillId,
    skillName: parsed.skillName,
    kind: parsed.kind,
    source: parsed.source,
    target: parsed.target,
    sourceFingerprint,
    sourceStrictHash,
    workspace,
  };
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
 * 读取目标路径对应的实际目录快照（支持普通目录与指向受管仓库的软链）。
 *
 * @param targetPath - 新目录中的目标 Skill 路径
 * @returns 目录快照或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectTargetDirectorySnapshot(
  targetPath: string,
): SkillDirectorySnapshot | null {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!stat) {
    return null;
  }
  if (stat.isSymbolicLink()) {
    try {
      return inspectSkillDirectorySnapshot(fs.realpathSync(targetPath));
    } catch {
      return null;
    }
  }
  if (!stat.isDirectory()) {
    return null;
  }
  return inspectSkillDirectorySnapshot(targetPath);
}

/**
 * 逐真实文件条目（不做任何 ignore 过滤）校验源目录中的每一个文件在目标目录中均存在同路径且逐字节一致的副本；
 * 只要源目录存在任何多出文件（如 `~` 编辑器备份文件、隐藏文件等）或字节不同，立刻返回 `false`（fail-closed）。
 *
 * @param sourceSnapshot - 旧副本目录完整快照
 * @param targetPath - 共享目标目录或指向受管包的软链路径
 * @returns 源目录全部真实文件是否均在目标目录逐字节存在
 * @throws {Error} 本函数不主动抛出异常
 */
function everySourceFileMatchesTargetByteForByte(
  sourceSnapshot: SkillDirectorySnapshot,
  targetPath: string,
): boolean {
  const targetSnapshot = inspectTargetDirectorySnapshot(targetPath);
  if (!targetSnapshot) {
    return false;
  }
  for (const [relativePath, sourceHash] of sourceSnapshot.rawFileHashes) {
    if (targetSnapshot.rawFileHashes.get(relativePath) !== sourceHash) {
      return false;
    }
  }
  return true;
}

/**
 * 判断源目录中是否包含被包指纹过滤规则忽略、且受管本地仓库中并不存在的额外真实文件（如 `personal-notes.md~`）。
 *
 * @param sourceSnapshot - 旧副本目录快照
 * @param repoSnapshot - 受管本地仓库快照（可为 `null`）
 * @returns 是否存在仓库外的被忽略额外文件
 * @throws {Error} 本函数不主动抛出异常
 */
function hasUnmanagedIgnoredSourceFiles(
  sourceSnapshot: SkillDirectorySnapshot,
  repoSnapshot: SkillDirectorySnapshot | null,
): boolean {
  for (const [relativePath, sourceHash] of sourceSnapshot.rawFileHashes) {
    if (!shouldIgnoreSkillDirectoryEntry(relativePath)) {
      continue;
    }
    if (repoSnapshot && repoSnapshot.rawFileHashes.get(relativePath) === sourceHash) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * 校验旧副本目录是否与受管安装指纹、受管本地仓库或同 `skillId` 目标副本一致；
 * 若目录中含用户手加文件（含 `~` 备份文件等全部真实条目）、或已被手工 Skill 替换，严格返回 `false`（fail-closed 跳过保留原目录）。
 *
 * @param sourceSnapshot - 旧副本目录快照
 * @param activation - 旧目录激活记录
 * @param skill - Skill 元数据
 * @param targetPath - 共享目标目录中的对应路径
 * @param targetOwnedBySameSkill - 目标目录是否已由同一 `skillId` 登记占有
 * @returns 是否证实为纯净受管副本
 * @throws {Error} 本函数不主动抛出异常
 */
function isVerifiedManagedCopySource(
  sourceSnapshot: SkillDirectorySnapshot,
  activation: PlatformActivationRecord,
  skill: SkillIdentity,
  targetPath: string,
  targetOwnedBySameSkill: boolean,
): boolean {
  if (
    targetOwnedBySameSkill &&
    !everySourceFileMatchesTargetByteForByte(sourceSnapshot, targetPath)
  ) {
    return false;
  }

  let repoSnapshot: SkillDirectorySnapshot | null = null;
  if (skill.local_repo_path) {
    repoSnapshot = inspectSkillDirectorySnapshot(skill.local_repo_path);
  }
  if (hasUnmanagedIgnoredSourceFiles(sourceSnapshot, repoSnapshot)) {
    return false;
  }
  if (activation.installedFingerprint) {
    if (sourceSnapshot.fingerprint !== activation.installedFingerprint) {
      return false;
    }
    if (
      repoSnapshot &&
      repoSnapshot.fingerprint === activation.installedFingerprint &&
      sourceSnapshot.strictHash !== repoSnapshot.strictHash
    ) {
      return false;
    }
    return true;
  }
  if (
    repoSnapshot &&
    sourceSnapshot.fingerprint === repoSnapshot.fingerprint &&
    sourceSnapshot.strictHash === repoSnapshot.strictHash
  ) {
    return true;
  }
  if (targetOwnedBySameSkill) {
    const targetSnapshot = inspectTargetDirectorySnapshot(targetPath);
    if (
      targetSnapshot &&
      sourceSnapshot.fingerprint === targetSnapshot.fingerprint &&
      sourceSnapshot.strictHash === targetSnapshot.strictHash
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 校验磁盘上的迁移恢复记录是否精确匹配当前待迁 Skill、规范化目标路径与内容清单哈希，
 * 确保仅对真实发生过中断的同源迁移执行续跑，绝不吞并用户首次启动前手工放入的同名同内容目录。
 *
 * @param priorRecovery - 读取到的迁移恢复记录
 * @param skill - 当前 Skill 元数据
 * @param kind - 迁移类型（`"symlink"` 或 `"copy"`）
 * @param targetPath - 共享目标路径
 * @param workspace - 受管本地仓库路径
 * @param sourceSnapshot - 源副本目录快照（`copy` 且源仍存在时提供）
 * @returns 是否构成合法的中断恢复记录匹配
 * @throws {Error} 本函数不主动抛出异常
 */
function matchesPriorRecoveryRecord(
  priorRecovery: AntigravityCliRecoveryRecord | null,
  skill: SkillIdentity,
  kind: "symlink" | "copy",
  targetPath: string,
  workspace: string | null,
  sourceSnapshot: SkillDirectorySnapshot | null,
): boolean {
  if (!priorRecovery) {
    return false;
  }
  if (
    priorRecovery.skillId !== skill.id ||
    priorRecovery.skillName !== skill.name ||
    priorRecovery.kind !== kind
  ) {
    return false;
  }
  if (
    resolveDirectoryPath(priorRecovery.target) !==
    resolveDirectoryPath(targetPath)
  ) {
    return false;
  }
  if (kind === "symlink") {
    if (!priorRecovery.workspace || !workspace) {
      return false;
    }
    return (
      normalizeComparablePath(priorRecovery.workspace) ===
      normalizeComparablePath(workspace)
    );
  }
  if (!priorRecovery.sourceStrictHash) {
    return false;
  }
  if (
    sourceSnapshot &&
    priorRecovery.sourceStrictHash !== sourceSnapshot.strictHash
  ) {
    return false;
  }
  const targetSnapshot = inspectSkillDirectorySnapshot(targetPath);
  if (!targetSnapshot) {
    return false;
  }
  return targetSnapshot.strictHash === priorRecovery.sourceStrictHash;
}

/**
 * 判断目标路径是否已在上一轮中断迁移中完成落盘（内容或软链与当前待迁项完全一致），
 * 用于重试时幂等续跑补写激活映射与清理旧源，而非误报目标冲突。
 *
 * @param targetPath - 共享目标路径
 * @param kind - 迁移类型（`"symlink"` 或 `"copy"`）
 * @param workspace - Skill 受管本地包路径
 * @param sourceSnapshot - 源副本目录快照（`copy` 类型）
 * @param expectedFingerprint - 期望的受管指纹
 * @returns 目标是否已与当前待迁项一致落盘
 * @throws {Error} 本函数不主动抛出异常
 */
function isTargetAlreadyPublishedIdempotently(
  targetPath: string,
  kind: "symlink" | "copy",
  workspace: string | null,
  sourceSnapshot: SkillDirectorySnapshot | null,
  expectedFingerprint: string | null,
): boolean {
  const targetStat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!targetStat) {
    return false;
  }
  if (kind === "symlink") {
    if (!targetStat.isSymbolicLink() || !workspace) {
      return false;
    }
    const rawLink = fs.readlinkSync(targetPath);
    const resolvedLink = path.resolve(path.dirname(targetPath), rawLink);
    return (
      normalizeComparablePath(resolvedLink) ===
      normalizeComparablePath(workspace)
    );
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return false;
  }
  const targetSnapshot = inspectSkillDirectorySnapshot(targetPath);
  if (!targetSnapshot) {
    return false;
  }
  if (sourceSnapshot) {
    return (
      targetSnapshot.fingerprint === sourceSnapshot.fingerprint &&
      targetSnapshot.strictHash === sourceSnapshot.strictHash
    );
  }
  if (expectedFingerprint) {
    return targetSnapshot.fingerprint === expectedFingerprint;
  }
  return false;
}

/**
 * 校验目标激活映射冲突，并返回目标是否已存在激活记录及是否已落盘；
 * 若共享目标已存在且无激活记录，仅当存在匹配的迁移恢复记录时才允许同内容幂等续跑，否则按用户手工目录 fail-closed 拒接管。
 *
 * @param targetPath - 共享目标路径
 * @param targetState - 共享目录激活映射
 * @param skill - Skill 元数据
 * @param kind - 迁移类型
 * @param workspace - Skill 本地仓库路径
 * @param sourceSnapshot - 源副本目录快照（`copy` 时提供）
 * @param expectedFingerprint - 期望的受管指纹
 * @param priorRecovery - 上次中断留下的恢复记录（如有）
 * @returns 目标落盘与激活记录状态
 * @throws {Error} 目标被不同 Skill 或用户手工目录占用时抛出冲突异常
 */
function inspectTargetState(
  targetPath: string,
  targetState: PlatformActivationMap,
  skill: SkillIdentity,
  kind: "symlink" | "copy",
  workspace: string | null,
  sourceSnapshot: SkillDirectorySnapshot | null,
  expectedFingerprint: string | null,
  priorRecovery: AntigravityCliRecoveryRecord | null,
): { targetAlreadyPublished: boolean; targetActivationPresent: boolean } {
  let existingActivation: PlatformActivationRecord | undefined;
  if (Object.hasOwn(targetState, skill.name)) {
    existingActivation = targetState[skill.name];
  }
  if (existingActivation && existingActivation.skillId !== skill.id) {
    throw new Error("Antigravity CLI migration activation conflict");
  }

  const targetActivationPresent = Boolean(
    existingActivation && existingActivation.skillId === skill.id,
  );
  if (!pathNodeExists(targetPath)) {
    return {
      targetAlreadyPublished: false,
      targetActivationPresent,
    };
  }
  if (targetActivationPresent) {
    return {
      targetAlreadyPublished: true,
      targetActivationPresent: true,
    };
  }
  const hasMatchingRecovery = matchesPriorRecoveryRecord(
    priorRecovery,
    skill,
    kind,
    targetPath,
    workspace,
    sourceSnapshot,
  );
  if (
    hasMatchingRecovery &&
    isTargetAlreadyPublishedIdempotently(
      targetPath,
      kind,
      workspace,
      sourceSnapshot,
      expectedFingerprint,
    )
  ) {
    return {
      targetAlreadyPublished: true,
      targetActivationPresent: false,
    };
  }

  throw new Error("Antigravity CLI migration destination conflict");
}

/**
 * 构造单条 Skill 恢复记录文件路径并校验存储路径安全性。
 *
 * @param profile - 用户配置根目录
 * @param skillId - Skill 唯一标识
 * @returns 恢复记录绝对路径
 * @throws {Error} 路径越界或含非法组件时抛出异常
 */
function getRecoveryRecordPath(profile: string, skillId: string): string {
  const recoveryPath = path.join(
    profile,
    RECOVERY_DIR_NAME,
    ANTIGRAVITY_CLI_SKILLS_MIGRATION,
    `${skillId}.json`,
  );
  assertStoragePathComponentsSafe(profile, recoveryPath);
  return recoveryPath;
}

/**
 * 为单条受管 Skill 生成迁移计划项；非受管、用户手工改动或已失联条目返回 `null` 以保持原样。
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
  const recoveryPath = getRecoveryRecordPath(options.profile, skill.id);
  const priorRecovery = readRecoveryRecord(recoveryPath);
  const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });

  if (!sourceStat) {
    let existingTargetActivation: PlatformActivationRecord | undefined;
    if (Object.hasOwn(targetState, skill.name)) {
      existingTargetActivation = targetState[skill.name];
    }
    if (existingTargetActivation && existingTargetActivation.skillId !== skill.id) {
      throw new Error("Antigravity CLI migration activation conflict");
    }
    const targetActivationPresent = Boolean(
      existingTargetActivation && existingTargetActivation.skillId === skill.id,
    );
    const hasMatchingRecovery = Boolean(
      priorRecovery &&
        priorRecovery.skillId === skill.id &&
        priorRecovery.skillName === skill.name,
    );
    if (!targetActivationPresent && !hasMatchingRecovery) {
      return null;
    }
    let recoveryKind: "symlink" | "copy" = "copy";
    let recoveryFingerprint: string | null = null;
    let recoveryStrictHash: string | null = null;
    let recoveryWorkspace: string | null = null;
    if (priorRecovery) {
      recoveryKind = priorRecovery.kind;
      recoveryFingerprint = priorRecovery.sourceFingerprint;
      recoveryStrictHash = priorRecovery.sourceStrictHash;
      recoveryWorkspace = priorRecovery.workspace;
    }
    const expectedFingerprint =
      activation.installedFingerprint ?? recoveryFingerprint;
    const effectiveWorkspace = skill.local_repo_path ?? recoveryWorkspace;
    const targetReady =
      targetActivationPresent ||
      (matchesPriorRecoveryRecord(
        priorRecovery,
        skill,
        recoveryKind,
        target,
        effectiveWorkspace,
        null,
      ) &&
        isTargetAlreadyPublishedIdempotently(
          target,
          recoveryKind,
          effectiveWorkspace,
          null,
          expectedFingerprint,
        ));
    if (!targetReady || !pathNodeExists(target)) {
      return null;
    }
    const recoveredActivation: PlatformActivationRecord = {
      ...activation,
    };
    if (!recoveredActivation.installedFingerprint && expectedFingerprint) {
      recoveredActivation.installedFingerprint = expectedFingerprint;
    }
    return {
      skillId: skill.id,
      skillName: skill.name,
      kind: recoveryKind,
      source,
      target,
      activation: recoveredActivation,
      workspace: skill.local_repo_path ?? null,
      storedLinkTarget: null,
      sourceFingerprint: expectedFingerprint,
      sourceStrictHash: recoveryStrictHash,
      targetAlreadyPublished: true,
      targetActivationPresent,
      sourceAlreadyRetired: true,
    };
  }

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
    const targetInfo = inspectTargetState(
      target,
      targetState,
      skill,
      "symlink",
      workspace,
      null,
      activation.installedFingerprint ?? null,
      priorRecovery,
    );
    return {
      skillId: skill.id,
      skillName: skill.name,
      kind: "symlink",
      source,
      target,
      activation,
      workspace,
      storedLinkTarget,
      sourceFingerprint: null,
      sourceStrictHash: null,
      targetAlreadyPublished: targetInfo.targetAlreadyPublished,
      targetActivationPresent: targetInfo.targetActivationPresent,
      sourceAlreadyRetired: false,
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

  const sourceSnapshot = inspectSkillDirectorySnapshot(source);
  if (!sourceSnapshot) {
    return null;
  }

  let existingTargetActivation: PlatformActivationRecord | undefined;
  if (Object.hasOwn(targetState, skill.name)) {
    existingTargetActivation = targetState[skill.name];
  }
  const targetOwnedBySameSkill = Boolean(
    existingTargetActivation && existingTargetActivation.skillId === skill.id,
  );
  if (
    !isVerifiedManagedCopySource(
      sourceSnapshot,
      activation,
      skill,
      target,
      targetOwnedBySameSkill,
    )
  ) {
    return null;
  }

  const targetInfo = inspectTargetState(
    target,
    targetState,
    skill,
    "copy",
    skill.local_repo_path ?? null,
    sourceSnapshot,
    activation.installedFingerprint ?? sourceSnapshot.fingerprint,
    priorRecovery,
  );
  const verifiedActivation: PlatformActivationRecord = {
    ...activation,
    installedFingerprint:
      activation.installedFingerprint ?? sourceSnapshot.fingerprint,
  };
  return {
    skillId: skill.id,
    skillName: skill.name,
    kind: "copy",
    source,
    target,
    activation: verifiedActivation,
    workspace: skill.local_repo_path ?? null,
    storedLinkTarget: null,
    sourceFingerprint: sourceSnapshot.fingerprint,
    sourceStrictHash: sourceSnapshot.strictHash,
    targetAlreadyPublished: targetInfo.targetAlreadyPublished,
    targetActivationPresent: targetInfo.targetActivationPresent,
    sourceAlreadyRetired: false,
  };
}

/**
 * 将单条受管 Skill 发布到共享目标目录 `~/.gemini/config/skills`；若目标已落盘则保留不动。
 *
 * @param options - 迁移上下文
 * @param item - 迁移计划项
 * @throws {Error} 写入恢复记录或复制/建链失败时抛出异常
 */
function publishMigratedSkillItem(
  options: AntigravityCliSkillsMigrationOptions,
  item: PlannedMigrationItem,
): void {
  const recoveryPath = getRecoveryRecordPath(options.profile, item.skillId);
  if (!pathNodeExists(recoveryPath)) {
    fs.mkdirSync(path.dirname(recoveryPath), { recursive: true });
    writeJsonAtomic(recoveryPath, {
      skillId: item.skillId,
      skillName: item.skillName,
      kind: item.kind,
      source: item.source,
      target: resolveDirectoryPath(item.target),
      sourceFingerprint: item.sourceFingerprint,
      sourceStrictHash: item.sourceStrictHash,
      workspace: item.workspace,
    });
  }

  if (item.targetAlreadyPublished) {
    return;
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
 * 安全退役旧目录中已完成共享发布的受管 Skill 条目（二次校验软链指向与副本目录指纹防止并发篡改）。
 *
 * @param item - 已发布迁移项
 * @throws {Error} 当旧软链或旧副本在迁移途中被并发改写时抛出异常
 */
function retireMigratedSourceItem(item: PlannedMigrationItem): void {
  if (item.sourceAlreadyRetired || !pathNodeExists(item.source)) {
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
  const currentSnapshot = inspectSkillDirectorySnapshot(item.source);
  if (
    !currentSnapshot ||
    currentSnapshot.fingerprint !== item.sourceFingerprint ||
    currentSnapshot.strictHash !== item.sourceStrictHash ||
    !everySourceFileMatchesTargetByteForByte(currentSnapshot, item.target)
  ) {
    throw new Error("Antigravity CLI migration source changed during run");
  }
  fs.rmSync(item.source, { recursive: true, force: true });
}

/**
 * 将历史 `~/.gemini/antigravity-cli/skills` 下 PromptHub 受管 Skill（含软链与复制目录）
 * 安全平滑迁移到共享 `~/.gemini/config/skills`，同时严格校验副本内容指纹、保留用户手工改动与冲突现场，
 * 并在任一阶段写入失败时支持下次启动幂等续跑。
 *
 * @param options - 迁移上下文参数
 * @returns 实际迁移或去重收敛的受管 Skill 数量
 * @throws {Error} 遇到旧目录软链越界、目标冲突、激活写入失败或损坏激活数据时抛出 fail-closed 异常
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

  let shouldWriteTargetState = false;
  for (const item of planned) {
    publishMigratedSkillItem(resolvedOptions, item);
    if (!item.targetActivationPresent) {
      Object.defineProperty(targetState, item.skillName, {
        value: item.activation,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      shouldWriteTargetState = true;
    }
  }
  options.checkpoint?.("items-published");

  if (shouldWriteTargetState) {
    fs.mkdirSync(newRoot, { recursive: true });
    writeJsonAtomic(
      path.join(newRoot, PLATFORM_ACTIVATION_STATE_FILE),
      targetState,
    );
  }
  options.checkpoint?.("target-activations-written");

  for (const item of planned) {
    retireMigratedSourceItem(item);
    delete sourceState[item.skillName];
  }
  options.checkpoint?.("sources-retired");

  writeJsonAtomic(
    path.join(oldRoot, PLATFORM_ACTIVATION_STATE_FILE),
    sourceState,
  );

  for (const item of planned) {
    const recoveryPath = getRecoveryRecordPath(
      resolvedOptions.profile,
      item.skillId,
    );
    fs.rmSync(recoveryPath, { force: true });
  }

  return planned.length;
}
