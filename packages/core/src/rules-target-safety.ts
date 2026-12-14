import fs from "node:fs";
import path from "node:path";

import { getPlatformById } from "@prompthub/shared/constants/platforms";
import type { KnownRuleFileId } from "@prompthub/shared/types";

import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";
import { pathsEqual, type StoredRuleMeta } from "./rules-workspace-support";

const MAX_ROOT_ACTIVITY_SCAN_DEPTH = 3;
const ANTIGRAVITY_GLOBAL_RULE_ID: KnownRuleFileId = "antigravity-global";
const STRICT_RULE_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * 以严格 UTF-8 模式读取已有规则文件，遇 `0xFF` 等非法 UTF-8 字节序列立即 fail-closed 抛错，
 * 杜绝静默替换为 `U+FFFD` 后覆盖原始文件。
 *
 * @param filePath - 规则文件绝对路径
 * @returns 严格解码后的 UTF-8 文本内容
 * @throws {Error} 当文件包含非法 UTF-8 字节序列或读取失败时抛出异常
 */
export function readRuleFileStrictUtf8(filePath: string): string {
  const rawBuffer = fs.readFileSync(filePath);
  try {
    return STRICT_RULE_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new Error(
      `Rule target file contains invalid UTF-8 bytes: ${filePath}`,
    );
  }
}

/**
 * 判断错误对象是否为文件不存在（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {never} 本函数不主动抛出异常
 */
function isNotFoundFsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 校验单个路径节点不存在或不是符号链接且节点类型符合预期（fail-closed），并返回节点是否存在。
 *
 * @param candidatePath - 待校验绝对路径
 * @param expectedKind - 期望节点类型（`"file"` 或 `"directory"`）
 * @returns 节点存在且安全时返回 `true`，节点不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 节点为符号链接或类型不符时抛出异常
 */
