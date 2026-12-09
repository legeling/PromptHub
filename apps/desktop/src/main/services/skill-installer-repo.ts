/**
 * Local repository storage layer for skill files.
 *
 * Handles all file-system CRUD for managed skill repos: reading, writing,
 * listing, deleting, and atomic replacement of repo contents.
 */
import * as fs from "fs/promises";
import * as path from "path";
import {
  ensureGitExcludeForTargetPath,
  removeGitExcludeForTargetPath,
} from "@prompthub/core";
import {
  decodeSkillFileSnapshot,
  validateSkillFileSnapshots,
} from "@prompthub/shared/utils/skill-file-snapshot";
import type {
  Skill,
  SkillFileSnapshot,
  SkillLocalFileBufferEntry,
  SkillLocalFileEntry,
  SkillLocalFileTreeEntry,
  SkillLocalPathStatus,
} from "@prompthub/shared/types";
import {
  MAX_SKILL_PACKAGE_DEPTH,
  MAX_SKILL_PACKAGE_ENTRIES,
  MAX_SKILL_PACKAGE_FILES,
} from "@prompthub/shared/constants/skill-package";
import {
  resolveProjectSkillDistributionMode,
  type ProjectSkillDistributionFallback,
} from "./trae-codebuddy-platform-helpers";
export {
  resolveProjectSkillDistributionMode,
  type ProjectSkillDistributionFallback,
} from "./trae-codebuddy-platform-helpers";
import {
  computeStableTextHash,
  shouldIgnoreSkillDirectoryEntry,
} from "@prompthub/shared/utils/skill-identity";
import {
  fileExists,
  getErrorCode,
  getSkillsDirAccessor,
  initSkillsDir,
  isPathWithin,
  normalizeExistingPath,
  resolveRepoBasePath,
  resolveRepoTargetPath,
  validateRelativePath,
  validateSkillName,
} from "./skill-installer-internal";

export interface CopyRepoByPathToDirectoryOptions {
  ifExists?: "overwrite" | "skip" | "error";
  mode?: "copy" | "symlink";
  manageGitExclude?: boolean;
  /** 可选目标平台 ID（如 `"trae"` / `"trae-cn"`），用于识别 `copy-only` 分发约束。 */
  platformId?: string;
  /** 当 `copy-only` 平台强制将软链请求回退为复制模式时触发回调。 */
  onFallback?: (info: ProjectSkillDistributionFallback) => void;
}

// ==================== Constants ====================

/** Maximum file size (1 MB) for reading text content */
const MAX_FILE_SIZE_BYTES = 1_048_576;
/** Maximum file size (5 MB) for inline resource preview data */
const MAX_PREVIEW_FILE_SIZE_BYTES = 5 * 1_048_576;

/**
 * Text file extensions recognized for content reading (all lowercase).
 */
const TEXT_EXTENSIONS = new Set([
  ".md",
  ".py",
  ".js",
  ".ts",
  ".json",
  ".yaml",
  ".yml",
  ".txt",
  ".sh",
  ".toml",
  ".cfg",
  ".ini",
  ".css",
  ".html",
  ".xml",
  ".sql",
  ".r",
  ".jl",
  ".lua",
  ".rb",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rs",
]);

const PREVIEW_MIME_TYPES = new Map<
  string,
  { mimeType: string; previewKind: "image" | "audio" | "video" | "pdf" }
>([
  [".svg", { mimeType: "image/svg+xml", previewKind: "image" }],
  [".png", { mimeType: "image/png", previewKind: "image" }],
  [".jpg", { mimeType: "image/jpeg", previewKind: "image" }],
  [".jpeg", { mimeType: "image/jpeg", previewKind: "image" }],
  [".gif", { mimeType: "image/gif", previewKind: "image" }],
  [".webp", { mimeType: "image/webp", previewKind: "image" }],
  [".avif", { mimeType: "image/avif", previewKind: "image" }],
  [".bmp", { mimeType: "image/bmp", previewKind: "image" }],
  [".ico", { mimeType: "image/x-icon", previewKind: "image" }],
  [".mp3", { mimeType: "audio/mpeg", previewKind: "audio" }],
  [".wav", { mimeType: "audio/wav", previewKind: "audio" }],
  [".ogg", { mimeType: "audio/ogg", previewKind: "audio" }],
  [".m4a", { mimeType: "audio/mp4", previewKind: "audio" }],
  [".flac", { mimeType: "audio/flac", previewKind: "audio" }],
  [".mp4", { mimeType: "video/mp4", previewKind: "video" }],
  [".webm", { mimeType: "video/webm", previewKind: "video" }],
  [".ogv", { mimeType: "video/ogg", previewKind: "video" }],
  [".mov", { mimeType: "video/quicktime", previewKind: "video" }],
  [".pdf", { mimeType: "application/pdf", previewKind: "pdf" }],
]);

const INTERNAL_REPO_DIRS = new Set([
  ".git",
  ".prompthub",
  ".canonical-bundle-hash",
]);

interface SkillVariantSourceMetadata {
  logicalName: string;
  variantKey: string;
  sourceType: string;
  sourceId?: string;
  sourceUrl?: string;
  sourceLabel?: string;
  branch?: string;
  directory?: string;
  directoryFingerprint?: string;
}

