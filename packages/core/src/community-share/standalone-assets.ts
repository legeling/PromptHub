import fs from "node:fs";
import path from "node:path";

import type {
  CommunityPackageShareKind,
  CommunityShareLicense,
} from "@prompthub/shared/types";
import {
  containsAdvertisingLink,
  isValidCommunityShareLicense,
} from "@prompthub/shared/utils/community-share-rules";

import { parseSkillMd } from "../skills/skill-frontmatter";
import { parseGitHubRepoForShare } from "./package-share";
import { isTextBufferForSecurityScan } from "./package-share-scanner";

/** 直投本地规则文件在台账中的 `assetId` 前缀。 */
export const STANDALONE_RULE_ASSET_PREFIX = "file:";

/** 直投本地 Skill / Plugin 目录在台账中的 `assetId` 前缀。 */
export const STANDALONE_PACKAGE_ASSET_PREFIX = "path:";

const MAX_STANDALONE_RULE_READ_BYTES = 1024 * 1024;
const PLUGIN_MANIFEST_CANDIDATES = [
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "plugin.json",
  "manifest.json",
] as const;

/** 直投资产读取失败分类。 */
export type StandaloneShareAssetErrorReason =
  | "not_found"
  | "security_blocked"
  | "usage"
  | "io";

/** 直投本地规则文件或本地包目录解析错误（供 CLI 与 Desktop 共享并按各自契约呈现）。 */
export class StandaloneShareAssetError extends Error {
  readonly reason: StandaloneShareAssetErrorReason;
  readonly suggestion?: string;

