import fs from "node:fs";
import path from "node:path";

import type {
  CommunityPackageShareKind,
  PackageShareCheckItem,
  PackageShareGitHubInfo,
} from "@prompthub/shared/types";
import { createSkillPackageIgnoreMatcher } from "@prompthub/shared/utils/skill-package-policy";

const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".prompthub",
  "node_modules",
  ".DS_Store",
]);

const FORBIDDEN_SECRET_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^id_(?:rsa|ed25519|ecdsa)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /^(?:credentials|secrets)\.json$/i,
];

/** 轨道 A 包目录单次读取后的内存文件快照（消除预检与打包间的 TOCTOU）。 */
export interface CollectedPackageFile {
  relativePath: string;
  sizeBytes: number;
  bytes: Uint8Array;
}

/** 轨道 A 包扫描允许的默认体积硬上限（50 MiB），在 `lstat` 阶段即拦防 OOM。 */
export const MAX_PACKAGE_SCAN_BYTES = 50 * 1024 * 1024;

/** 轨道 A 包目录递归扫描汇总。 */
export interface PackageDirectoryScanResult {
  files: CollectedPackageFile[];
  symlinkPaths: string[];
  hardlinkPaths: string[];
  forbiddenSecretFiles: string[];
  totalBytes: number;
  sizeLimitExceeded: boolean;
}

/**
 * 判断内存字节缓冲区是否属于可扫描的纯文本文件（扫描前 8KB 不含 NUL 字节即视为文本，
 * 覆盖无扩展名脚本与任意体积文本文件，防止大文件或无后缀文件绕过秘密扫描）。
 *
 * @param bytes - 文件原始字节
 * @returns 是否应按 UTF-8 文本执行安全扫描
 * @throws {Error} 本函数不主动抛出异常
 */
export function isTextBufferForSecurityScan(bytes: Uint8Array): boolean {
  const sampleLimit = Math.min(bytes.byteLength, 8192);
  for (let index = 0; index < sampleLimit; index += 1) {
    if (bytes[index] === 0x00) {
      return false;
    }
  }
  return true;
}

function decodeUrlPathSegmentSafe(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function normalizeOptionalSubpath(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const cleaned = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "");
  if (cleaned.length === 0 || cleaned === ".") {
    return undefined;
  }
  return cleaned;
}

function extractSubpathAfterKnownBranch(
  refAndPathSegments: readonly string[],
  branch: string,
): string | undefined {
  const normalizedBranch = branch.replace(/^\/+|\/+$/g, "");
  if (normalizedBranch.length === 0 || refAndPathSegments.length === 0) {
    return undefined;
  }

  const firstDecoded = decodeUrlPathSegmentSafe(refAndPathSegments[0]);
  if (firstDecoded === normalizedBranch) {
    return normalizeOptionalSubpath(
      refAndPathSegments.slice(1).map(decodeUrlPathSegmentSafe).join("/"),
    );
  }

  const branchParts = normalizedBranch
    .split("/")
    .filter((part) => part.length > 0);
  if (
    branchParts.length === 0 ||
    refAndPathSegments.length < branchParts.length
  ) {
    return undefined;
  }
  for (let index = 0; index < branchParts.length; index += 1) {
    const rawSegment = refAndPathSegments[index];
    const decodedSegment = decodeUrlPathSegmentSafe(rawSegment);
    if (
      rawSegment !== branchParts[index] &&
      decodedSegment !== branchParts[index]
    ) {
      return undefined;
    }
  }
  if (refAndPathSegments.length === branchParts.length) {
    return undefined;
  }
  return normalizeOptionalSubpath(
    refAndPathSegments
      .slice(branchParts.length)
      .map(decodeUrlPathSegmentSafe)
      .join("/"),
  );
}

/**
 * 从 GitHub HTTPS 或 SSH 地址解析仓库所有者、仓库名与可选分支/子路径。
 *
 * @param sourceUrl - 资产记录的来源 URL
 * @param branchOverride - 可选分支名覆盖
 * @param subpathOverride - 可选子目录覆盖
 * @returns 解析出的 GitHub 仓库信息；非 GitHub 地址返回 `undefined`
 * @throws {Error} 本函数不主动抛出异常
 */
