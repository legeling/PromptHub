/**
 * `npx skills` 锁文件解析、安全校验、名称归一化与序列化纯工具。
 *
 * 本模块仅包含与宿主无关的纯函数，供 Core、Desktop IPC、CLI 与测试复用，
 * 确保跨端对锁文件 schema、URL 白名单、路径安全与冲突策略保持单一口径。
 */

import type {
  NpxSkillConflictStrategy,
  NpxSkillLockDocument,
  NpxSkillLockEntry,
  NpxSkillLockVersion,
  NpxSkillSourceType,
} from "../types/npx-skills";

export const NPX_SKILL_LOCK_SUPPORTED_VERSIONS: readonly NpxSkillLockVersion[] =
  [1, 2, 3];

export const NPX_SKILL_EXPORT_LOCK_VERSION: NpxSkillLockVersion = 1;

export const NPX_SKILL_CONFLICT_STRATEGIES: readonly NpxSkillConflictStrategy[] =
  ["skip", "overwrite", "rename"];

export const DEFAULT_NPX_SKILL_CONFLICT_STRATEGY: NpxSkillConflictStrategy =
  "skip";

export const NPX_SKILL_SOURCE_TYPES: readonly NpxSkillSourceType[] = [
  "github",
  "gitlab",
  "git",
  "local",
  "well-known",
  "custom",
];