interface SkillVariantMetadata {
  logicalName: string;
  variantKey: string;
  repoMode: "copy" | "symlink";
  createdAt: number;
  updatedAt: number;
}

const MANAGED_REPO_DIRNAME = "repo";
const INTERNAL_METADATA_DIRNAME = ".prompthub";
const SOURCE_METADATA_FILE = "source.json";
const VARIANT_METADATA_FILE = "variant.json";

function normalizeRepoRelativePath(relativePath: string): string {
  return relativePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/");
}

function normalizeRepoBaseDirectory(absolutePath: string): string {
  return /[\\/]SKILL\.md$/i.test(absolutePath)
    ? path.dirname(absolutePath)
    : absolutePath;
}

function normalizeLogicalSkillName(value?: string | null): string {
  const trimmed = (value ?? "").trim().toLowerCase();
  const normalized = trimmed
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "skill";
}

function normalizeVariantLabel(value?: string | null): string {
  if (!value) {
    return "local";
  }
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "local";
}

function buildVariantKeyFromSkill(
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
  suffixLength = 8,
): string {
  if (skill.variant_key?.trim()) {
    return skill.variant_key.trim();
  }

  const logicalName = normalizeLogicalSkillName(skill.name || skill.id);
  const stableSuffix = computeStableTextHash(
    skill.source_id?.trim() || skill.id.trim(),
  ).slice(0, suffixLength);
  return `${logicalName}--${stableSuffix}`;
}

function getLegacyManagedContainerPath(skillId: string): string {
  const normalizedSkillId = skillId.trim();
  if (!normalizedSkillId) {
    throw new Error("Skill id cannot be empty");
  }
  if (normalizedSkillId.includes("/") || normalizedSkillId.includes("\\")) {
    throw new Error("Skill id must not contain path separators");
  }
  return getManagedContainerPathFromInstanceKey(normalizedSkillId);
}

function getPreferredManagedContainerPath(
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): string {
  return getManagedContainerPathFromInstanceKey(
    buildVariantKeyFromSkill(skill),
  );
}

