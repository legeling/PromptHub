import { randomUUID } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import { SkillPlatformError } from "./platform-error";

export const CLAUDE_DESKTOP_PLATFORM_ID = "claude-desktop";
export const CLAUDE_DESKTOP_SESSIONS_DIR = "local-agent-mode-sessions";
export const CLAUDE_DESKTOP_SKILLS_PLUGIN_DIR = "skills-plugin";
export const CLAUDE_DESKTOP_MANIFEST_FILE = "manifest.json";
export const CLAUDE_DESKTOP_PLUGIN_META_DIR = ".claude-plugin";
export const CLAUDE_DESKTOP_PLUGIN_META_FILE = "plugin.json";
export const CLAUDE_DESKTOP_SKILLS_SUBDIR = "skills";
export const CLAUDE_DESKTOP_SKILL_ENTRY_FILE = "SKILL.md";
export const CLAUDE_DESKTOP_MANAGED_MARKER_FILE = ".prompthub-managed.json";
export const CLAUDE_DESKTOP_MANAGED_OWNER = "prompthub";
const CLAUDE_DESKTOP_CREATOR_TYPE_USER = "user";
export const CLAUDE_DESKTOP_MANIFEST_INDENT = 2;
const DEFAULT_MANIFEST_FILE_MODE = 0o600;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

export interface ManifestSnapshot {
  bytes: Buffer;
  mode: number;
}

export interface ManagedMarkerPayload {
  managedBy: string;
  skillName: string;
  updatedAt: string;
}

export interface VerifiedAccountSkillsDir {
  exists: boolean;
  realAccount: string;
  skillsDir: string;
  realSkillsDir: string | null;
}

/**
 * 判断错误对象是否为文件或目录不存在（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 错误码为 `ENOENT` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isEnoentError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 校验单个路径段是否安全（非空、不含路径分隔符、相对跳转或 NUL 字符）。
 *
 * @param segment - 目录或文件名
 * @returns 合法安全段返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isSafePathSegment(segment: string): boolean {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0")
  ) {
    return false;
  }
  return true;
}

/**
 * 判断真实路径是否严格位于基准真实目录之内（或与其完全相同）。
 *
 * @param realRoot - 基准目录真实路径
 * @param candidateReal - 待校验目标真实路径
 * @returns 在基准目录边界内返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isRealPathWithinRoot(
  realRoot: string,
  candidateReal: string,
): boolean {
  if (candidateReal === realRoot) {
    return true;
  }
  let prefix = `${realRoot}${path.sep}`;
  if (realRoot.endsWith(path.sep)) {
    prefix = realRoot;
  }
  return candidateReal.startsWith(prefix);
}

/**
 * 判断真实路径是否为基准真实目录的严格子路径（不包含基准目录本身）。
 *
 * @param realRoot - 基准目录真实路径
 * @param candidateReal - 待校验子路径真实路径
 * @returns 严格位于基准目录之下时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isStrictChildRealPath(
  realRoot: string,
  candidateReal: string,
): boolean {
  if (candidateReal === realRoot) {
    return false;
  }
  return isRealPathWithinRoot(realRoot, candidateReal);
}

/**
 * 检查目标路径是否为真实存在的非符号链接常规文件，且真实路径不逃逸基准根目录。
 *
 * @param filePath - 待校验文件路径
 * @param realRoot - 基准真实目录
 * @returns 为边界内非软链常规文件时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function isSafeRegularFileWithin(
  filePath: string,
  realRoot: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }
    const realFile = await fs.realpath(filePath);
    return isRealPathWithinRoot(realRoot, realFile);
  } catch {
    return false;
  }
}

/**
 * 检查目标路径是否为真实存在的非符号链接常规目录，且可选地校验真实路径不逃逸基准根目录。
 *
 * @param dirPath - 待校验目录路径
 * @param realRoot - 可选基准真实目录
 * @returns 为合法非软链目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function isSafeRegularDirectory(
  dirPath: string,
  realRoot?: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
    if (realRoot !== undefined) {
      const realDir = await fs.realpath(dirPath);
      return isRealPathWithinRoot(realRoot, realDir);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 以严格 UTF-8（fatal 模式）读取文件内容，拒绝包含非法 UTF-8 字节序列的文件。
 *
 * @param filePath - 待读取文件绝对路径
 * @returns 解码后的 UTF-8 文本
 * @throws {Error} I/O 失败或命中非法 UTF-8 字节时抛出异常
 */