const MAX_SKILL_NAME_LENGTH = 64;
const MAX_RENAME_ATTEMPTS = 9999;
const MAX_METADATA_STRING_LENGTH = 2048;
const MAX_URL_LENGTH = 2048;
const JSON_INDENT_SPACES = 2;
const ALLOWED_REMOTE_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
]);
const GITHUB_HTTPS_ORIGIN = "https://github.com";
const GITLAB_HTTPS_ORIGIN = "https://gitlab.com";
const SKILL_NAME_VALID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SAFE_REPO_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const SKILL_MD_SUFFIX_PATTERN = /(?:^|\/)SKILL\.md$/iu;
const URL_AUTHORITY_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/u;
const SAFE_BRANCH_PATTERN = /^[^\u0000-\u0020\u007f~^:?*[\\]+$/u;
const SAFE_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/iu;
const SAFE_COMPUTED_HASH_PATTERN = /^[0-9a-f]{64}$/iu;
const MALFORMED_LOCKFILE_JSON_ERROR = "Invalid lockfile JSON syntax";
const INVALID_COMPUTED_HASH_ERROR =
  "computedHash must be a 64-character hexadecimal SHA-256 digest";

const OPTIONAL_ENTRY_STRING_FIELDS: readonly (keyof NpxSkillLockEntry)[] = [
  "source",
  "sourceType",
  "sourceUrl",
  "skillPath",
  "computedHash",
  "skillFolderHash",
  "commit",
  "branch",
  "ref",
  "installedAt",
  "updatedAt",
];

/** 单条锁文件条目经校验与解析后的结构化结果。 */
export interface ParsedNpxLockEntryResult {
  key: string;
  valid: boolean;
  normalizedName: string;
  entry: NpxSkillLockEntry;
  sourceType: NpxSkillSourceType;
  source?: string;
  sourceUrl?: string;
  sourceDirectory?: string;
  sourceBranch?: string;
  sourceRef?: string;
  sourceCommit?: string;
  error?: string;
}

/** 锁文件整体解析结果。 */
export type ParseNpxSkillLockJsonResult =
  | {
      ok: true;
      version: NpxSkillLockVersion;
      entries: ParsedNpxLockEntryResult[];
    }
  | {
      ok: false;
      error: string;
    };

/** 安全 URL 校验结果。 */
export type ValidateSafeNpxRemoteUrlResult =
  | {
      ok: true;
      url: string;
    }
  | {
      ok: false;
      error: string;
    };

/** 相对目录校验结果。 */
export type NormalizeNpxSkillRelativeDirectoryResult =
  | {
      ok: true;
      directory?: string;
    }
  | {
      ok: false;
      error: string;
    };

/** 远端来源归一化结果。 */
export type ResolveNpxEntryRemoteSourceResult =
  | {
      ok: true;
      sourceType: NpxSkillSourceType;
      source?: string;
      sourceUrl?: string;
      sourceDirectory?: string;
      sourceBranch?: string;
      sourceRef?: string;
      sourceCommit?: string;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * 判断未知值是否为非数组普通对象。
 *
 * @param value - 待判定值
 * @returns 是否为键值对记录对象
 * @throws {never} 本函数不主动抛出异常
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验冲突策略字符串是否属于受支持枚举（`skip` / `overwrite` / `rename`）。
 *
 * @param value - 待校验值
 * @returns 合法策略返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isValidNpxSkillConflictStrategy(
  value: unknown,
): value is NpxSkillConflictStrategy {
  if (typeof value !== "string") {
    return false;
  }

  return (NPX_SKILL_CONFLICT_STRATEGIES as readonly string[]).includes(value);
}

/**
 * 将锁文件键名或原始名称归一化为 PromptHub 合法的小写 kebab-case Skill 名称。
 * 为防止键名注入目录穿越片段，遇到 `..`、路径分隔符或控制字符时直接返回空字符串。
 *
 * @param rawName - 原始名称或锁文件键名
 * @returns 合法的 kebab-case 名称；非法时返回空字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeNpxSkillName(rawName: string): string {
  if (typeof rawName !== "string") {
    return "";
  }

  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return "";
  }

  if (
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes(":")
  ) {
    return "";
  }

  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");

  if (
    normalized.length === 0 ||
    normalized.length > MAX_SKILL_NAME_LENGTH ||
    !SKILL_NAME_VALID_PATTERN.test(normalized)
  ) {
    return "";
  }

  return normalized;
}

/**
 * 校验单个锁文件键名是否安全（无路径穿越、非空、无控制字符）。
 *
 * @param key - 锁文件 `skills` 映射键名
 * @returns 合法返回 `null`，非法返回错误原因
 * @throws {never} 本函数不主动抛出异常
 */
export function validateNpxLockEntryKey(key: string): string | null {
  if (typeof key !== "string" || key.trim().length === 0) {
    return "Skill lock entry key must be a non-empty string";
  }

  if (CONTROL_CHAR_PATTERN.test(key)) {
    return "Skill lock entry key must not contain control characters";
  }

  if (
    key.includes("/") ||
    key.includes("\\") ||
    key.includes("..") ||
    key.includes(":")
  ) {
    return "Skill lock entry key contains unsafe path characters";
  }

  const normalized = normalizeNpxSkillName(key);
  if (normalized.length === 0) {
    return "Skill lock entry key cannot be normalized to a valid skill name";
  }

  return null;
}

/**
 * 严格按协议白名单校验远端仓库 URL：仅允许 `http:` / `https:`，
 * 拒绝 `javascript:`、`file:` 等危险协议，并拒绝携带内嵌 `username:password@` 凭据的 URL。
 *
 * @param rawUrl - 待校验的原始 URL 字符串
 * @returns 校验通过时返回移除 query/hash 后的规范 URL，否则返回明确错误
 * @throws {never} 本函数不主动抛出异常
 */
export function validateSafeNpxRemoteUrl(
  rawUrl: string,
): ValidateSafeNpxRemoteUrlResult {
  if (typeof rawUrl !== "string") {
    return {
      ok: false,
      error: "Remote URL must be a string",
    };
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: "Remote URL must not be empty",
    };
  }

  if (trimmed.length > MAX_URL_LENGTH) {
    return {
      ok: false,
      error: "Remote URL exceeds maximum length",
    };
  }

  if (CONTROL_CHAR_PATTERN.test(trimmed) || trimmed.includes("\\")) {
    return {
      ok: false,
      error: "Remote URL contains unsafe control or backslash characters",
    };
  }

  const authorityMatch = URL_AUTHORITY_PATTERN.exec(trimmed);
  if (authorityMatch !== null && authorityMatch[1].includes("@")) {
    return {
      ok: false,
      error: "Remote URL must not embed credentials",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: "Remote URL is not a valid URL",
    };
  }

  if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      error: `Disallowed remote URL protocol: ${parsed.protocol}`,
    };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      ok: false,
      error: "Remote URL must not embed credentials",
    };
  }

  if (parsed.hostname.trim().length === 0) {
    return {
      ok: false,
      error: "Remote URL must include a valid host",
    };
  }

  parsed.search = "";
  parsed.hash = "";

  return {
    ok: true,
    url: parsed.toString().replace(/\/+$/u, ""),
  };
}