function buildSkillVariantSourceMetadata(
  skill: Pick<
    Skill,
    | "id"
    | "name"
    | "source_id"
    | "source_url"
    | "directory_fingerprint"
    | "logical_name"
    | "variant_key"
  >,
  mode: "copy" | "symlink",
  variantKeyOverride?: string,
): { source: SkillVariantSourceMetadata; variant: SkillVariantMetadata } {
  const logicalName =
    skill.logical_name?.trim() ||
    normalizeLogicalSkillName(skill.name || skill.id);
  const variantKey = variantKeyOverride || buildVariantKeyFromSkill(skill);
  const timestamp = Date.now();
  return {
    source: {
      logicalName,
      variantKey,
      sourceType: skill.source_id ? "managed-import" : "local-authored",
      sourceId: skill.source_id,
      sourceUrl: skill.source_url,
      directoryFingerprint: skill.directory_fingerprint,
    },
    variant: {
      logicalName,
      variantKey,
      repoMode: mode,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };
}

function getManagedContainerPathFromInstanceKey(instanceKey: string): string {
  const skillsDir = getSkillsDirAccessor();
  return path.join(skillsDir, instanceKey);
}

async function writeVariantSidecarFiles(
  containerDir: string,
  metadata: {
    source: SkillVariantSourceMetadata;
    variant: SkillVariantMetadata;
  },
): Promise<void> {
  const internalDir = path.join(containerDir, INTERNAL_METADATA_DIRNAME);
  await fs.mkdir(internalDir, { recursive: true });
  await fs.writeFile(
    path.join(internalDir, SOURCE_METADATA_FILE),
    `${JSON.stringify(metadata.source, null, 2)}\n`,
    "utf-8",
  );
  await fs.writeFile(
    path.join(internalDir, VARIANT_METADATA_FILE),
    `${JSON.stringify(metadata.variant, null, 2)}\n`,
    "utf-8",
  );
}

async function readVariantSourceMetadata(
  containerDir: string,
): Promise<SkillVariantSourceMetadata | null> {
  try {
    const raw = await fs.readFile(
      path.join(containerDir, INTERNAL_METADATA_DIRNAME, SOURCE_METADATA_FILE),
      "utf-8",
    );
    const parsed = JSON.parse(raw) as Partial<SkillVariantSourceMetadata>;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return parsed as SkillVariantSourceMetadata;
  } catch {
    return null;
  }
}

function isVariantSourceMetadataForSkill(
  metadata: SkillVariantSourceMetadata | null,
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): boolean | null {
  if (!metadata) {
    return null;
  }

  if (metadata.sourceId?.trim() && skill.source_id?.trim()) {
    return metadata.sourceId === skill.source_id;
  }

  if (metadata.variantKey?.trim()) {
    return metadata.variantKey === buildVariantKeyFromSkill(skill);
  }

  return null;
}

async function existingContainerBelongsToDifferentSkill(
  containerDir: string,
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): Promise<boolean> {
  const metadata = await readVariantSourceMetadata(containerDir);
  const matches = isVariantSourceMetadataForSkill(metadata, skill);
  return matches === false;
}

async function getNonCollidingManagedContainerPath(
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): Promise<string> {
  for (const suffixLength of [12, 16, 24, 32, 48, 64]) {
    const candidate = getManagedContainerPathFromInstanceKey(
      buildVariantKeyFromSkill(skill, suffixLength),
    );
    if (!(await fileExists(candidate))) {
      return candidate;
    }
    if (!(await existingContainerBelongsToDifferentSkill(candidate, skill))) {
      return candidate;
    }
  }

  const fallbackKey = `${buildVariantKeyFromSkill(skill, 64)}--${computeStableTextHash(
    skill.id,
  ).slice(0, 8)}`;
  return getManagedContainerPathFromInstanceKey(fallbackKey);
}

async function resolveManagedRepoRoot(absolutePath: string): Promise<string> {
  const normalized = normalizeRepoBaseDirectory(absolutePath);
  const repoCandidate = path.join(normalized, MANAGED_REPO_DIRNAME);
  if (await fileExists(repoCandidate)) {
    const stat = await fs.stat(repoCandidate).catch(() => null);
    if (stat?.isDirectory()) {
      return repoCandidate;
    }
  }
  return normalized;
}

export function isInternalSkillRepoEntry(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .some((segment) => INTERNAL_REPO_DIRS.has(segment));
}

// ==================== Internal helpers ====================

/**
 * Generic directory walker with security guards.
 *
 * Recursively traverses `baseDir`, enforcing the shared package limits,
 * symlink rejection, and realpath-within-base validation on every entry.
 * Callers supply an `onEntry` callback that receives each validated entry and
 * returns either `T` (to collect) or `null` (to skip). For directory entries,
 * `onEntry` is called *before* recursing into the directory.
 */
async function walkRepoDir<T>(opts: {
  baseDir: string;
  realBasePath: string;
  onEntry: (entry: {
    relativePath: string;
    fullPath: string;
    isDirectory: boolean;
    dirent: import("fs").Dirent;
  }) => Promise<T | null>;
}): Promise<T[]> {
  const { baseDir, realBasePath, onEntry } = opts;
  const results: T[] = [];
  let entryCount = 0;
  let fileCount = 0;

  const recurse = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_SKILL_PACKAGE_DEPTH) return;

    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const dirent of entries) {
      if (dirent.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, dirent.name);
      const realFullPath = await fs.realpath(fullPath).catch(() => fullPath);
      if (!isPathWithin(realBasePath, realFullPath)) {
        continue;
      }
      const relativePath = normalizeRepoRelativePath(
        path.relative(baseDir, fullPath),
      );
      const isDirectory = dirent.isDirectory();

      if (isInternalSkillRepoEntry(relativePath)) {
        continue;
      }
      if (shouldIgnoreSkillDirectoryEntry(relativePath)) {
        continue;
      }
      if (entryCount >= MAX_SKILL_PACKAGE_ENTRIES) return;
      if (!isDirectory && fileCount >= MAX_SKILL_PACKAGE_FILES) return;
      entryCount += 1;
      if (!isDirectory) fileCount += 1;

      const item = await onEntry({
        relativePath,
        fullPath,
        isDirectory,
        dirent,
      });
      if (item !== null) {
        results.push(item);
      }

      if (isDirectory) {
        await recurse(fullPath, depth + 1);
      }
    }
  };

  await recurse(baseDir, 0);
  return results;
}

/**
 * Read a single file's content, returning a placeholder for binary or
 * oversized files.  Shared by walkRepoDir callers and readLocalRepoFileByPath.
 */
async function readFileContent(
  fullPath: string,
  fileName: string,
  options?: { includePreviewData?: boolean },
): Promise<
  Pick<SkillLocalFileEntry, "content" | "mimeType" | "encoding" | "previewKind">
> {
  const ext = path.extname(fileName).toLowerCase();
  const stat = await fs.stat(fullPath);

  if (TEXT_EXTENSIONS.has(ext)) {
    if (stat.size > MAX_FILE_SIZE_BYTES) {
      return { content: "[file too large]", encoding: "placeholder" };
    }
    return { content: await fs.readFile(fullPath, "utf-8"), encoding: "text" };
  }

  const previewType = PREVIEW_MIME_TYPES.get(ext);
  if (options?.includePreviewData && previewType) {
    if (stat.size > MAX_PREVIEW_FILE_SIZE_BYTES) {
      return {
        content: "[file too large]",
        encoding: "placeholder",
        ...previewType,
      };
    }
    const data = await fs.readFile(fullPath);
    return {
      content: `data:${previewType.mimeType};base64,${data.toString("base64")}`,
      encoding: "data-url",
      ...previewType,
    };
  }

  return { content: "[binary file]", encoding: "placeholder" };
}

// ==================== Managed path check ====================

export async function isManagedRepoPath(
  absolutePath: string,
): Promise<boolean> {
  const skillsDir = getSkillsDirAccessor();
  const normalizedSkillsDir = await normalizeExistingPath(skillsDir);
  const normalizedAbsolutePath = await normalizeExistingPath(
    await resolveManagedRepoRoot(absolutePath),
  );
  return (
    normalizedSkillsDir !== normalizedAbsolutePath &&
    isPathWithin(normalizedSkillsDir, normalizedAbsolutePath)
  );
}