async function readStrictUtf8File(filePath: string): Promise<string> {
  const rawBytes = await fs.readFile(filePath);
  return STRICT_UTF8_DECODER.decode(rawBytes);
}

/**
 * 校验目标文件为边界内非软链常规文件，且其内容可按严格 UTF-8 解码并解析为合法 JSON 对象。
 * 当 `requireValidManifestSkills` 为 `true` 时，额外要求若存在 `skills` 字段则必须为数组。
 *
 * @param filePath - 待校验 JSON 文件路径
 * @param realRoot - 基准真实目录
 * @param requireValidManifestSkills - 是否按 Cowork manifest 契约校验 `skills` 字段
 * @returns 通过全部安全、严格 UTF-8 与 JSON 对象校验时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isValidJsonObjectFileWithin(
  filePath: string,
  realRoot: string,
  requireValidManifestSkills = false,
): Promise<boolean> {
  if (!(await isSafeRegularFileWithin(filePath, realRoot))) {
    return false;
  }
  try {
    const raw = await readStrictUtf8File(filePath);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    if (requireValidManifestSkills) {
      const record = parsed as Record<string, unknown>;
      if (record.skills !== undefined && !Array.isArray(record.skills)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 发现指定 Claude Desktop 根目录下所有真实已初始化的 Cowork 账号目录
 *（`<rootDir>/local-agent-mode-sessions/skills-plugin/<org>/<account>/`）。
 * 全路径严格拒绝符号链接与目录穿越，且要求账号目录下至少存在合法非软链 JSON 对象
 * `manifest.json`（若存在但损坏/非对象/软链则直接拒认）或 `.claude-plugin/plugin.json` 之一，
 * 绝不把未初始化空目录、损坏凭证或软链误当有效账号。
 *
 * @param desktopRootDir - Claude Desktop 配置根目录绝对路径
 * @returns 按字典序排序的已初始化账号目录绝对路径列表
 * @throws {never} 本函数不主动抛出异常
 */
export async function discoverClaudeDesktopAccountRoots(
  desktopRootDir: string,
): Promise<string[]> {
  const resolvedRoot = path.resolve(desktopRootDir);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    return [];
  }
  if (!(await isSafeRegularDirectory(resolvedRoot))) {
    return [];
  }
  const realRoot = await fs.realpath(resolvedRoot).catch(() => null);
  if (!realRoot) {
    return [];
  }
  const sessionsDir = path.join(resolvedRoot, CLAUDE_DESKTOP_SESSIONS_DIR);
  if (!(await isSafeRegularDirectory(sessionsDir, realRoot))) {
    return [];
  }
  const pluginBase = path.join(sessionsDir, CLAUDE_DESKTOP_SKILLS_PLUGIN_DIR);
  if (!(await isSafeRegularDirectory(pluginBase, realRoot))) {
    return [];
  }
  const realPluginBase = await fs.realpath(pluginBase).catch(() => null);
  if (!realPluginBase || !isRealPathWithinRoot(realRoot, realPluginBase)) {
    return [];
  }

  let orgEntries;
  try {
    orgEntries = await fs.readdir(pluginBase, { withFileTypes: true });
  } catch {
    return [];
  }

  const accounts: string[] = [];
  for (const orgEntry of orgEntries) {
    if (
      orgEntry.isSymbolicLink() ||
      !orgEntry.isDirectory() ||
      !isSafePathSegment(orgEntry.name)
    ) {
      continue;
    }
    const orgDir = path.join(pluginBase, orgEntry.name);
    if (!(await isSafeRegularDirectory(orgDir, realPluginBase))) {
      continue;
    }
    let accountEntries;
    try {
      accountEntries = await fs.readdir(orgDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const accountEntry of accountEntries) {
      if (
        accountEntry.isSymbolicLink() ||
        !accountEntry.isDirectory() ||
        !isSafePathSegment(accountEntry.name)
      ) {
        continue;
      }
      const accountRoot = path.join(orgDir, accountEntry.name);
      if (!(await isSafeRegularDirectory(accountRoot, realPluginBase))) {
        continue;
      }
      const realAccount = await fs.realpath(accountRoot).catch(() => null);
      if (!realAccount || !isRealPathWithinRoot(realPluginBase, realAccount)) {
        continue;
      }
      const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
      let manifestExists = false;
      try {
        await fs.lstat(manifestPath);
        manifestExists = true;
      } catch {
        manifestExists = false;
      }
      if (manifestExists) {
        const validManifest = await isValidJsonObjectFileWithin(
          manifestPath,
          realAccount,
          true,
        );
        if (validManifest) {
          accounts.push(accountRoot);
        }
        continue;
      }

      const metaDir = path.join(accountRoot, CLAUDE_DESKTOP_PLUGIN_META_DIR);
      if (!(await isSafeRegularDirectory(metaDir, realAccount))) {
        continue;
      }
      const pluginJsonPath = path.join(metaDir, CLAUDE_DESKTOP_PLUGIN_META_FILE);
      if (await isValidJsonObjectFileWithin(pluginJsonPath, realAccount)) {
        accounts.push(accountRoot);
      }
    }
  }

  return accounts.sort((left, right) => left.localeCompare(right));
}

