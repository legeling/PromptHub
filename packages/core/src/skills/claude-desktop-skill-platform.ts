import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import {
  getDefaultPlatformRootDir,
  hasUnsafeEnvironmentRootSymlink,
} from "../platform-paths";
import { replaceSkillDestination } from "./destination";
import { SkillPlatformError } from "./platform-error";
import { isInternalSkillRepoEntry, validateSkillName } from "./platform-files";
import { parseSkillMd } from "./skill-frontmatter";

export const CLAUDE_DESKTOP_PLATFORM_ID = "claude-desktop";
const CLAUDE_DESKTOP_SESSIONS_DIR = "local-agent-mode-sessions";
const CLAUDE_DESKTOP_SKILLS_PLUGIN_DIR = "skills-plugin";
const CLAUDE_DESKTOP_MANIFEST_FILE = "manifest.json";
const CLAUDE_DESKTOP_PLUGIN_META_DIR = ".claude-plugin";
const CLAUDE_DESKTOP_PLUGIN_META_FILE = "plugin.json";
const CLAUDE_DESKTOP_SKILLS_SUBDIR = "skills";
const CLAUDE_DESKTOP_SKILL_ENTRY_FILE = "SKILL.md";
const CLAUDE_DESKTOP_MANAGED_MARKER_FILE = ".prompthub-managed.json";
const CLAUDE_DESKTOP_MANAGED_OWNER = "prompthub";
const CLAUDE_DESKTOP_CREATOR_TYPE_USER = "user";
const CLAUDE_DESKTOP_MANIFEST_INDENT = 2;
const CLAUDE_DESKTOP_NO_ACCOUNTS_MESSAGE =
  "未检测到已初始化的 Claude Desktop Cowork 账号目录，请先登录 Claude Desktop 并初始化 Cowork 后再分发";

export interface ClaudeDesktopPlatformOptions {
  overrides?: Record<string, string>;
}