function assertRuleNodeNotSymlink(
  candidatePath: string,
  expectedKind: "file" | "directory",
): fs.Stats | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidatePath);
  } catch (error) {
    if (isNotFoundFsError(error)) {
      return null;
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to access rule path through a symbolic link: ${candidatePath}`,
    );
  }
  if (expectedKind === "file" && !stat.isFile()) {
    throw new Error(`Rule target path must be a regular file: ${candidatePath}`);
  }
  if (expectedKind === "directory" && !stat.isDirectory()) {
    throw new Error(
      `Rule parent path must be a regular directory: ${candidatePath}`,
    );
  }
  return stat;
}

/**
 * 校验非 Cursor `prompthub.mdc` 规则目标文件及其全部已存在祖先目录均无符号链接，
 * 并通过单次 `lstatSync` 返回目标常规文件的 `fs.Stats`（缺失时返回 `null`），避免上层重复 `lstatSync`。
 *
 * @param meta - 规则元数据
 * @returns 目标常规文件存在时返回其 `fs.Stats`，不存在（`ENOENT`）时返回 `null`
 * @throws {Error} 当目标文件或其任意祖先目录为符号链接或非常规类型时抛出异常
 */
export function statPlainRuleTargetSafe(meta: StoredRuleMeta): fs.Stats | null {
  const resolved = path.resolve(meta.targetPath);
  const parentDir = path.dirname(resolved);
  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new Error(
      `Refusing to access rule path through a symbolic link: ${resolved}`,
    );
  }
  if (meta.id === ANTIGRAVITY_GLOBAL_RULE_ID) {
    assertRuleNodeNotSymlink(path.dirname(parentDir), "directory");
  }
  assertRuleNodeNotSymlink(parentDir, "directory");
  return assertRuleNodeNotSymlink(resolved, "file");
}

/**
 * 校验非 Cursor `prompthub.mdc` 规则目标文件及其全部已存在祖先目录均无符号链接，
 * 防止通过任意高层或直接父目录软链越界读写。
 *
 * @param meta - 规则元数据
 * @returns 目标常规文件存在时返回 `true`，不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 当目标文件或其任意祖先目录为符号链接或非常规类型时抛出异常
 */
export function assertPlainRuleTargetNotSymlink(meta: StoredRuleMeta): boolean {
  return statPlainRuleTargetSafe(meta) !== null;
}

/**
 * 受保护地读取普通规则目标文件正文：先执行目标文件及归属父目录符号链接校验，
 * 遇到软链、悬空软链或非常规节点时 fail-closed 抛错，杜绝越界读入托管正文与版本历史。
 *
 * @param meta - 规则元数据
 * @returns 目标文件 UTF-8 文本内容
 * @throws {Error} 当目标文件或其归属目录为符号链接、非常规节点或文件缺失时抛出异常
 */
export function readPlainRuleTargetSafe(meta: StoredRuleMeta): string {
  const exists = assertPlainRuleTargetNotSymlink(meta);
  if (!exists) {
    throw new Error(
      `Cannot resolve rule conflict because target file is missing: ${meta.targetPath}`,
    );
  }
  return readRuleFileStrictUtf8(meta.targetPath);
}

/**
 * 检查普通规则目标文件是否存在（使用单次 `lstatSync` 识别悬空软链与非常规节点），并判断是否可安全读写。
 *
 * @param meta - 规则元数据
 * @returns 包含是否存在与路径安全校验结果的状态
 * @throws {never} 本函数不主动抛出异常
 */
export function inspectPlainRulePathSafety(meta: StoredRuleMeta): {
  exists: boolean;
  unsafe: boolean;
} {
  try {
    const exists = assertPlainRuleTargetNotSymlink(meta);
    return {
      exists,
      unsafe: false,
    };
  } catch {
    return {
      exists: true,
      unsafe: true,
    };
  }
}

/**
 * 判断目录或其浅层子目录内是否存在至少一个常规文件，用于区分“空占位平台根目录”与“用户已实际初始化的平台目录”。
 * 跳过符号链接以避免越界或循环遍历，空目录与不存在目录均返回 `false`。
 *
 * @param dirPath - 待检查目录路径
 * @param depth - 剩余可下钻的目录深度
 * @returns 目录树中是否存在常规文件
 * @throws {never} 本函数不主动抛出异常
 */
export function hasNonEmptyDirectoryContent(
  dirPath: string,
  depth = MAX_ROOT_ACTIVITY_SCAN_DEPTH,
): boolean {
  const resolvedDir = path.resolve(dirPath);
  if (hasUnsafeEnvironmentRootSymlink(resolvedDir)) {
    return false;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isFile()) {
      return true;
    }
    if (entry.isDirectory() && depth > 1) {
      if (
        hasNonEmptyDirectoryContent(path.join(dirPath, entry.name), depth - 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 检查与全局规则文件同目录的只读覆写规则文件（如 Codex / Pi 的 `AGENTS.override.md`）是否真实存在且非符号链接。
 * 当文件缺失、为符号链接、非常规文件、与目标规则本身同路径，或遇到无权限等文件系统错误时，安全返回 `null` 不抛出异常。
 *
 * @param meta - 当前规则元数据
 * @returns 覆写规则文件绝对路径与文件名；不存在或不可读时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function detectGlobalRuleOverrideMetadata(
  meta: StoredRuleMeta,
): { overrideRulePath: string; overriddenByFileName: string } | null {
  if (meta.scope !== "global" || !meta.targetPath) {
    return null;
  }
  const platform = getPlatformById(meta.platformId);
  const overrideFileName = platform?.globalRuleOverrideFile?.trim();
  if (
    !overrideFileName ||
    overrideFileName === "." ||
    overrideFileName === ".." ||
    overrideFileName.includes("/") ||
    overrideFileName.includes("\\") ||
    overrideFileName.includes("\0")
  ) {
    return null;
  }
  const targetDir = path.dirname(path.resolve(meta.targetPath));
  const overridePath = path.join(targetDir, overrideFileName);
  if (pathsEqual(meta.targetPath, overridePath)) {
    return null;
  }
  try {
    if (hasUnsafeEnvironmentRootSymlink(overridePath)) {
      return null;
    }
    const dirStat = fs.lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }
    const fileStat = fs.lstatSync(overridePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }
    fs.accessSync(overridePath, fs.constants.R_OK);
  } catch {
    return null;
  }
  return {
    overrideRulePath: overridePath,
    overriddenByFileName: overrideFileName,
  };
}