/**
 * 发现所有已初始化 Cowork 账号下真实存在且非符号链接的 `skills/` 目录列表，供桌面与 CLI 安全发现。
 *
 * @param desktopRootDir - Claude Desktop 配置根目录绝对路径
 * @returns 已初始化账号的 `skills/` 目录绝对路径列表
 * @throws {never} 本函数不主动抛出异常
 */
export async function discoverClaudeDesktopSkillScanRoots(
  desktopRootDir: string,
): Promise<string[]> {
  const accountRoots = await discoverClaudeDesktopAccountRoots(desktopRootDir);
  const scanRoots: string[] = [];
  for (const accountRoot of accountRoots) {
    const realAccount = await fs.realpath(accountRoot).catch(() => null);
    if (!realAccount) {
      continue;
    }
    const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
    if (await isSafeRegularDirectory(skillsDir, realAccount)) {
      scanRoots.push(skillsDir);
    }
  }
  return scanRoots;
}

/**
 * 写操作或删除操作前逐层校验 `<rootDir>` 到账号 `skills/` 父目录的全部祖先均无符号链接，
 * 并验证真实路径严格位于已认证的账号边界内，杜绝跨软链写删越界。
 *
 * @param desktopRootDir - Claude Desktop 根目录绝对路径
 * @param accountRoot - 目标账号目录绝对路径
 * @param options - 是否允许 `skills/` 目录当前尚不存在
 * @returns 校验通过后的目录存在性与真实路径元数据
 * @throws {SkillPlatformError} 任一祖先或 `skills/` 命中软链、非常规目录或越界时抛出异常
 */
export async function verifyAccountSkillsDirForMutation(
  desktopRootDir: string,
  accountRoot: string,
  options: { allowMissing: boolean },
): Promise<VerifiedAccountSkillsDir> {
  const resolvedRoot = path.resolve(desktopRootDir);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop root: ${resolvedRoot}`,
    );
  }
  if (!(await isSafeRegularDirectory(resolvedRoot))) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop root is not a regular directory: ${resolvedRoot}`,
    );
  }
  const realRoot = await fs.realpath(resolvedRoot);
  const sessionsDir = path.join(resolvedRoot, CLAUDE_DESKTOP_SESSIONS_DIR);
  if (!(await isSafeRegularDirectory(sessionsDir, realRoot))) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to traverse symlinked Claude Desktop sessions dir: ${sessionsDir}`,
    );
  }
  const pluginBase = path.join(sessionsDir, CLAUDE_DESKTOP_SKILLS_PLUGIN_DIR);
  if (!(await isSafeRegularDirectory(pluginBase, realRoot))) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to traverse symlinked Claude Desktop skills-plugin dir: ${pluginBase}`,
    );
  }
  const realPluginBase = await fs.realpath(pluginBase);
  if (!isRealPathWithinRoot(realRoot, realPluginBase)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop skills-plugin dir escapes root: ${pluginBase}`,
    );
  }

  const resolvedAccount = path.resolve(accountRoot);
  const orgDir = path.dirname(resolvedAccount);
  if (
    path.dirname(orgDir) !== path.resolve(pluginBase) ||
    !isSafePathSegment(path.basename(orgDir)) ||
    !isSafePathSegment(path.basename(resolvedAccount))
  ) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop account path is outside skills-plugin boundary: ${resolvedAccount}`,
    );
  }
  if (
    !(await isSafeRegularDirectory(orgDir, realPluginBase)) ||
    !(await isSafeRegularDirectory(resolvedAccount, realPluginBase))
  ) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to traverse symlinked Claude Desktop account ancestor: ${resolvedAccount}`,
    );
  }
  if (hasUnsafeEnvironmentRootSymlink(resolvedAccount)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop account root: ${resolvedAccount}`,
    );
  }
  const realAccount = await fs.realpath(resolvedAccount);
  if (!isRealPathWithinRoot(realPluginBase, realAccount)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop account root escapes skills-plugin boundary: ${resolvedAccount}`,
    );
  }

  const skillsDir = path.join(resolvedAccount, CLAUDE_DESKTOP_SKILLS_SUBDIR);
  let skillsStat = null;
  try {
    skillsStat = await fs.lstat(skillsDir);
  } catch (error) {
    if (!isEnoentError(error)) {
      throw error;
    }
  }
  if (!skillsStat) {
    if (!options.allowMissing) {
      throw new SkillPlatformError(
        "path-unavailable",
        `Claude Desktop skills directory does not exist: ${skillsDir}`,
      );
    }
    return {
      exists: false,
      realAccount,
      skillsDir,
      realSkillsDir: null,
    };
  }
  if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked or non-directory Claude Desktop skills dir: ${skillsDir}`,
    );
  }
  if (hasUnsafeEnvironmentRootSymlink(skillsDir)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked Claude Desktop skills dir: ${skillsDir}`,
    );
  }
  const realSkillsDir = await fs.realpath(skillsDir);
  if (!isStrictChildRealPath(realAccount, realSkillsDir)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop skills dir escapes account root: ${skillsDir}`,
    );
  }
  return {
    exists: true,
    realAccount,
    skillsDir,
    realSkillsDir,
  };
}