interface ManagedMarkerPayload {
  managedBy: string;
  skillName: string;
  updatedAt: string;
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
 * 校验单个路径段是否安全（非空、不含路径分隔符、相对跳转或 NUL 字符）。
 *
 * @param segment - 目录或文件名
 * @returns 合法安全段返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSafePathSegment(segment: string): boolean {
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
function isRealPathWithinRoot(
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
 * 检查目标路径是否为真实存在的非符号链接常规文件，且真实路径不逃逸基准根目录。
 *
 * @param filePath - 待校验文件路径
 * @param realRoot - 基准真实目录
 * @returns 为边界内非软链常规文件时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSafeRegularFileWithin(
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
async function isSafeRegularDirectory(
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
 * 发现指定 Claude Desktop 根目录下所有真实已初始化的 Cowork 账号目录
 *（`<rootDir>/local-agent-mode-sessions/skills-plugin/<org>/<account>/`）。
 * 全路径严格拒绝符号链接与目录穿越，且要求账号目录下至少存在非软链 `manifest.json`
 * 或 `.claude-plugin/plugin.json` 之一，绝不把未初始化空目录或软链误当有效账号。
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
      const hasManifest = await isSafeRegularFileWithin(
        path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE),
        realAccount,
      );
      let hasPluginJson = false;
      if (!hasManifest) {
        const metaDir = path.join(accountRoot, CLAUDE_DESKTOP_PLUGIN_META_DIR);
        if (await isSafeRegularDirectory(metaDir, realAccount)) {
          hasPluginJson = await isSafeRegularFileWithin(
            path.join(metaDir, CLAUDE_DESKTOP_PLUGIN_META_FILE),
            realAccount,
          );
        }
      }
      if (hasManifest || hasPluginJson) {
        accounts.push(accountRoot);
      }
    }
  }

  return accounts.sort((left, right) => left.localeCompare(right));
}

/**
 * 发现所有已初始化 Cowork 账号下真实存在且非符号链接的 `skills/` 目录列表，供桌面扫描只读/安全发现。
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
 * 判断指定 Skill 目录是否带有 PromptHub 托管写入标记，用于区分受管副本与用户原有未托管条目。
 *
 * @param skillDir - 目标账号 `skills/<skillName>` 目录路径
 * @param expectedSkillName - 期望的 Skill 名称
 * @returns 为 PromptHub 托管写入副本时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isPromptHubManagedSkillCopy(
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
    const raw = await fs.readFile(markerPath, "utf8");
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
 * 从源 Skill 包的 `SKILL.md` frontmatter 安全读取简介字段。
 *
 * @param sourceDir - 规范 Skill 源目录
 * @returns 解析出的简介文本或空字符串
 * @throws {never} 本函数不主动抛出异常
 */
async function readSkillDescription(sourceDir: string): Promise<string> {
  try {
    const skillMdPath = path.join(sourceDir, CLAUDE_DESKTOP_SKILL_ENTRY_FILE);
    const raw = await fs.readFile(skillMdPath, "utf8");
    const parsed = parseSkillMd(raw);
    if (parsed?.frontmatter.description) {
      return parsed.frontmatter.description.trim();
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * 递归复制源 Skill 包目录到暂存目录（严格跳过符号链接与内部元数据文件），并在根目录写入托管标记文件。
 *
 * @param sourceDir - 源 Skill 目录
 * @param targetDir - 目标 `skills/<skillName>` 目录
 * @param skillName - Skill 名称
 * @returns 写入完成时返回 resolved Promise
 * @throws {Error} 复制或原子替换失败时抛出异常
 */
async function copySkillPackageToAccount(
  sourceDir: string,
  targetDir: string,
  skillName: string,
): Promise<void> {
  const realSource = await fs.realpath(sourceDir);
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
 * 校验并读取指定账号目录的 `manifest.json` 对象（缺失时返回 `null`；命中软链或 JSON 损坏时 fail-closed 抛错）。
 *
 * @param accountRoot - 已验证的账号根目录
 * @returns 已解析的 manifest 根对象或 `null`
 * @throws {SkillPlatformError} 命中软链或损坏 JSON 时抛出结构化错误
 */
async function readAccountManifestObject(
  accountRoot: string,
): Promise<Record<string, unknown> | null> {
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  let stat;
  try {
    stat = await fs.lstat(manifestPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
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
  const raw = await fs.readFile(manifestPath, "utf8");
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
 * 判断 `manifest.json` 中是否已包含指定 `skillId` 的条目。
 *
 * @param manifest - 已解析的 manifest 根对象或 `null`
 * @param skillId - 目标 Skill ID
 * @returns 存在对应条目时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function manifestContainsSkill(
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
      (item as Record<string, unknown>).skillId === skillId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 无损更新指定账号目录的 `manifest.json`：
 * - 保留所有无关顶层字段与用户原有未托管 Skill 条目；
 * - `lastUpdated` 保留数字/ISO 原格式，每条 Skill 的 `updatedAt` 统一输出 ISO 8601 字符串；
 * - 原子写入临时文件后重命名替换，防止半写损坏。
 *
 * @param accountRoot - 已验证的账号根目录
 * @param mutation - 待写入或移除的 Skill 条目变更
 * @returns 更新完成时返回 resolved Promise
 * @throws {SkillPlatformError} manifest 命中软链或结构损坏时抛出异常
 */
async function updateAccountManifest(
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
    if (mutation.removeSkillId && currentId === mutation.removeSkillId) {
      changed = true;
      continue;
    }
    if (mutation.upsert && currentId === mutation.upsert.skillId && !upserted) {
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
    if (typeof record.updatedAt === "number") {
      nextSkills.push({
        ...record,
        updatedAt: new Date(record.updatedAt).toISOString(),
      });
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
    });
    changed = true;
  }

  if (!changed && existing !== null) {
    return;
  }

  nextRoot.skills = nextSkills;
  const manifestPath = path.join(accountRoot, CLAUDE_DESKTOP_MANIFEST_FILE);
  const tempPath = path.join(
    accountRoot,
    `${CLAUDE_DESKTOP_MANIFEST_FILE}.${process.pid}.${randomUUID()}.tmp`,
  );
  const serialized = `${JSON.stringify(nextRoot, null, CLAUDE_DESKTOP_MANIFEST_INDENT)}\n`;
  try {
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, manifestPath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 以 copy 模式将受管 Skill 安全分发到所有已初始化 Claude Desktop Cowork 账号目录并维护 `manifest.json`。
 * - 无已初始化账号目录时 fail-closed 抛错，绝不创建伪造目录结构；
 * - 任一账号已存在同名但非 PromptHub 托管的条目或软链时，拒写以保护用户原有未托管条目。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param sourceDir - 规范 Skill 源目录
 * @param options - 可选根目录覆盖项
 * @returns 分发完成时返回 resolved Promise
 * @throws {SkillPlatformError} 账号未初始化、存在软链或同名未托管冲突时抛出结构化错误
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
    const accountRoots = await discoverClaudeDesktopAccountRoots(rootDir);
    if (accountRoots.length === 0) {
      throw new SkillPlatformError(
        "path-unavailable",
        CLAUDE_DESKTOP_NO_ACCOUNTS_MESSAGE,
      );
    }

    const description = await readSkillDescription(sourceDir);

    // 预检全部账号，避免部分账号写入后在后续账号撞到未托管冲突或软链
    for (const accountRoot of accountRoots) {
      const realAccount = await fs.realpath(accountRoot);
      const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
      let skillsDirStat = null;
      try {
        skillsDirStat = await fs.lstat(skillsDir);
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ENOENT")
        ) {
          throw error;
        }
      }
      if (skillsDirStat) {
        if (skillsDirStat.isSymbolicLink() || !skillsDirStat.isDirectory()) {
          throw new SkillPlatformError(
            "path-unavailable",
            `Refusing to write into symlinked Claude Desktop skills dir: ${skillsDir}`,
          );
        }
        const realSkillsDir = await fs.realpath(skillsDir);
        if (!isRealPathWithinRoot(realAccount, realSkillsDir)) {
          throw new SkillPlatformError(
            "path-unavailable",
            `Claude Desktop skills dir escapes account root: ${skillsDir}`,
          );
        }
      }

      const manifest = await readAccountManifestObject(accountRoot);
      const targetSkillDir = path.join(skillsDir, skillName);
      let targetStat = null;
      try {
        targetStat = await fs.lstat(targetSkillDir);
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ENOENT")
        ) {
          throw error;
        }
      }
      if (targetStat) {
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
      } else if (manifestContainsSkill(manifest, skillName)) {
        throw new SkillPlatformError(
          "target-conflict",
          `Claude Desktop manifest 已存在同名未托管 Skill 条目，已拒绝覆盖: ${skillName}`,
        );
      }
    }

    for (const accountRoot of accountRoots) {
      const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
      await fs.mkdir(skillsDir, { recursive: true });
      const targetSkillDir = path.join(skillsDir, skillName);
      await copySkillPackageToAccount(sourceDir, targetSkillDir, skillName);
      await updateAccountManifest(accountRoot, {
        upsert: { skillId: skillName, description },
      });
    }
  });
}

/**
 * 从所有已初始化 Claude Desktop Cowork 账号目录卸载 PromptHub 托管的 Skill 副本及对应 `manifest.json` 条目。
 * 严格跳过并保留无 PromptHub 托管标记的用户原有未托管条目。
 *
 * @param platform - Claude Desktop 平台定义
 * @param skillName - Skill 名称
 * @param options - 可选根目录覆盖项
 * @returns 卸载完成时返回 resolved Promise
 * @throws {SkillPlatformError} 根目录命中软链或 manifest 损坏时抛出异常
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
    for (const accountRoot of accountRoots) {
      const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
      const targetSkillDir = path.join(skillsDir, skillName);
      const managed = await isPromptHubManagedSkillCopy(
        targetSkillDir,
        skillName,
      );
      if (!managed) {
        continue;
      }
      await fs.rm(targetSkillDir, { recursive: true, force: true });
      await updateAccountManifest(accountRoot, { removeSkillId: skillName });
    }
  });
}

/**
 * 在 Agent Skills 视图中按具体绝对路径卸载单个账号下的 Claude Desktop Skill 目录，并同步清理该账号 `manifest.json` 条目。
 * 严格校验目标路径位于某个已初始化账号 `skills/<skillName>` 一级子目录下且非符号链接，防止目录穿越。
 *
 * @param platform - Claude Desktop 平台定义
 * @param platformSkillPath - 具体账号内的 Skill 目录路径
 * @param options - 可选根目录覆盖项
 * @returns 卸载完成时返回 resolved Promise
 * @throws {Error} 路径越界、命中软链或不属于已初始化账号时抛出异常
 */
export async function uninstallClaudeDesktopPlatformSkill(
  platform: SkillPlatform,
  platformSkillPath: string,
  options?: ClaudeDesktopPlatformOptions,
): Promise<void> {
  const rootDir = resolveDesktopRootDir(platform, options);
  if (hasUnsafeEnvironmentRootSymlink(rootDir)) {
    throw new Error(`Refusing to access symlinked Claude Desktop root: ${rootDir}`);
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
      throw new Error(
        "Path traversal detected: skill path is outside initialized Claude Desktop accounts",
      );
    }

    const stat = await fs.lstat(resolvedTarget).catch(() => null);
    if (!stat) {
      return;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(
        `Refusing to remove symlinked or non-directory Claude Desktop skill: ${resolvedTarget}`,
      );
    }
    const realSkillsDir = await fs.realpath(
      path.join(matchedAccountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR),
    );
    const realTarget = await fs.realpath(resolvedTarget);
    if (!isRealPathWithinRoot(realSkillsDir, realTarget)) {
      throw new Error(
        "Path traversal detected: skill realpath escapes Claude Desktop account skills directory",
      );
    }

    await fs.rm(resolvedTarget, { recursive: true, force: true });
    await updateAccountManifest(matchedAccountRoot, {
      removeSkillId: matchedSkillName,
    });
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
    const skillsDir = path.join(accountRoot, CLAUDE_DESKTOP_SKILLS_SUBDIR);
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
    const targetSkillDir = path.join(
      accountRoot,
      CLAUDE_DESKTOP_SKILLS_SUBDIR,
      skillName,
    );
    if (await isPromptHubManagedSkillCopy(targetSkillDir, skillName)) {
      return true;
    }
  }
  return false;
}