export async function copyMaterializedSkillDirectory(
  sourceDir: string,
  targetDir: string,
): Promise<void> {
  const canonicalSourceDir = await fs.realpath(sourceDir);
  await fs.cp(canonicalSourceDir, targetDir, {
    recursive: true,
    filter: async (src: string) => {
      const relativePath = path.relative(canonicalSourceDir, src);
      if (relativePath && isInternalSkillRepoEntry(relativePath)) {
        return false;
      }
      if (relativePath && shouldIgnoreSkillDirectoryEntry(relativePath)) {
        return false;
      }
      try {
        const stat = await fs.lstat(src);
        return !stat.isSymbolicLink();
      } catch {
        return false;
      }
    },
  });
}

export async function materializeManagedRepoSymlink(
  repoDir: string,
): Promise<boolean> {
  const resolvedRepoDir = path.resolve(repoDir);
  const managedSkillsDir = path.resolve(getSkillsDirAccessor());
  if (!isPathWithin(managedSkillsDir, resolvedRepoDir)) {
    return false;
  }

  const repoStat = await fs.lstat(resolvedRepoDir).catch((error: unknown) => {
    if (getErrorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (!repoStat?.isSymbolicLink()) {
    return false;
  }

  const tempDir = `${resolvedRepoDir}.materialize-${process.pid}-${Date.now()}`;
  await fs.rm(tempDir, { recursive: true, force: true });
  try {
    await copyMaterializedSkillDirectory(resolvedRepoDir, tempDir);
    await fs.rm(resolvedRepoDir, { recursive: true, force: true });
    await fs.rename(tempDir, resolvedRepoDir);
    return true;
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ==================== Save ====================

/**
 * Copy an entire source directory into the local skill repo.
 *
 * If the destination already exists it is removed first (update/overwrite).
 *
 * @returns The absolute path of the destination directory.
 */
export async function saveToLocalRepo(
  skillName: string,
  sourceDir: string,
  _mode: "copy" | "symlink" = "copy",
): Promise<string> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  // Validate sourceDir: must be an existing directory (prevent arbitrary path copy)
  try {
    const stat = await fs.stat(sourceDir);
    if (!stat.isDirectory()) {
      throw new Error(`Invalid sourceDir: not a directory: ${sourceDir}`);
    }
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      throw new Error(
        `Invalid sourceDir: directory does not exist: ${sourceDir}`,
      );
    }
    throw error;
  }

  await initSkillsDir();
  const destDir = path.join(skillsDir, skillName);

  // Remove existing destination if present
  if (await fileExists(destDir)) {
    await fs.rm(destDir, { recursive: true, force: true });
  }

  // Filter out symlinks to prevent leaking files outside the source directory
  await copyMaterializedSkillDirectory(sourceDir, destDir);

  return destDir;
}

export async function copyRepoByPathToDirectory(
  sourceDir: string,
  skillName: string,
  targetRootDir: string,
  options: CopyRepoByPathToDirectoryOptions = {},
): Promise<string> {
  validateSkillName(skillName);

  const resolvedSourceDir = path.resolve(sourceDir);
  const resolvedTargetRootDir = path.resolve(targetRootDir);

  const sourceStat = await fs
    .stat(resolvedSourceDir)
    .catch((error: unknown) => {
      if (getErrorCode(error) === "ENOENT") {
        throw new Error(
          `Source skill directory does not exist: ${resolvedSourceDir}`,
        );
      }
      throw error;
    });
  if (!sourceStat.isDirectory()) {
    throw new Error(
      `Source skill directory is not a directory: ${resolvedSourceDir}`,
    );
  }

  const targetDir = path.join(resolvedTargetRootDir, skillName);
  const canonicalSourceDir = await fs.realpath(resolvedSourceDir);
  if (canonicalSourceDir === targetDir || resolvedSourceDir === targetDir) {
    throw new Error(
      `Target skill directory must not equal the source skill directory: ${targetDir}`,
    );
  }
  if (
    isPathWithin(canonicalSourceDir, resolvedTargetRootDir) ||
    isPathWithin(resolvedSourceDir, resolvedTargetRootDir)
  ) {
    throw new Error(
      `Target directory must not be inside the source skill directory: ${resolvedTargetRootDir}`,
    );
  }

  await fs.mkdir(resolvedTargetRootDir, { recursive: true });
  if (await fileExists(targetDir)) {
    const ifExists = options.ifExists ?? "overwrite";
    if (ifExists === "skip") {
      return targetDir;
    }
    if (ifExists === "error") {
      throw new Error(`Skill already exists in target directory: ${targetDir}`);
    }
    await fs.rm(targetDir, { recursive: true, force: true });
  }

  const resolvedMode = resolveProjectSkillDistributionMode(
    resolvedTargetRootDir,
    options.mode,
    options.platformId,
  );
  if (resolvedMode.fallbackReason) {
    console.warn(
      `Symlink project distribution unsupported for "${skillName}" at "${resolvedTargetRootDir}"; falling back to copy mode (fallbackReason: ${resolvedMode.fallbackReason}).`,
    );
    options.onFallback?.({
      requestedMode: "symlink",
      effectiveMode: "copy",
      fallbackReason: resolvedMode.fallbackReason,
    });
  }

  if (resolvedMode.effectiveMode === "symlink") {
    await fs.symlink(canonicalSourceDir, targetDir, "dir");
    if (options.manageGitExclude !== false) {
      await ensureGitExcludeForTargetPath(targetDir);
    }
    return targetDir;
  }

  await fs.cp(canonicalSourceDir, targetDir, {
    recursive: true,
    filter: async (src: string) => {
      const relativePath = path.relative(canonicalSourceDir, src);
      if (!relativePath) {
        return true;
      }
      if (isInternalSkillRepoEntry(relativePath)) {
        return false;
      }
      if (shouldIgnoreSkillDirectoryEntry(relativePath)) {
        return false;
      }
      try {
        const stat = await fs.lstat(src);
        return !stat.isSymbolicLink();
      } catch {
        return false;
      }
    },
  });

  if (options.manageGitExclude !== false) {
    await ensureGitExcludeForTargetPath(targetDir);
  }

  return targetDir;
}

/**
 * Save a single SKILL.md content string into the local skill repo.
 *
 * @returns The absolute path of the destination directory.
 */
export async function saveContentToLocalRepo(
  skillName: string,
  content: string,
): Promise<string> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  await initSkillsDir();
  const destDir = path.join(skillsDir, skillName);

  await fs.mkdir(destDir, { recursive: true });
  await fs.writeFile(path.join(destDir, "SKILL.md"), content, "utf-8");

  return destDir;
}

// ==================== Read ====================

/**
 * Recursively read all files under the local skill repo directory.
 *
 * Text files are returned with their content; binary files have
 * content set to "[binary file]".
 */
export async function readLocalRepoFiles(
  skillName: string,
): Promise<{ path: string; content: string; isDirectory: boolean }[]> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  const baseDir = path.join(skillsDir, skillName);

  if (!(await fileExists(baseDir))) {
    return [];
  }

  const realBasePath = await fs.realpath(baseDir).catch(() => baseDir);

  return walkRepoDir<{ path: string; content: string; isDirectory: boolean }>({
    baseDir,
    realBasePath,
    onEntry: async ({ relativePath, fullPath, isDirectory, dirent }) => {
      if (isDirectory) {
        return { path: relativePath, content: "", isDirectory: true };
      }
      const contentInfo = await readFileContent(fullPath, dirent.name);
      return {
        path: relativePath,
        content: contentInfo.content,
        isDirectory: false,
      };
    },
  });
}

/**
 * Recursively read all files under an absolute directory path.
 * Same logic as readLocalRepoFiles but accepts an absolute path directly
 * instead of constructing the path from a skill name.
 */
export async function readLocalRepoFilesByPath(
  absolutePath: string,
): Promise<SkillLocalFileEntry[]> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absolutePath);
  const { realBasePath } = await resolveRepoBasePath(normalizedBasePath, {
    allowOutsideSkillsDir: true,
  });

  if (!(await fileExists(normalizedBasePath))) {
    return [];
  }

  const baseDir = normalizedBasePath;

  return walkRepoDir<SkillLocalFileEntry>({
    baseDir,
    realBasePath,
    onEntry: async ({ relativePath, fullPath, isDirectory, dirent }) => {
      if (isDirectory) {
        return { path: relativePath, content: "", isDirectory: true };
      }
      const contentInfo = await readFileContent(fullPath, dirent.name);
      return { path: relativePath, ...contentInfo, isDirectory: false };
    },
  });
}