/**
 * 判断指定 Skill 目录是否带有 PromptHub 托管写入标记，用于区分受管副本与用户原有未托管条目。
 *
 * @param skillDir - 目标账号 `skills/<skillName>` 目录路径
 * @param expectedSkillName - 期望的 Skill 名称
 * @returns 为 PromptHub 托管写入副本时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function isPromptHubManagedSkillCopy(
  skillDir: string,
  expectedSkillName: string,
): Promise<boolean> {
  try {
    const dirStat = await fs.lstat(skillDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
    const realDir = await fs.realpath(skillDir);
    const markerPath = path.join(skillDir, CLAUDE_DESKTOP_MANAGED_MARKER_FILE);
    if (!(await isSafeRegularFileWithin(markerPath, realDir))) {
      return false;
    }
    const raw = await readStrictUtf8File(markerPath);
    const parsed = JSON.parse(raw) as Partial<ManagedMarkerPayload>;
    return (
      parsed.managedBy === CLAUDE_DESKTOP_MANAGED_OWNER &&
      parsed.skillName === expectedSkillName
    );
  } catch {
    return false;
  }
}

/**
 * 校验并读取指定账号目录的 `manifest.json` 对象（缺失时返回 `null`；命中软链或 JSON 损坏时 fail-closed 抛错）。
 *
 * @param accountRoot - 已验证的账号根目录
 * @returns 已解析的 manifest 根对象或 `null`
 * @throws {SkillPlatformError} 命中软链或损坏 JSON 时抛出结构化错误
 */