/**
 * 校验并归一化锁文件中的 `skillPath`（支持指向 `SKILL.md` 或所在目录），
 * 拦截绝对路径、`..` 目录穿越、反斜杠、NTFS 流分隔符与控制字符。
 *
 * @param rawSkillPath - 锁文件条目中的 `skillPath`
 * @returns 归一化后的仓库内相对目录（根级时为 `undefined`），非法时返回错误
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeNpxSkillRelativeDirectory(
  rawSkillPath: string,
): NormalizeNpxSkillRelativeDirectoryResult {
  if (typeof rawSkillPath !== "string") {
    return {
      ok: false,
      error: "skillPath must be a string",
    };
  }

  const trimmed = rawSkillPath.trim();
  if (trimmed.length === 0) {
    return {
      ok: true,
      directory: undefined,
    };
  }

  if (
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.startsWith("/") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    return {
      ok: false,
      error: "skillPath must be a safe relative POSIX path",
    };
  }

  const rawSegments = trimmed.split("/");
  for (const segment of rawSegments) {
    if (segment === "..") {
      return {
        ok: false,
        error: "skillPath must not contain parent directory traversal",
      };
    }
  }

  const withoutPrefix = trimmed.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (withoutPrefix.length === 0 || withoutPrefix === ".") {
    return {
      ok: true,
      directory: undefined,
    };
  }

  let directoryPath = withoutPrefix;
  if (SKILL_MD_SUFFIX_PATTERN.test(withoutPrefix)) {
    directoryPath = withoutPrefix.replace(SKILL_MD_SUFFIX_PATTERN, "");
  }

  directoryPath = directoryPath.replace(/\/+$/u, "");
  if (directoryPath.length === 0 || directoryPath === ".") {
    return {
      ok: true,
      directory: undefined,
    };
  }

  const normalizedSegments = directoryPath.split("/");
  for (const segment of normalizedSegments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return {
        ok: false,
        error: "skillPath contains invalid path segments",
      };
    }
  }

  return {
    ok: true,
    directory: normalizedSegments.join("/"),
  };
}

/**
 * 将 `sourceType` 归一化为标准枚举值。
 *
 * @param rawSourceType - 原始 `sourceType` 字符串
 * @returns 规范化后的 `NpxSkillSourceType`
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeNpxSourceType(
  rawSourceType: string | undefined,
): NpxSkillSourceType {
  if (typeof rawSourceType !== "string") {
    return "custom";
  }

  const normalized = rawSourceType.trim().toLowerCase();
  if (normalized === "github") {
    return "github";
  }
  if (normalized === "gitlab") {
    return "gitlab";
  }
  if (normalized === "git") {
    return "git";
  }
  if (normalized === "local") {
    return "local";
  }
  if (normalized === "well-known") {
    return "well-known";
  }

  return "custom";
}

/**
 * 校验并提取安全 `owner/repo`（支持 GitLab 多级子群组）仓库短名。
 *
 * @param rawSource - 锁文件中的 `source` 字段
 * @returns 合法仓库短名；不匹配时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeOwnerRepoShorthand(rawSource: string): string | null {
  const trimmed = rawSource.trim().replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (trimmed.length === 0 || trimmed.includes("://") || trimmed.includes("@")) {
    return null;
  }

  const withoutGitSuffix = trimmed.replace(/\.git$/iu, "");
  const segments = withoutGitSuffix.split("/");
  if (segments.length < 2) {
    return null;
  }

  for (const segment of segments) {
    if (
      segment === "." ||
      segment === ".." ||
      !SAFE_REPO_SEGMENT_PATTERN.test(segment)
    ) {
      return null;
    }
  }

  return segments.join("/");
}

/**
 * 校验并提取 Git 引用字段（`branch` / `ref`，遵循 `git check-ref-format` 安全子集），
 * 严禁前导 `-` 参数注入、绝对路径/盘符（`/`、`\`、`C:`）、尾随 `/` 或 `.`、`//`、`..`、`@{` 与控制字符。
 *
 * @param rawValue - 锁文件或 Skill 记录中的 `branch` 或 `ref`
 * @param fieldName - 字段名称（用于构造脱敏错误文案）
 * @returns 合法返回引用名或 `undefined`；非法返回错误对象
 * @throws {never} 本函数不主动抛出异常
 */