export async function readLocalRepoFileBuffersByPath(
  absolutePath: string,
): Promise<SkillLocalFileBufferEntry[]> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absolutePath);
  const { realBasePath } = await resolveRepoBasePath(normalizedBasePath, {
    allowOutsideSkillsDir: true,
  });

  if (!(await fileExists(normalizedBasePath))) {
    return [];
  }

  const baseDir = normalizedBasePath;

  return walkRepoDir<SkillLocalFileBufferEntry>({
    baseDir,
    realBasePath,
    onEntry: async ({ relativePath, fullPath, isDirectory }) => {
      if (isDirectory) {
        return null;
      }

      return {
        path: relativePath,
        data: await fs.readFile(fullPath),
      };
    },
  });
}

export async function listLocalRepoFiles(
  skillName: string,
): Promise<SkillLocalFileTreeEntry[]> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  await initSkillsDir();
  const absolutePath = path.join(skillsDir, skillName);
  return listLocalRepoFilesByPath(absolutePath);
}

export async function listLocalRepoFilesByPath(
  absolutePath: string,
): Promise<SkillLocalFileTreeEntry[]> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absolutePath);
  const { realBasePath } = await resolveRepoBasePath(normalizedBasePath, {
    allowOutsideSkillsDir: true,
  });

  if (!(await fileExists(normalizedBasePath))) {
    return [];
  }

  const baseDir = normalizedBasePath;

  return walkRepoDir<SkillLocalFileTreeEntry>({
    baseDir,
    realBasePath,
    onEntry: async ({ relativePath, fullPath, isDirectory }) => {
      if (isDirectory) {
        return { path: relativePath, isDirectory: true };
      }
      const stat = await fs.stat(fullPath);
      return { path: relativePath, isDirectory: false, size: stat.size };
    },
  });
}