  constructor(
    reason: StandaloneShareAssetErrorReason,
    message: string,
    options: { suggestion?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = "StandaloneShareAssetError";
    this.reason = reason;
    this.suggestion = options.suggestion;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** 经安全校验的本地独立规则文件结构。 */
export interface StandaloneRuleShareFile {
  assetId: string;
  filePath: string;
  fileName: string;
  content: string;
  targetFormat?: string;
}

/** 经安全校验的本地独立 Skill / Plugin 包目录元数据。 */
export interface StandalonePackageShareTarget {
  kind: CommunityPackageShareKind;
  assetId: string;
  name: string;
  description: string;
  packageDir: string;
  sourceUrl?: string;
  branch?: string;
  subpath?: string;
  defaultTags?: string[];
  defaultAuthor?: string;
  defaultLicense?: CommunityShareLicense;
}

/** 判断台账中的规则 `assetId` 是否为 CLI 直投的本地独立文件路径。 */
export function isStandaloneRuleAssetId(assetId: string): boolean {
  return (
    assetId.startsWith(STANDALONE_RULE_ASSET_PREFIX) &&
    assetId.length > STANDALONE_RULE_ASSET_PREFIX.length
  );
}

/** 从 `file:<absPath>` 形式的 `assetId` 中提取本地规则文件路径。 */
export function parseStandaloneRuleAssetPath(assetId: string): string | null {
  if (!isStandaloneRuleAssetId(assetId)) {
    return null;
  }
  const rawPath = assetId.slice(STANDALONE_RULE_ASSET_PREFIX.length).trim();
  return rawPath.length > 0 ? rawPath : null;
}

/** 判断台账中的包 `assetId` 是否为 CLI 直投的本地独立目录路径。 */
export function isStandalonePackageAssetId(assetId: string): boolean {
  return (
    assetId.startsWith(STANDALONE_PACKAGE_ASSET_PREFIX) &&
    assetId.length > STANDALONE_PACKAGE_ASSET_PREFIX.length
  );
}

/** 从 `path:<absDir>` 形式的 `assetId` 中提取本地包目录路径。 */
export function parseStandalonePackageAssetPath(assetId: string): string | null {
  if (!isStandalonePackageAssetId(assetId)) {
    return null;
  }
  const rawPath = assetId.slice(STANDALONE_PACKAGE_ASSET_PREFIX.length).trim();
  return rawPath.length > 0 ? rawPath : null;
}

function lstatSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new StandaloneShareAssetError("io", `无法访问路径: ${targetPath}`, {
      cause: error,
    });
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function inferRuleTargetFormat(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".mdc") || lower === ".cursorrules") {
    return "cursor";
  }
  if (lower === "claude.md") {
    return "claude";
  }
  if (lower === "agents.md") {
    return "agents";
  }
  if (lower === "gemini.md") {
    return "gemini";
  }
  if (lower === ".windsurfrules") {
    return "windsurf";
  }
  return undefined;
}

function extractGitHubUrlFromRecord(
  record: Record<string, unknown>,
): string | undefined {
  const candidates: Array<string | undefined> = [
    asNonEmptyString(record.repository),
    asNonEmptyString(record.sourceUrl),
    asNonEmptyString(record.source),
  ];
  if (
    typeof record.repository === "object" &&
    record.repository !== null &&
    !Array.isArray(record.repository)
  ) {
    candidates.push(
      asNonEmptyString((record.repository as Record<string, unknown>).url),
    );
  }
  if (
    typeof record.metadata === "object" &&
    record.metadata !== null &&
    !Array.isArray(record.metadata)
  ) {
    const meta = record.metadata as Record<string, unknown>;
    candidates.push(
      asNonEmptyString(meta.repository),
      asNonEmptyString(meta.source),
      asNonEmptyString(meta.repo),
    );
  }
  for (const candidate of candidates) {
    if (candidate && parseGitHubRepoForShare(candidate) !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

function sanitizeStandaloneAutoDescription(
  rawDescription: string | null | undefined,
): string {
  const trimmed = rawDescription?.trim() ?? "";
  if (trimmed.length === 0) {
    return "";
  }
  if (
    /^installed from\s+/iu.test(trimmed) ||
    containsAdvertisingLink(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

/**
 * 安全读取本地独立规则文件（供 CLI 直投及 CLI/Desktop 跨端更新复用）：
 * 拒绝符号链接、非普通文件、超过 1 MiB 文件及二进制内容。
 *
 * @param rawFilePath - 规则文件路径
 * @returns 经校验的规则文件正文、文件名、推断格式与规范 `file:<absPath>` 标识
 * @throws {StandaloneShareAssetError} 当文件不存在、类型不符或触发安全拦截时抛出异常
 */
export function readStandaloneRuleShareFile(
  rawFilePath: string,
): StandaloneRuleShareFile {
  const resolvedPath = path.resolve(rawFilePath);
  const stat = lstatSafe(resolvedPath);
  if (stat === null) {
    throw new StandaloneShareAssetError(
      "not_found",
      `规则文件不存在: ${rawFilePath}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new StandaloneShareAssetError(
      "security_blocked",
      `拒绝分享符号链接规则文件: ${rawFilePath}`,
      { suggestion: "请传入真实普通规则文件路径，或复制内容后再分享" },
    );
  }
  if (!stat.isFile()) {
    throw new StandaloneShareAssetError(
      "usage",
      `规则路径必须是普通文件: ${rawFilePath}`,
    );
  }
  if (stat.size > MAX_STANDALONE_RULE_READ_BYTES) {
    throw new StandaloneShareAssetError(
      "security_blocked",
      `规则文件体积过大（${stat.size} 字节），超过社区分享纯文本上限（100KB）`,
      { suggestion: "请精简规则正文至 100KB 以内后再分享" },
    );
  }
  const bytes = new Uint8Array(fs.readFileSync(resolvedPath));
  if (!isTextBufferForSecurityScan(bytes)) {
    throw new StandaloneShareAssetError(
      "security_blocked",
      `规则文件包含二进制字节（非 UTF-8 文本），拒绝分享: ${rawFilePath}`,
      { suggestion: "请传入纯文本 .md / .mdc 规则文件" },
    );
  }
  const fileName = path.basename(resolvedPath);
  return {
    assetId: `${STANDALONE_RULE_ASSET_PREFIX}${resolvedPath}`,
    filePath: resolvedPath,
    fileName,
    content: Buffer.from(bytes).toString("utf8"),
    targetFormat: inferRuleTargetFormat(fileName),
  };
}

/**
 * 安全读取本地独立 Skill 目录元信息（供 CLI 直投及 CLI/Desktop 跨端更新复用）。
 *
 * @param rawDirPath - 本地 Skill 根目录路径
 * @returns 经校验的包目录元数据与规范 `path:<absDir>` 标识
 * @throws {StandaloneShareAssetError} 当目录不存在、为符号链接或非目录时抛出异常
 */
export function readStandaloneSkillShareDirectory(
  rawDirPath: string,
): StandalonePackageShareTarget {
  const resolvedDir = path.resolve(rawDirPath);
  const stat = lstatSafe(resolvedDir);
  if (stat === null) {
    throw new StandaloneShareAssetError(
      "not_found",
      `Skill 目录不存在: ${rawDirPath}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new StandaloneShareAssetError(
      "security_blocked",
      `拒绝分享符号链接目录: ${rawDirPath}`,
      { suggestion: "请传入真实的本地 Skill 根目录路径（禁止软链）" },
    );
  }
  if (!stat.isDirectory()) {
    throw new StandaloneShareAssetError(
      "usage",
      `Skill 路径必须是目录: ${rawDirPath}`,
    );
  }

  let name = path.basename(resolvedDir);
  let description = "";
  let defaultTags: string[] | undefined;
  let defaultAuthor: string | undefined;
  let defaultLicense: CommunityShareLicense | undefined;
  let sourceUrl: string | undefined;

  const skillMdPath = path.join(resolvedDir, "SKILL.md");
  const skillMdStat = lstatSafe(skillMdPath);
  if (
    skillMdStat !== null &&
    !skillMdStat.isSymbolicLink() &&
    skillMdStat.isFile()
  ) {
    const parsed = parseSkillMd(fs.readFileSync(skillMdPath, "utf8"));
    if (parsed !== null) {
      if (parsed.frontmatter.name.trim().length > 0) {
        name = parsed.frontmatter.name.trim();
      }
      description = sanitizeStandaloneAutoDescription(
        parsed.frontmatter.description,
      );
      defaultTags = parsed.frontmatter.tags;
      defaultAuthor = asNonEmptyString(parsed.frontmatter.author);
      if (
        parsed.frontmatter.license &&
        isValidCommunityShareLicense(parsed.frontmatter.license.trim())
      ) {
        defaultLicense = parsed.frontmatter.license.trim() as CommunityShareLicense;
      }
      sourceUrl = extractGitHubUrlFromRecord(parsed.rawFrontmatter);
    }
  }

  return {
    kind: "skill",
    assetId: `${STANDALONE_PACKAGE_ASSET_PREFIX}${resolvedDir}`,
    name,
    description,
    packageDir: resolvedDir,
    sourceUrl,
    defaultTags,
    defaultAuthor,
    defaultLicense,
  };
}

/**
 * 安全读取本地独立 Plugin 目录元信息（供 CLI 直投及 CLI/Desktop 跨端更新复用）。
 *
 * @param rawDirPath - 本地 Plugin 根目录路径
 * @returns 经校验的包目录元数据与规范 `path:<absDir>` 标识
 * @throws {StandaloneShareAssetError} 当目录不存在、为符号链接或非目录时抛出异常
 */
export function readStandalonePluginShareDirectory(
  rawDirPath: string,
): StandalonePackageShareTarget {
  const resolvedDir = path.resolve(rawDirPath);
  const stat = lstatSafe(resolvedDir);
  if (stat === null) {
    throw new StandaloneShareAssetError(
      "not_found",
      `Plugin 目录不存在: ${rawDirPath}`,
    );
  }
  if (stat.isSymbolicLink()) {
    throw new StandaloneShareAssetError(
      "security_blocked",
      `拒绝分享符号链接目录: ${rawDirPath}`,
      { suggestion: "请传入真实的本地 Plugin 根目录路径（禁止软链）" },
    );
  }
  if (!stat.isDirectory()) {
    throw new StandaloneShareAssetError(
      "usage",
      `Plugin 路径必须是目录: ${rawDirPath}`,
    );
  }

  let name = path.basename(resolvedDir);
  let description = "";
  let defaultTags: string[] | undefined;
  let defaultAuthor: string | undefined;
  let defaultLicense: CommunityShareLicense | undefined;
  let sourceUrl: string | undefined;

  for (const relativeManifest of PLUGIN_MANIFEST_CANDIDATES) {
    const manifestPath = path.join(resolvedDir, relativeManifest);
    const manifestStat = lstatSafe(manifestPath);
    if (
      manifestStat === null ||
      manifestStat.isSymbolicLink() ||
      !manifestStat.isFile()
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(manifestPath, "utf8"),
      ) as Record<string, unknown>;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        name =
          asNonEmptyString(parsed.displayName) ??
          asNonEmptyString(parsed.name) ??
          name;
        description = sanitizeStandaloneAutoDescription(
          asNonEmptyString(parsed.description),
        );
        const rawTags = Array.isArray(parsed.tags)
          ? parsed.tags
          : Array.isArray(parsed.keywords)
            ? parsed.keywords
            : undefined;
        if (rawTags) {
          const normalizedTags = rawTags
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean);
          if (normalizedTags.length > 0) {
            defaultTags = normalizedTags;
          }
        }
        if (typeof parsed.author === "string") {
          defaultAuthor = asNonEmptyString(parsed.author);
        } else if (
          typeof parsed.author === "object" &&
          parsed.author !== null &&
          !Array.isArray(parsed.author)
        ) {
          defaultAuthor = asNonEmptyString(
            (parsed.author as Record<string, unknown>).name,
          );
        }
        const rawLicense = asNonEmptyString(parsed.license);
        if (rawLicense && isValidCommunityShareLicense(rawLicense)) {
          defaultLicense = rawLicense as CommunityShareLicense;
        }
        sourceUrl = extractGitHubUrlFromRecord(parsed);
      }
    } catch {
      // Malformed JSON will be reported cleanly by inspectPackageDirectoryForShare.
    }
    break;
  }

  return {
    kind: "plugin",
    assetId: `${STANDALONE_PACKAGE_ASSET_PREFIX}${resolvedDir}`,
    name,
    description,
    packageDir: resolvedDir,
    sourceUrl,
    defaultTags,
    defaultAuthor,
    defaultLicense,
  };
}

/**
 * 按类型读取本地独立 Skill / Plugin 目录元信息（供 Desktop 与 CLI 跨端复用）。
 *
 * @param kind - `"skill"` 或 `"plugin"`
 * @param rawDirPath - 本地包目录路径
 * @returns 经校验的包目录元数据
 */
export function readStandalonePackageShareDirectory(
  kind: CommunityPackageShareKind,
  rawDirPath: string,
): StandalonePackageShareTarget {
  return kind === "skill"
    ? readStandaloneSkillShareDirectory(rawDirPath)
    : readStandalonePluginShareDirectory(rawDirPath);
}