export function parseGitHubRepoForShare(
  sourceUrl?: string,
  branchOverride?: string,
  subpathOverride?: string,
): PackageShareGitHubInfo | undefined {
  if (typeof sourceUrl !== "string" || sourceUrl.trim().length === 0) {
    return undefined;
  }
  const trimmed = sourceUrl.trim();
  const normalizedBranchOverride =
    typeof branchOverride === "string" && branchOverride.trim().length > 0
      ? branchOverride.trim()
      : undefined;
  const normalizedSubpathOverride = normalizeOptionalSubpath(subpathOverride);

  const sshMatch = /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(
    trimmed,
  );
  if (sshMatch !== null) {
    const owner = sshMatch[1];
    const repo = sshMatch[2];
    const repoUrl = `https://github.com/${owner}/${repo}`;
    return {
      repoUrl,
      owner,
      repo,
      branch: normalizedBranchOverride,
      subpath: normalizedSubpathOverride,
      settingsUrl: repoUrl,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "github.com"
  ) {
    return undefined;
  }

  const segments = parsed.pathname
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .split("/");
  if (segments.length < 2) {
    return undefined;
  }
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, "");
  if (owner.length === 0 || repo.length === 0) {
    return undefined;
  }

  let branch = normalizedBranchOverride;
  let subpath = normalizedSubpathOverride;
  if (segments.length >= 4 && (segments[2] === "tree" || segments[2] === "blob")) {
    const refAndPathSegments = segments.slice(3);
    if (branch === undefined) {
      branch = decodeUrlPathSegmentSafe(refAndPathSegments[0]);
      if (subpath === undefined && refAndPathSegments.length > 1) {
        subpath = normalizeOptionalSubpath(
          refAndPathSegments.slice(1).map(decodeUrlPathSegmentSafe).join("/"),
        );
      }
    } else if (subpath === undefined) {
      subpath = extractSubpathAfterKnownBranch(refAndPathSegments, branch);
    }
  }

  const repoUrl = `https://github.com/${owner}/${repo}`;
  return {
    repoUrl,
    owner,
    repo,
    branch,
    subpath,
    settingsUrl: repoUrl,
  };
}

/**
 * 递归扫描包目录并一次性读入所有常规文件字节到内存：
 * 拒绝符号链接、硬链接（`nlink > 1`）与目录越界，标记禁止包含的密钥文件名，并遵守 `.prompthubignore`。
 *
 * @param packageDir - 包根目录绝对路径
 * @returns 已加载字节集的文件列表、符号链接/硬链接/敏感文件列表与总字节数
 * @throws {Error} 当目录不存在或非普通目录时抛出异常
 */
export function scanPackageDirectoryFiles(
  packageDir: string,
  maxTotalBytes: number = MAX_PACKAGE_SCAN_BYTES,
): PackageDirectoryScanResult {
  const root = path.resolve(packageDir);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Package root must be a regular directory, not a symlink");
  }

  let ignoreContent = "";
  const ignoreFile = path.join(root, ".prompthubignore");
  if (fs.existsSync(ignoreFile) && !fs.lstatSync(ignoreFile).isSymbolicLink()) {
    ignoreContent = fs.readFileSync(ignoreFile, "utf8");
  }
  const isIgnored = createSkillPackageIgnoreMatcher(ignoreContent);

  const files: CollectedPackageFile[] = [];
  const symlinkPaths: string[] = [];
  const hardlinkPaths: string[] = [];
  const forbiddenSecretFiles: string[] = [];
  let totalBytes = 0;
  let sizeLimitExceeded = false;

  const walk = (currentDir: string): void => {
    if (sizeLimitExceeded) {
      return;
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (sizeLimitExceeded) {
        return;
      }
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) {
        continue;
      }
      const absolutePath = path.join(currentDir, entry.name);
      const relativePosix = path
        .relative(root, absolutePath)
        .split(path.sep)
        .join("/");
      if (relativePosix.startsWith("..") || path.isAbsolute(relativePosix)) {
        symlinkPaths.push(relativePosix);
        continue;
      }
      const stat = fs.lstatSync(absolutePath);
      if (stat.isSymbolicLink()) {
        symlinkPaths.push(relativePosix);
        continue;
      }
      if (stat.isFile()) {
        if (stat.nlink > 1) {
          hardlinkPaths.push(relativePosix);
          continue;
        }
        for (const forbiddenPattern of FORBIDDEN_SECRET_FILENAME_PATTERNS) {
          if (forbiddenPattern.test(entry.name)) {
            forbiddenSecretFiles.push(relativePosix);
          }
        }
      }
      if (isIgnored(relativePosix)) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(absolutePath);
      } else if (stat.isFile()) {
        if (stat.size > maxTotalBytes || totalBytes + stat.size > maxTotalBytes) {
          totalBytes += stat.size;
          sizeLimitExceeded = true;
          return;
        }
        const bytes = new Uint8Array(fs.readFileSync(absolutePath));
        files.push({
          relativePath: relativePosix,
          sizeBytes: bytes.byteLength,
          bytes,
        });
        totalBytes += bytes.byteLength;
      }
    }
  };

  walk(root);
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return {
    files,
    symlinkPaths,
    hardlinkPaths,
    forbiddenSecretFiles,
    totalBytes,
    sizeLimitExceeded,
  };
}