export async function readLocalRepoFile(
  skillName: string,
  relativePath: string,
): Promise<SkillLocalFileEntry | null> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  await initSkillsDir();
  const absolutePath = path.join(skillsDir, skillName);
  return readLocalRepoFileByPath(absolutePath, relativePath);
}

export async function readLocalRepoFileByPath(
  absoluteBasePath: string,
  relativePath: string,
): Promise<SkillLocalFileEntry | null> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  const { fullPath, realBasePath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedRelativePath,
    { allowOutsideSkillsDir: true },
  );
  if (!(await fileExists(fullPath))) {
    return null;
  }

  const lstat = await fs.lstat(fullPath);
  if (lstat.isSymbolicLink()) {
    throw new Error("Symlinked files are not allowed in managed repos");
  }
  const realFullPath = await fs.realpath(fullPath).catch(() => fullPath);
  if (!isPathWithin(realBasePath, realFullPath)) {
    throw new Error("Repo file path resolves outside managed repo");
  }
  const stat = await fs.stat(fullPath);
  if (stat.isDirectory()) {
    return { path: normalizedRelativePath, content: "", isDirectory: true };
  }

  const content = await readFileContent(
    fullPath,
    path.basename(normalizedRelativePath),
    { includePreviewData: true },
  );

  return {
    path: normalizedRelativePath,
    ...content,
    isDirectory: false,
  };
}

export async function getLocalPathStatus(
  absolutePath: string,
): Promise<SkillLocalPathStatus> {
  const normalizedPath = normalizeRepoBaseDirectory(absolutePath);
  try {
    const stat = await fs.lstat(normalizedPath);
    if (stat.isSymbolicLink()) {
      return { exists: true, mode: "symlink" };
    }
    if (stat.isDirectory() || stat.isFile()) {
      return { exists: true, mode: "copy" };
    }
    return { exists: true };
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return { exists: false };
    }
    throw error;
  }
}

// ==================== Write ====================

/**
 * Write a single file to the local skill repo.
 *
 * Intermediate directories are created automatically.
 */
export async function writeLocalRepoFile(
  skillName: string,
  relativePath: string,
  content: string,
): Promise<void> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  await initSkillsDir();
  const absoluteBasePath = path.join(skillsDir, skillName);
  await writeLocalRepoFileByPath(absoluteBasePath, relativePath, content);
}

/**
 * Write a single file using an absolute base directory path.
 * Mirrors writeLocalRepoFile but accepts the resolved repo path directly
 * (e.g. for skills with a custom local_repo_path).
 */
export async function writeLocalRepoFileByPath(
  absoluteBasePath: string,
  relativePath: string,
  content: string,
): Promise<void> {
  await initSkillsDir();
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  const { fullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedRelativePath,
    { ensureBaseExists: true, allowOutsideSkillsDir: true },
  );
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content, "utf-8");
}

export async function writeLocalRepoFileBufferByPath(
  absoluteBasePath: string,
  relativePath: string,
  content: Uint8Array,
): Promise<void> {
  await initSkillsDir();
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  const { fullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedRelativePath,
    { ensureBaseExists: true, allowOutsideSkillsDir: true },
  );
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content);
}

// ==================== Delete ====================

/**
 * Delete a single file from the local skill repo.
 */
export async function deleteLocalRepoFile(
  skillName: string,
  relativePath: string,
): Promise<void> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  await initSkillsDir();
  const absoluteBasePath = path.join(skillsDir, skillName);
  await deleteLocalRepoFileByPath(absoluteBasePath, relativePath);
}

/**
 * Delete a single file using an absolute base directory path.
 */
export async function deleteLocalRepoFileByPath(
  absoluteBasePath: string,
  relativePath: string,
): Promise<void> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  const { fullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedRelativePath,
    { allowOutsideSkillsDir: true },
  );
  await fs.rm(fullPath, { recursive: true, force: true });
  if (normalizedRelativePath === "." || normalizedRelativePath === "") {
    await removeGitExcludeForTargetPath(fullPath);
  }
}

// ==================== Directory creation ====================

/**
 * Create a sub-directory inside the local skill repo.
 * Uses resolveRepoTargetPath() to prevent path traversal via symlinks.
 */
export async function createLocalRepoDir(
  skillName: string,
  relativePath: string,
): Promise<void> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  validateRelativePath(normalizedRelativePath);
  await initSkillsDir();

  const basePath = path.join(skillsDir, skillName);
  // Ensure the skill base directory exists first
  await fs.mkdir(basePath, { recursive: true });
  const { fullPath } = await resolveRepoTargetPath(
    basePath,
    normalizedRelativePath,
    {
      ensureBaseExists: true,
    },
  );
  await fs.mkdir(fullPath, { recursive: true });
}

/**
 * Create a sub-directory using an absolute base directory path.
 */
export async function createLocalRepoDirByPath(
  absoluteBasePath: string,
  relativePath: string,
): Promise<void> {
  await initSkillsDir();
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedRelativePath = normalizeRepoRelativePath(relativePath);
  const { fullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedRelativePath,
    { ensureBaseExists: true, allowOutsideSkillsDir: true },
  );
  await fs.mkdir(fullPath, { recursive: true });
}

// ==================== Rename ====================