export async function readAccountManifestObject(
  accountRoot: string,
): Promise<Record<string, unknown> | null> {
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  let stat;
  try {
    stat = await fs.lstat(manifestPath);
  } catch (error) {
    if (isEnoentError(error)) {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to access symlinked or non-regular Claude Desktop manifest: ${manifestPath}`,
    );
  }
  const realAccount = await fs.realpath(accountRoot);
  const realManifest = await fs.realpath(manifestPath);
  if (!isRealPathWithinRoot(realAccount, realManifest)) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Claude Desktop manifest escapes account root: ${manifestPath}`,
    );
  }
  let raw: string;
  try {
    raw = await readStrictUtf8File(manifestPath);
  } catch {
    throw new SkillPlatformError(
      "operation-failed",
      `Invalid UTF-8 encoding in Claude Desktop manifest: ${manifestPath}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SkillPlatformError(
      "operation-failed",
      `Invalid Claude Desktop manifest JSON: ${manifestPath}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SkillPlatformError(
      "operation-failed",
      `Claude Desktop manifest root must be a JSON object: ${manifestPath}`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.skills !== undefined && !Array.isArray(record.skills)) {
    throw new SkillPlatformError(
      "operation-failed",
      `Claude Desktop manifest skills field must be an array: ${manifestPath}`,
    );
  }
  return record;
}

/**
 * 读取指定账号 `manifest.json` 的原始字节内容与权限位用于原子回滚（不存在时返回 `null`）。
 *
 * @param accountRoot - 已验证的账号根目录
 * @returns 原始文件内容缓冲区与权限位快照，或 `null`
 * @throws {Error} 命中软链或读取失败时抛出异常
 */
export async function readAccountManifestRaw(
  accountRoot: string,
): Promise<ManifestSnapshot | null> {
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  let stat;
  try {
    stat = await fs.lstat(manifestPath);
  } catch (error) {
    if (isEnoentError(error)) {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new SkillPlatformError(
      "path-unavailable",
      `Refusing to snapshot symlinked or non-regular Claude Desktop manifest: ${manifestPath}`,
    );
  }
  const bytes = await fs.readFile(manifestPath);
  return {
    bytes,
    mode: stat.mode & 0o777,
  };
}

/**
 * 将指定账号的 `manifest.json` 原子恢复至操作前原始字节与权限位状态（原始缺失时移除新建的 manifest）。
 *
 * @param accountRoot - 已验证的账号根目录
 * @param snapshot - 操作前原始字节与权限位快照，或 `null` 表示原先无该文件
 * @returns 恢复完成时返回 resolved Promise
 * @throws {Error} 原子回写或删除失败时抛出异常
 */
export async function restoreAccountManifestRaw(
  accountRoot: string,
  snapshot: ManifestSnapshot | null,
): Promise<void> {
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  if (snapshot === null) {
    await fs.rm(manifestPath, { force: true });
    return;
  }
  const tempPath = path.join(
    accountRoot,
    `${CLAUDE_DESKTOP_MANIFEST_FILE}.${process.pid}.${randomUUID()}.rollback.tmp`,
  );
  try {
    await fs.writeFile(tempPath, snapshot.bytes, { mode: snapshot.mode });
    await fs.chmod(tempPath, snapshot.mode);
    await fs.rename(tempPath, manifestPath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 在 `manifest.json` 中查找指定 `skillId` 对应的条目记录。
 *
 * @param manifest - 已解析的 manifest 根对象或 `null`
 * @param skillId - 目标 Skill ID
 * @returns 命中的条目对象或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function findManifestSkillEntry(
  manifest: Record<string, unknown> | null,
  skillId: string,
): Record<string, unknown> | null {
  if (!manifest || !Array.isArray(manifest.skills)) {
    return null;
  }
  for (const item of manifest.skills) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).skillId === skillId
    ) {
      return item as Record<string, unknown>;
    }
  }
  return null;
}

/**
 * 判断 `manifest.json` 中是否存在由 PromptHub 托管写入的指定 `skillId` 条目。
 *
 * @param manifest - 已解析的 manifest 根对象或 `null`
 * @param skillId - 目标 Skill ID
 * @returns 存在 PromptHub 托管标记条目时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function manifestHasManagedSkillEntry(
  manifest: Record<string, unknown> | null,
  skillId: string,
): boolean {
  if (!manifest || !Array.isArray(manifest.skills)) {
    return false;
  }
  for (const item of manifest.skills) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).skillId === skillId &&
      (item as Record<string, unknown>).managedBy ===
        CLAUDE_DESKTOP_MANAGED_OWNER
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 判断 `manifest.json` 中是否存在非 PromptHub 托管的同 `skillId` 条目。
 *
 * @param manifest - 已解析的 manifest 根对象或 `null`
 * @param skillId - 目标 Skill ID
 * @returns 存在未带 PromptHub 托管标记的同 ID 条目时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function manifestHasUnmanagedSkillEntry(
  manifest: Record<string, unknown> | null,
  skillId: string,
): boolean {
  if (!manifest || !Array.isArray(manifest.skills)) {
    return false;
  }
  for (const item of manifest.skills) {
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).skillId === skillId &&
      (item as Record<string, unknown>).managedBy !==
        CLAUDE_DESKTOP_MANAGED_OWNER
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 无损更新指定账号目录的 `manifest.json`：
 * - 原样透传所有无关顶层字段与用户原有未托管 Skill 旁项（含数字型 `updatedAt` 等原始字段，不做改写）；
 * - 移除条目时严格仅删除带 `managedBy === "prompthub"` 的托管条目，绝不误删同 ID 未托管项；
 * - 仅对本次 PromptHub upsert 的托管条目写入 ISO 8601 `updatedAt` 与 `managedBy: "prompthub"` 归属标记；
 * - 顶层 `lastUpdated` 保留数字/ISO 原格式；
 * - 写前校验既有 `manifest.json` 可写性（尊重只读 `0444`，不强覆盖）并保留原文件权限位。
 *
 * @param accountRoot - 已验证的账号根目录
 * @param mutation - 待写入或移除的 Skill 条目变更
 * @returns 更新完成时返回 resolved Promise
 * @throws {SkillPlatformError | Error} manifest 命中软链、结构损坏或为只读不可写时抛出异常
 */
export async function updateAccountManifest(
  accountRoot: string,
  mutation: {
    upsert?: { skillId: string; description: string };
    removeSkillId?: string;
  },
): Promise<void> {
  const existing = await readAccountManifestObject(accountRoot);
  const nextRoot: Record<string, unknown> = {};
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      nextRoot[key] = value;
    }
  }

  const nowDate = new Date();
  const isoNow = nowDate.toISOString();
  if (existing && typeof existing.lastUpdated === "number") {
    nextRoot.lastUpdated = nowDate.getTime();
  } else {
    nextRoot.lastUpdated = isoNow;
  }

  const existingSkills: unknown[] = [];
  if (existing && Array.isArray(existing.skills)) {
    existingSkills.push(...existing.skills);
  }

  const nextSkills: unknown[] = [];
  let changed = false;
  let upserted = false;

  for (const entry of existingSkills) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      nextSkills.push(entry);
      continue;
    }
    const record = entry as Record<string, unknown>;
    let currentId: string | null = null;
    if (typeof record.skillId === "string") {
      currentId = record.skillId;
    }
    const isManagedEntry = record.managedBy === CLAUDE_DESKTOP_MANAGED_OWNER;
    if (
      mutation.removeSkillId &&
      currentId === mutation.removeSkillId &&
      isManagedEntry
    ) {
      changed = true;
      continue;
    }
    if (
      mutation.upsert &&
      currentId === mutation.upsert.skillId &&
      isManagedEntry &&
      !upserted
    ) {
      let enabledValue: unknown = true;
      if (Object.prototype.hasOwnProperty.call(record, "enabled")) {
        enabledValue = record.enabled;
      }
      const rebuilt: Record<string, unknown> = {
        skillId: mutation.upsert.skillId,
        name: mutation.upsert.skillId,
        description: mutation.upsert.description,
        creatorType: CLAUDE_DESKTOP_CREATOR_TYPE_USER,
        syncManaged: false,
        updatedAt: isoNow,
        enabled: enabledValue,
        managedBy: CLAUDE_DESKTOP_MANAGED_OWNER,
      };
      for (const [extraKey, extraVal] of Object.entries(record)) {
        if (!Object.prototype.hasOwnProperty.call(rebuilt, extraKey)) {
          rebuilt[extraKey] = extraVal;
        }
      }
      nextSkills.push(rebuilt);
      upserted = true;
      changed = true;
      continue;
    }
    nextSkills.push(record);
  }

  if (mutation.upsert && !upserted) {
    nextSkills.push({
      skillId: mutation.upsert.skillId,
      name: mutation.upsert.skillId,
      description: mutation.upsert.description,
      creatorType: CLAUDE_DESKTOP_CREATOR_TYPE_USER,
      syncManaged: false,
      updatedAt: isoNow,
      enabled: true,
      managedBy: CLAUDE_DESKTOP_MANAGED_OWNER,
    });
    changed = true;
  }

  if (!changed && existing !== null) {
    return;
  }

  nextRoot.skills = nextSkills;
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  let targetFileMode = DEFAULT_MANIFEST_FILE_MODE;
  let existingManifestStat = null;
  try {
    existingManifestStat = await fs.lstat(manifestPath);
  } catch (error) {
    if (!isEnoentError(error)) {
      throw error;
    }
  }
  if (existingManifestStat) {
    if (
      existingManifestStat.isSymbolicLink() ||
      !existingManifestStat.isFile()
    ) {
      throw new SkillPlatformError(
        "path-unavailable",
        `Refusing to overwrite symlinked or non-regular Claude Desktop manifest: ${manifestPath}`,
      );
    }
    fsSync.accessSync(manifestPath, fsSync.constants.W_OK);
    targetFileMode = existingManifestStat.mode & 0o777;
  }

  const tempPath = path.join(
    accountRoot,
    `${CLAUDE_DESKTOP_MANIFEST_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );
  const serialized = `${JSON.stringify(nextRoot, null, CLAUDE_DESKTOP_MANIFEST_INDENT)}\n`;
  try {
    await fs.writeFile(tempPath, serialized, {
      encoding: "utf8",
      mode: targetFileMode,
    });
    await fs.chmod(tempPath, targetFileMode);
    await fs.rename(tempPath, manifestPath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}