function validateOptionalGitRefField(
  rawValue: string | undefined,
  fieldName: "branch" | "ref",
): { ok: true; value?: string } | { ok: false; error: string } {
  if (rawValue === undefined) {
    return {
      ok: true,
      value: undefined,
    };
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return {
      ok: true,
      value: undefined,
    };
  }

  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("//") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed) ||
    !SAFE_BRANCH_PATTERN.test(trimmed)
  ) {
    return {
      ok: false,
      error: `${fieldName} contains unsafe characters or absolute path syntax`,
    };
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.startsWith(".") ||
      segment.endsWith(".lock")
    ) {
      return {
        ok: false,
        error: `${fieldName} contains invalid ref path segments`,
      };
    }
  }

  return {
    ok: true,
    value: trimmed,
  };
}

/**
 * 校验并提取 `branch` 字段（遵循 `git check-ref-format` 安全子集），
 * 严禁前导 `-` 参数注入、绝对路径/盘符（`/`、`\`、`C:`）、尾随 `/` 或 `.`、`//`、`..`、`@{` 与控制字符。
 *
 * @param rawBranch - 锁文件或 Skill 记录中的 `branch`
 * @returns 合法返回分支名或 `undefined`；非法返回错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function validateOptionalNpxBranch(
  rawBranch: string | undefined,
): { ok: true; branch?: string } | { ok: false; error: string } {
  const result = validateOptionalGitRefField(rawBranch, "branch");
  if (result.ok === false) {
    return result;
  }

  return {
    ok: true,
    branch: result.value,
  };
}

/**
 * 校验并提取锁文件条目的 `ref` 字段（与 `validateOptionalNpxBranch` 同等严格校验）。
 *
 * @param rawRef - 锁文件中的 `ref` 字段
 * @returns 合法返回引用名或 `undefined`；非法返回错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function validateOptionalNpxRef(
  rawRef: string | undefined,
): { ok: true; ref?: string } | { ok: false; error: string } {
  const result = validateOptionalGitRefField(rawRef, "ref");
  if (result.ok === false) {
    return result;
  }

  return {
    ok: true,
    ref: result.value,
  };
}

/**
 * 校验锁文件条目中的 `computedHash` 字段：若提供该字段，必须为严格 64 位十六进制 SHA-256 摘要，
 * 非法格式返回固定脱敏报错，不回显原始输入内容。
 *
 * @param rawHash - 锁文件中的 `computedHash` 字段
 * @returns 合法返回小写 64 位十六进制摘要或 `undefined`；非法返回固定脱敏错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function validateOptionalNpxComputedHash(
  rawHash: string | undefined,
): { ok: true; computedHash?: string } | { ok: false; error: string } {
  if (rawHash === undefined) {
    return {
      ok: true,
      computedHash: undefined,
    };
  }

  const trimmed = rawHash.trim();
  if (!SAFE_COMPUTED_HASH_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: INVALID_COMPUTED_HASH_ERROR,
    };
  }

  return {
    ok: true,
    computedHash: trimmed.toLowerCase(),
  };
}

/**
 * 按 `commit` > `ref` > `branch` 优先级校验并解析远端检出与持久化生效引用。
 *
 * @param candidate - 包含可选 `commit`、`ref` 与 `branch` 的引用对象
 * @returns 校验通过时返回优先命中的引用（均未提供时为 `undefined`），任一提供字段非法时返回错误
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveEffectiveNpxCheckoutRef(candidate: {
  commit?: string;
  ref?: string;
  branch?: string;
}): { ok: true; ref?: string } | { ok: false; error: string } {
  const commitCheck = validateOptionalNpxCommit(candidate.commit);
  if (commitCheck.ok === false) {
    return commitCheck;
  }
  const refCheck = validateOptionalNpxRef(candidate.ref);
  if (refCheck.ok === false) {
    return refCheck;
  }
  const branchCheck = validateOptionalNpxBranch(candidate.branch);
  if (branchCheck.ok === false) {
    return branchCheck;
  }

  let effective = commitCheck.commit;
  if (effective === undefined) {
    effective = refCheck.ref;
  }
  if (effective === undefined) {
    effective = branchCheck.branch;
  }
  return {
    ok: true,
    ref: effective,
  };
}

/**
 * 校验锁文件条目中的 `commit` 字段：若提供非空值，必须为 7~40 位十六进制 Git SHA，
 * 防止非法引用或命令行参数注入。
 *
 * @param rawCommit - 锁文件中的 `commit` 字段
 * @returns 合法返回小写十六进制 SHA 或 `undefined`；非法返回错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function validateOptionalNpxCommit(
  rawCommit: string | undefined,
): { ok: true; commit?: string } | { ok: false; error: string } {
  if (rawCommit === undefined) {
    return {
      ok: true,
      commit: undefined,
    };
  }

  const trimmed = rawCommit.trim();
  if (trimmed.length === 0) {
    return {
      ok: true,
      commit: undefined,
    };
  }

  if (!SAFE_COMMIT_SHA_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "commit must be a 7-40 character hexadecimal Git SHA",
    };
  }

  return {
    ok: true,
    commit: trimmed.toLowerCase(),
  };
}

/**
 * 结合锁文件条目中的 `sourceType`、`source`、`sourceUrl`、`skillPath` 与 `branch`，
 * 统一解析并验证安全远端仓库坐标。
 *
 * @param entry - 已完成字段类型校验的锁文件条目
 * @returns 归一化后的来源与安全远端坐标；任意字段非法时 fail-closed 返回错误
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveNpxEntryRemoteSource(
  entry: NpxSkillLockEntry,
): ResolveNpxEntryRemoteSourceResult {
  const sourceType = normalizeNpxSourceType(entry.sourceType);
  const rawSource = entry.source?.trim();

  const branchCheck = validateOptionalNpxBranch(entry.branch);
  if (branchCheck.ok === false) {
    return {
      ok: false,
      error: branchCheck.error,
    };
  }

  const refCheck = validateOptionalNpxRef(entry.ref);
  if (refCheck.ok === false) {
    return {
      ok: false,
      error: refCheck.error,
    };
  }

  let effectiveBranch = refCheck.ref;
  if (effectiveBranch === undefined) {
    effectiveBranch = branchCheck.branch;
  }

  const commitCheck = validateOptionalNpxCommit(entry.commit);
  if (commitCheck.ok === false) {
    return {
      ok: false,
      error: commitCheck.error,
    };
  }

  let normalizedDirectory: string | undefined;
  if (entry.skillPath !== undefined) {
    const dirResult = normalizeNpxSkillRelativeDirectory(entry.skillPath);
    if (dirResult.ok === false) {
      return {
        ok: false,
        error: dirResult.error,
      };
    }
    normalizedDirectory = dirResult.directory;
  }

  if (entry.sourceUrl !== undefined && entry.sourceUrl.trim().length > 0) {
    const urlResult = validateSafeNpxRemoteUrl(entry.sourceUrl);
    if (urlResult.ok === false) {
      return {
        ok: false,
        error: urlResult.error,
      };
    }

    return {
      ok: true,
      sourceType,
      source: rawSource,
      sourceUrl: urlResult.url,
      sourceDirectory: normalizedDirectory,
      sourceBranch: effectiveBranch,
      sourceRef: refCheck.ref,
      sourceCommit: commitCheck.commit,
    };
  }

  if (sourceType === "local") {
    return {
      ok: true,
      sourceType: "local",
      source: rawSource,
      sourceUrl: undefined,
      sourceDirectory: normalizedDirectory,
      sourceBranch: effectiveBranch,
      sourceRef: refCheck.ref,
      sourceCommit: commitCheck.commit,
    };
  }

  if (rawSource !== undefined && rawSource.length > 0) {
    if (rawSource.includes("://") || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(rawSource)) {
      const urlResult = validateSafeNpxRemoteUrl(rawSource);
      if (urlResult.ok === false) {
        return {
          ok: false,
          error: urlResult.error,
        };
      }

      return {
        ok: true,
        sourceType,
        source: rawSource,
        sourceUrl: urlResult.url,
        sourceDirectory: normalizedDirectory,
        sourceBranch: effectiveBranch,
        sourceRef: refCheck.ref,
        sourceCommit: commitCheck.commit,
      };
    }

    const shorthand = normalizeOwnerRepoShorthand(rawSource);
    if (shorthand !== null) {
      if (sourceType === "gitlab") {
        return {
          ok: true,
          sourceType: "gitlab",
          source: shorthand,
          sourceUrl: `${GITLAB_HTTPS_ORIGIN}/${shorthand}`,
          sourceDirectory: normalizedDirectory,
          sourceBranch: effectiveBranch,
          sourceRef: refCheck.ref,
          sourceCommit: commitCheck.commit,
        };
      }

      if (sourceType === "github" || sourceType === "custom") {
        const segmentCount = shorthand.split("/").length;
        if (segmentCount === 2) {
          return {
            ok: true,
            sourceType: "github",
            source: shorthand,
            sourceUrl: `${GITHUB_HTTPS_ORIGIN}/${shorthand}`,
            sourceDirectory: normalizedDirectory,
            sourceBranch: effectiveBranch,
            sourceRef: refCheck.ref,
            sourceCommit: commitCheck.commit,
          };
        }
      }
    }
  }

  return {
    ok: true,
    sourceType,
    source: rawSource,
    sourceUrl: undefined,
    sourceDirectory: normalizedDirectory,
    sourceBranch: effectiveBranch,
    sourceRef: refCheck.ref,
    sourceCommit: commitCheck.commit,
  };
}

/**
 * 校验单条锁文件原始对象的字符串字段，确保不静默吞掉非法类型或过长字符串。
 *
 * @param key - 锁文件条目键名
 * @param rawEntry - 锁文件 `skills[key]` 原始值
 * @returns 结构化校验结果（包含合法字段或精确错误）
 * @throws {never} 本函数不主动抛出异常
 */