export async function renameLocalRepoPathByPath(
  absoluteBasePath: string,
  oldRelativePath: string,
  newRelativePath: string,
): Promise<void> {
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const normalizedOldRelativePath = normalizeRepoRelativePath(oldRelativePath);
  const normalizedNewRelativePath = normalizeRepoRelativePath(newRelativePath);
  const { fullPath: oldFullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedOldRelativePath,
    { allowOutsideSkillsDir: true },
  );
  const { fullPath: newFullPath } = await resolveRepoTargetPath(
    normalizedBasePath,
    normalizedNewRelativePath,
    { ensureBaseExists: true, allowOutsideSkillsDir: true },
  );

  await fs.mkdir(path.dirname(newFullPath), { recursive: true });
  await fs.rename(oldFullPath, newFullPath);
}

/**
 * Return the absolute path of a skill's local repo directory.
 */
export function getLocalRepoPath(skillName: string): string {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  return path.join(skillsDir, skillName);
}

export function getLocalRepoPathForSkillId(skillId: string): string {
  return path.join(
    getLegacyManagedContainerPath(skillId),
    MANAGED_REPO_DIRNAME,
  );
}

export function getLocalRepoContainerPathForSkillId(skillId: string): string {
  return getLegacyManagedContainerPath(skillId);
}

export function getPreferredLocalRepoContainerPathForSkill(
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): string {
  return getPreferredManagedContainerPath(skill);
}

export function getPreferredLocalRepoPathForSkill(
  skill: Pick<Skill, "id" | "name" | "source_id" | "variant_key">,
): string {
  return path.join(
    getPreferredManagedContainerPath(skill),
    MANAGED_REPO_DIRNAME,
  );
}

export async function ensureManagedVariantContainer(
  skill: Pick<
    Skill,
    | "id"
    | "name"
    | "source_id"
    | "source_url"
    | "directory_fingerprint"
    | "logical_name"
    | "variant_key"
  >,
  _mode: "copy" | "symlink",
): Promise<{ containerDir: string; repoDir: string }> {
  const containerDir = await getManagedContainerPathForSkill(skill);
  return initializeManagedVariantContainer(skill, containerDir);
}

export async function initializeManagedVariantContainer(
  skill: Pick<
    Skill,
    | "id"
    | "name"
    | "source_id"
    | "source_url"
    | "directory_fingerprint"
    | "logical_name"
    | "variant_key"
  >,
  containerDir: string,
): Promise<{ containerDir: string; repoDir: string }> {
  const repoDir = path.join(containerDir, MANAGED_REPO_DIRNAME);
  const variantKey = path.basename(containerDir);
  await initSkillsDir();
  await fs.mkdir(containerDir, { recursive: true });
  await writeVariantSidecarFiles(
    containerDir,
    buildSkillVariantSourceMetadata(skill, "copy", variantKey),
  );
  return { containerDir, repoDir };
}

export async function getManagedContainerPathForSkill(
  skill: Pick<
    Skill,
    "id" | "name" | "source_id" | "variant_key" | "local_repo_path"
  >,
): Promise<string> {
  let existingManagedContainerFromLocalRepoPath: string | null = null;
  if (skill.local_repo_path?.trim()) {
    const normalizedLocalRepoPath = normalizeRepoBaseDirectory(
      skill.local_repo_path,
    );
    const repoBasename = path.basename(normalizedLocalRepoPath);

    if (repoBasename === MANAGED_REPO_DIRNAME) {
      const candidateContainer = path.dirname(normalizedLocalRepoPath);
      if (await fileExists(candidateContainer)) {
        existingManagedContainerFromLocalRepoPath = candidateContainer;
      }
    } else if (
      await fileExists(path.join(normalizedLocalRepoPath, MANAGED_REPO_DIRNAME))
    ) {
      existingManagedContainerFromLocalRepoPath = normalizedLocalRepoPath;
    }
  }

  if (existingManagedContainerFromLocalRepoPath) {
    return existingManagedContainerFromLocalRepoPath;
  }

  const preferredContainer = getPreferredLocalRepoContainerPathForSkill(skill);
  const legacyContainer = getLegacyManagedContainerPath(skill.id);
  let preferredContainerCollision = false;
  const candidateContainers = [
    existingManagedContainerFromLocalRepoPath,
    preferredContainer,
    legacyContainer,
  ].filter(
    (value, index, array): value is string =>
      typeof value === "string" &&
      value.trim().length > 0 &&
      array.indexOf(value) === index,
  );

  for (const candidate of candidateContainers) {
    if (await fileExists(candidate)) {
      if (
        candidate === preferredContainer &&
        (await existingContainerBelongsToDifferentSkill(candidate, skill))
      ) {
        preferredContainerCollision = true;
        continue;
      }
      return candidate;
    }
  }

  if (preferredContainerCollision) {
    return getNonCollidingManagedContainerPath(skill);
  }

  return preferredContainer;
}

export async function deleteManagedVariantContainer(
  skill: Pick<
    Skill,
    "id" | "name" | "source_id" | "variant_key" | "local_repo_path"
  >,
): Promise<void> {
  const containerPath = await getManagedContainerPathForSkill(skill);
  await deleteRepoByPath(containerPath);
}