/**
 * 基于已读入内存的文件字节校验 Skill 或 Plugin 包清单是否符合社区规范。
 *
 * @param kind - `skill` 或 `plugin`
 * @param root - 包根目录
 * @param files - 已加载字节的文件列表
 * @returns 单项预检结果
 * @throws {Error} 本函数不主动抛出异常
 */
export function checkPackageManifest(
  kind: CommunityPackageShareKind,
  root: string,
  files: CollectedPackageFile[],
): PackageShareCheckItem {
  if (kind === "skill") {
    const skillMd = files.find((item) => item.relativePath === "SKILL.md");
    if (skillMd === undefined) {
      return {
        id: "manifest",
        title: "清单规范校验",
        status: "error",
        message: "缺少必需的 SKILL.md 入口文件",
        suggestion: "请在 Skill 根目录补充包含 YAML frontmatter 的 SKILL.md",
      };
    }
    const content = Buffer.from(skillMd.bytes).toString("utf8");
    const hasFrontmatter =
      content.startsWith("---\n") || content.startsWith("---\r\n");
    if (!hasFrontmatter || !/\bname\s*:/i.test(content)) {
      return {
        id: "manifest",
        title: "清单规范校验",
        status: "warning",
        message: "SKILL.md 缺少标准 YAML frontmatter（建议补充 name 与 description）",
        suggestion: "在 SKILL.md 顶部添加 ---\\nname: ...\\ndescription: ...\\n---",
      };
    }
    return {
      id: "manifest",
      title: "清单规范校验",
      status: "pass",
      message: "已检测到有效的 SKILL.md 与 frontmatter 声明",
    };
  }

  const candidatePaths = [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "plugin.json",
    "manifest.json",
  ];
  let foundManifest: CollectedPackageFile | undefined;
  for (const candidate of candidatePaths) {
    const match = files.find((item) => item.relativePath === candidate);
    if (match !== undefined) {
      foundManifest = match;
      break;
    }
  }
  if (foundManifest === undefined) {
    return {
      id: "manifest",
      title: "清单规范校验",
      status: "error",
      message: `缺少合法 Plugin 清单文件（需位于 ${candidatePaths.join(" 或 ")}）`,
      suggestion: "请补充合法 JSON 格式的 Plugin 清单并包含 name 字段",
    };
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(foundManifest.bytes).toString("utf8"),
    ) as Record<string, unknown>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.name !== "string" ||
      parsed.name.trim().length === 0
    ) {
      return {
        id: "manifest",
        title: "清单规范校验",
        status: "error",
        message: `Plugin 清单 ${foundManifest.relativePath} 缺少有效的 name 字段`,
      };
    }
  } catch {
    return {
      id: "manifest",
      title: "清单规范校验",
      status: "error",
      message: `Plugin 清单 ${foundManifest.relativePath} 不是合法的 JSON 文件`,
    };
  }
  return {
    id: "manifest",
    title: "清单规范校验",
    status: "pass",
    message: `已通过 ${foundManifest.relativePath} 结构校验（根目录 ${path.basename(root)}）`,
  };
}