function parseSingleNpxLockEntry(
  key: string,
  rawEntry: unknown,
): ParsedNpxLockEntryResult {
  const keyError = validateNpxLockEntryKey(key);
  const normalizedName = normalizeNpxSkillName(key);

  if (keyError !== null) {
    return {
      key,
      valid: false,
      normalizedName,
      entry: {},
      sourceType: "custom",
      error: keyError,
    };
  }

  if (!isPlainObject(rawEntry)) {
    return {
      key,
      valid: false,
      normalizedName,
      entry: {},
      sourceType: "custom",
      error: `Skill lock entry "${key}" must be an object`,
    };
  }

  const parsedEntry: NpxSkillLockEntry = {};
  for (const field of OPTIONAL_ENTRY_STRING_FIELDS) {
    const rawValue = rawEntry[field];
    if (rawValue === undefined) {
      continue;
    }

    if (typeof rawValue !== "string") {
      return {
        key,
        valid: false,
        normalizedName,
        entry: {},
        sourceType: "custom",
        error: `Skill lock entry "${key}" field "${field}" must be a string`,
      };
    }

    if (
      rawValue.length > MAX_METADATA_STRING_LENGTH ||
      CONTROL_CHAR_PATTERN.test(rawValue)
    ) {
      return {
        key,
        valid: false,
        normalizedName,
        entry: {},
        sourceType: "custom",
        error: `Skill lock entry "${key}" field "${field}" contains unsafe or oversized text`,
      };
    }

    parsedEntry[field] = rawValue;
  }

  const computedHashCheck = validateOptionalNpxComputedHash(
    parsedEntry.computedHash,
  );
  if (computedHashCheck.ok === false) {
    return {
      key,
      valid: false,
      normalizedName,
      entry: {},
      sourceType: normalizeNpxSourceType(parsedEntry.sourceType),
      error: computedHashCheck.error,
    };
  }
  if (computedHashCheck.computedHash !== undefined) {
    parsedEntry.computedHash = computedHashCheck.computedHash;
  }

  const resolvedRemote = resolveNpxEntryRemoteSource(parsedEntry);
  if (resolvedRemote.ok === false) {
    return {
      key,
      valid: false,
      normalizedName,
      entry: {},
      sourceType: normalizeNpxSourceType(parsedEntry.sourceType),
      error: resolvedRemote.error,
    };
  }

  return {
    key,
    valid: true,
    normalizedName,
    entry: parsedEntry,
    sourceType: resolvedRemote.sourceType,
    source: resolvedRemote.source,
    sourceUrl: resolvedRemote.sourceUrl,
    sourceDirectory: resolvedRemote.sourceDirectory,
    sourceBranch: resolvedRemote.sourceBranch,
    sourceRef: resolvedRemote.sourceRef,
    sourceCommit: resolvedRemote.sourceCommit,
  };
}