export async function saveContentToLocalRepoBySkillId(
  skillOrId:
    | string
    | Pick<
        Skill,
        | "id"
        | "name"
        | "source_id"
        | "source_url"
        | "directory_fingerprint"
        | "logical_name"
        | "variant_key"
      >,
  content: string,
): Promise<string> {
  const skill =
    typeof skillOrId === "string"
      ? ({ id: skillOrId, name: skillOrId } as Pick<Skill, "id" | "name">)
      : skillOrId;
  const { containerDir, repoDir } = await ensureManagedVariantContainer(
    skill,
    "copy",
  );
  await fs.mkdir(repoDir, { recursive: true });
  await fs.writeFile(path.join(repoDir, "SKILL.md"), content, "utf-8");
  await writeVariantSidecarFiles(
    containerDir,
    buildSkillVariantSourceMetadata(skill, "copy", path.basename(containerDir)),
  );
  return repoDir;
}

/**
 * Delete the local repo directory for a single skill.
 *
 * If the directory does not exist, this method silently succeeds.
 */
export async function deleteLocalRepo(skillName: string): Promise<void> {
  const skillsDir = getSkillsDirAccessor();
  validateSkillName(skillName);
  const dirPath = path.join(skillsDir, skillName);

  if (await fileExists(dirPath)) {
    await fs.rm(dirPath, { recursive: true, force: true });
  }
}

/**
 * Delete a local repo directory given its absolute path.
 * Applies path containment validation before deletion to prevent traversal.
 *
 * If the directory does not exist, this method silently succeeds.
 */
export async function deleteRepoByPath(absolutePath: string): Promise<void> {
  const skillsDir = getSkillsDirAccessor();
  const resolved = path.resolve(absolutePath);
  const realSkillsDir = await fs
    .realpath(path.resolve(skillsDir))
    .catch(() => path.resolve(skillsDir));
  const realResolved = await fs.realpath(resolved).catch(() => resolved);
  const relative = path.relative(skillsDir, resolved);
  const realRelative = path.relative(realSkillsDir, realResolved);
  if (
    (relative.startsWith("..") || path.isAbsolute(relative)) &&
    (realRelative.startsWith("..") || path.isAbsolute(realRelative))
  ) {
    console.error(
      `[Security] Path traversal blocked on delete: ${absolutePath}`,
    );
    throw new Error(
      "Path traversal detected: path is outside skills directory",
    );
  }

  // Directly attempt removal instead of check-then-delete (TOCTOU prevention)
  try {
    await fs.rm(resolved, { recursive: true, force: true });
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
    // ENOENT is fine — directory was already gone
  }
}

/**
 * Delete all local repo directories and recreate an empty skills root.
 *
 * If the skills root does not exist, it is created.
 */
export async function deleteAllLocalRepos(): Promise<void> {
  const skillsRoot = getSkillsDirAccessor();

  if (await fileExists(skillsRoot)) {
    await fs.rm(skillsRoot, { recursive: true, force: true });
  }

  await fs.mkdir(skillsRoot, { recursive: true });
}

// ==================== Atomic replace ====================

/**
 * Replace all files in a local repo using an absolute repo path.
 * Uses a staging directory for atomic replacement: writes to a temp dir first,
 * then swaps with the original to prevent data loss on partial failure.
 */
export async function replaceLocalRepoFilesByPath(
  absoluteBasePath: string,
  filesSnapshot: SkillFileSnapshot[],
): Promise<void> {
  validateSkillFileSnapshots(filesSnapshot);
  const normalizedBasePath = normalizeRepoBaseDirectory(absoluteBasePath);
  const { resolvedBasePath } = await resolveRepoBasePath(normalizedBasePath, {
    ensureExists: true,
  });

  // Stage writes in a temp directory next to the target
  const stagingDir = `${resolvedBasePath}.staging-${Date.now()}`;
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    const realStagingDir = await fs
      .realpath(stagingDir)
      .catch(() => stagingDir);

    for (const file of filesSnapshot) {
      validateRelativePath(file.relativePath);
      const fullPath = path.resolve(stagingDir, file.relativePath);
      const realFullPath = await fs.realpath(fullPath).catch(() => fullPath);
      const realBasedFullPath = path.resolve(realStagingDir, file.relativePath);
      if (
        !isPathWithin(realStagingDir, fullPath) &&
        !isPathWithin(realStagingDir, realFullPath) &&
        !isPathWithin(realStagingDir, realBasedFullPath)
      ) {
        throw new Error("Path traversal detected while restoring repo files");
      }
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, decodeSkillFileSnapshot(file));
    }

    // Atomic swap: remove old, rename staging into place
    const backupDir = `${resolvedBasePath}.old-${Date.now()}`;
    const hadOriginal = await fileExists(resolvedBasePath);
    if (hadOriginal) {
      await fs.rename(resolvedBasePath, backupDir);
    }
    try {
      await fs.rename(stagingDir, resolvedBasePath);
      // Clean up the backup only after successful rename
      if (hadOriginal) {
        await fs.rm(backupDir, { recursive: true, force: true });
      }
    } catch (renameError) {
      // Restore from backup on failure
      if (hadOriginal) {
        await fs.rename(backupDir, resolvedBasePath).catch(() => {
          // Best effort restoration
        });
      }
      throw renameError;
    }
  } catch (error) {
    // Clean up staging on any error
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
