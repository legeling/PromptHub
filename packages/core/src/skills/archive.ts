import * as fs from "fs/promises";
import path from "path";
import { unzipSync, type UnzipFileInfo } from "fflate";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";
import {
  MAX_REMOTE_SKILL_ARCHIVE_DEPTH,
  MAX_REMOTE_SKILL_ARCHIVE_FILE_BYTES,
  MAX_REMOTE_SKILL_ARCHIVE_FILES,
  MAX_REMOTE_SKILL_ARCHIVE_TOTAL_BYTES,
  MAX_SKILL_PACKAGE_PATH_LENGTH,
} from "@prompthub/shared/constants/skill-package";

export interface SkillArchiveExtractLimits {
  maxDepth: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxPathLength: number;
}

const DEFAULT_ARCHIVE_LIMITS: Readonly<SkillArchiveExtractLimits> =
  Object.freeze({
    maxDepth: MAX_REMOTE_SKILL_ARCHIVE_DEPTH,
    maxFiles: MAX_REMOTE_SKILL_ARCHIVE_FILES,
    maxFileBytes: MAX_REMOTE_SKILL_ARCHIVE_FILE_BYTES,
    maxTotalBytes: MAX_REMOTE_SKILL_ARCHIVE_TOTAL_BYTES,
    maxPathLength: MAX_SKILL_PACKAGE_PATH_LENGTH,
  });

function resolveArchiveLimits(
  overrides?: Partial<SkillArchiveExtractLimits>,
): SkillArchiveExtractLimits {
  if (!overrides) {
    return DEFAULT_ARCHIVE_LIMITS;
  }

  return {
    maxDepth: overrides.maxDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDepth,
    maxFiles: overrides.maxFiles ?? DEFAULT_ARCHIVE_LIMITS.maxFiles,
    maxFileBytes: overrides.maxFileBytes ?? DEFAULT_ARCHIVE_LIMITS.maxFileBytes,
    maxTotalBytes:
      overrides.maxTotalBytes ?? DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
    maxPathLength:
      overrides.maxPathLength ?? DEFAULT_ARCHIVE_LIMITS.maxPathLength,
  };
}

function isPathWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

type ArchiveBudget = { fileCount: number; totalBytes: number };

function normalizeArchiveFilePath(
  rawPath: string,
  limits: SkillArchiveExtractLimits,
  checkDepth = true,
): string | null {
  const normalized = rawPath.replace(/\\/g, "/");
  const directory = normalized.endsWith("/");
  const relativePath = normalized.replace(/\/+$/g, "");
  const parts = relativePath.split("/");
  if (
    !relativePath ||
    relativePath.length > limits.maxPathLength ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[a-z]:\//i.test(normalized) ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(
      "Path traversal detected: zip entry is outside package directory",
    );
  }
  if (checkDepth && parts.length > limits.maxDepth + 1) {
    throw new Error("Skill package directory depth limit exceeded");
  }
  if (directory || shouldIgnoreSkillDirectoryEntry(relativePath)) {
    return null;
  }
  return relativePath;
}

function consumeArchiveBudget(
  budget: ArchiveBudget,
  fileSize: number,
  limits: SkillArchiveExtractLimits,
): void {
  budget.fileCount += 1;
  if (budget.fileCount > limits.maxFiles) {
    throw new Error("Skill package contains too many files");
  }
  if (fileSize > limits.maxFileBytes) {
    throw new Error("Skill package file size limit exceeded");
  }
  budget.totalBytes += fileSize;
  if (budget.totalBytes > limits.maxTotalBytes) {
    throw new Error("Skill package total size limit exceeded");
  }
}

function createArchiveFilter(
  paths: Map<string, string>,
  limits: SkillArchiveExtractLimits,
  repositoryDirectory?: string,
  roots = new Set<string>(),
) {
  const budget: ArchiveBudget = {
    fileCount: 0,
    totalBytes: 0,
  };
  const identities = new Set<string>();
  return (file: UnzipFileInfo): boolean => {
    const relativePath = normalizeArchiveFilePath(
      file.name,
      limits,
      repositoryDirectory === undefined,
    );
    if (!relativePath) {
      return false;
    }
    if (repositoryDirectory !== undefined) {
      const root = relativePath.split("/")[0];
      roots.add(root);
      let prefix = `${root}/`;
      if (repositoryDirectory) {
        prefix = `${root}/${repositoryDirectory}/`;
      }
      if (!relativePath.startsWith(prefix)) {
        return false;
      }
      if (!normalizeArchiveFilePath(relativePath.slice(prefix.length), limits)) {
        return false;
      }
    }
    const identity = relativePath.toLowerCase();
    if (identities.has(identity)) {
      throw new Error(`Skill package contains duplicate path: ${relativePath}`);
    }
    identities.add(identity);
    consumeArchiveBudget(budget, file.originalSize, limits);
    paths.set(file.name, relativePath);
    return true;
  };
}

async function writeExtractedFile(
  extractDir: string,
  relativePath: string,
  content: Uint8Array,
): Promise<void> {
  const targetPath = path.resolve(extractDir, relativePath);
  if (!isPathWithin(extractDir, targetPath)) {
    throw new Error(
      "Path traversal detected: zip entry is outside package directory",
    );
  }
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content);
}

/** Expand a bounded archive without trusting compressed or central-directory size. */
export async function extractSkillZipArchive(
  archiveBytes: Uint8Array,
  extractDir: string,
  options: {
    repositoryDirectory?: string;
    limits?: Partial<SkillArchiveExtractLimits>;
  } = {},
): Promise<void> {
  const limits = resolveArchiveLimits(options.limits);
  const directory = options.repositoryDirectory;
  if (directory !== undefined && directory !== "") {
    normalizeArchiveFilePath(`${directory}/SKILL.md`, limits);
  }
  const paths = new Map<string, string>();
  const roots = new Set<string>();
  const files = unzipSync(archiveBytes, {
    filter: createArchiveFilter(paths, limits, directory, roots),
  });
  if (directory !== undefined && roots.size !== 1) {
    throw new Error("Git archive must contain one repository root directory");
  }
  const actualBudget: ArchiveBudget = {
    fileCount: 0,
    totalBytes: 0,
  };
  await fs.mkdir(extractDir, { recursive: true });
  for (const [rawPath, content] of Object.entries(files)) {
    const relativePath = paths.get(rawPath);
    if (!relativePath) {
      throw new Error("Skill package archive entry was not validated");
    }
    consumeArchiveBudget(actualBudget, content.byteLength, limits);
    await writeExtractedFile(extractDir, relativePath, content);
  }
}