/**
 * 解析并校验 `npx skills` 锁文件 JSON 文本（兼容 v1 / v2 / v3）。
 * 顶层结构非法（畸形 JSON、非对象、不支持的版本号、缺少 `skills` 对象）时整体 fail-closed；
 * 单条条目字段非法时在结果中显式标记 `valid: false` 与错误原因，不静默吞错。
 *
 * @param rawJson - 锁文件原始 JSON 字符串
 * @returns 顶层解析结果与每条条目的校验状态
 * @throws {never} 本函数不主动抛出异常
 */
export function parseNpxSkillLockJson(
  rawJson: string,
): ParseNpxSkillLockJsonResult {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    return {
      ok: false,
      error: "Lockfile content is empty",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      error: MALFORMED_LOCKFILE_JSON_ERROR,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: "Lockfile root must be a JSON object",
    };
  }

  const version = parsed.version;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    !(NPX_SKILL_LOCK_SUPPORTED_VERSIONS as readonly number[]).includes(version)
  ) {
    return {
      ok: false,
      error: "Unsupported lockfile version; expected 1, 2, or 3",
    };
  }

  const rawSkills = parsed.skills;
  if (!isPlainObject(rawSkills)) {
    return {
      ok: false,
      error: "Lockfile must contain a skills object",
    };
  }

  const entries: ParsedNpxLockEntryResult[] = [];
  const sortedKeys = Object.keys(rawSkills).sort((left, right) =>
    left.localeCompare(right),
  );
  for (const key of sortedKeys) {
    entries.push(parseSingleNpxLockEntry(key, rawSkills[key]));
  }

  return {
    ok: true,
    version: version as NpxSkillLockVersion,
    entries,
  };
}

/**
 * 为 `rename` 冲突策略生成不与既有名称集合冲突的合法 kebab-case 新名称。
 *
 * @param baseName - 规范化后的基础 Skill 名称
 * @param existingNamesLower - 已有 Skill 名称的小写集合
 * @returns 保证不冲突且长度不超过 64 字符的新名称
 * @throws {Error} 当基础名称非法或在上限次数内仍无法找到可用后缀时抛出
 */
export function computeRenamedSkillName(
  baseName: string,
  existingNamesLower: ReadonlySet<string>,
): string {
  const normalizedBase = normalizeNpxSkillName(baseName);
  if (normalizedBase.length === 0) {
    throw new Error("Cannot generate renamed skill name from an invalid base name");
  }

  if (!existingNamesLower.has(normalizedBase)) {
    return normalizedBase;
  }

  for (let suffix = 2; suffix <= MAX_RENAME_ATTEMPTS; suffix += 1) {
    const suffixText = `-${suffix}`;
    const maxPrefixLength = MAX_SKILL_NAME_LENGTH - suffixText.length;
    const prefix = normalizedBase
      .slice(0, maxPrefixLength)
      .replace(/-+$/u, "");
    const candidate = `${prefix}${suffixText}`;

    if (
      SKILL_NAME_VALID_PATTERN.test(candidate) &&
      !existingNamesLower.has(candidate)
    ) {
      return candidate;
    }
  }

  throw new Error(`Unable to allocate unique skill name for "${normalizedBase}"`);
}

/**
 * 将 `NpxSkillLockDocument` 确定性序列化为 2 空格缩进的 JSON 文本（含末尾换行）。
 * 按 Skill 键名字典序稳定排列，确保多次导出结果字节级一致。
 *
 * @param document - 待序列化的锁文件文档
 * @returns 规范化 JSON 字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function serializeNpxSkillLockDocument(
  document: NpxSkillLockDocument,
): string {
  const sortedSkills: Record<string, NpxSkillLockEntry> = {};
  const sortedKeys = Object.keys(document.skills).sort((left, right) =>
    left.localeCompare(right),
  );

  for (const key of sortedKeys) {
    sortedSkills[key] = document.skills[key];
  }

  const orderedDocument: NpxSkillLockDocument = {
    version: document.version,
    skills: sortedSkills,
  };

  return `${JSON.stringify(orderedDocument, null, JSON_INDENT_SPACES)}\n`;
}
