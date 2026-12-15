import * as fs from "fs/promises";
import path from "path";
import {
  MAX_SKILL_PACKAGE_DEPTH,
  MAX_SKILL_PACKAGE_ENTRIES,
  MAX_SKILL_PACKAGE_FILE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_PACKAGE_TOTAL_BYTES,
} from "@prompthub/shared/constants/skill-package";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";
import { isPathWithin } from "./skill-installer-internal";
import { isInternalSkillRepoEntry } from "./skill-installer-repo";

export {
  MAX_SKILL_PACKAGE_DEPTH,
  MAX_SKILL_PACKAGE_ENTRIES,
  MAX_SKILL_PACKAGE_FILE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_PACKAGE_TOTAL_BYTES,
} from "@prompthub/shared/constants/skill-package";

export interface SkillPackageInventory {
  fileCount: number;
  totalBytes: number;
}

export interface SkillPackageValidationLimits {
  maxDepth: number;
  maxEntries: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

const DEFAULT_VALIDATION_LIMITS: Readonly<SkillPackageValidationLimits> =
  Object.freeze({
    maxDepth: MAX_SKILL_PACKAGE_DEPTH,
    maxEntries: MAX_SKILL_PACKAGE_ENTRIES,
    maxFiles: MAX_SKILL_PACKAGE_FILES,
    maxFileBytes: MAX_SKILL_PACKAGE_FILE_BYTES,
    maxTotalBytes: MAX_SKILL_PACKAGE_TOTAL_BYTES,
  });

function resolveValidationLimits(
  overrides?: Partial<SkillPackageValidationLimits>,
): SkillPackageValidationLimits {
  if (!overrides) {
    return DEFAULT_VALIDATION_LIMITS;
  }

  return {
    maxDepth: overrides.maxDepth ?? DEFAULT_VALIDATION_LIMITS.maxDepth,
    maxEntries: overrides.maxEntries ?? DEFAULT_VALIDATION_LIMITS.maxEntries,
    maxFiles: overrides.maxFiles ?? DEFAULT_VALIDATION_LIMITS.maxFiles,
    maxFileBytes:
      overrides.maxFileBytes ?? DEFAULT_VALIDATION_LIMITS.maxFileBytes,
    maxTotalBytes:
      overrides.maxTotalBytes ?? DEFAULT_VALIDATION_LIMITS.maxTotalBytes,
  };
}

type InventoryState = SkillPackageInventory & { entryCount: number };

async function assertRootSkillMarkdown(rootDir: string): Promise<void> {
  const skillMd = path.join(rootDir, "SKILL.md");
  const stat = await fs.lstat(skillMd).catch(() => null);
  if (!stat?.isFile()) {
    throw new Error("Skill package must contain a regular root SKILL.md file");
  }
}

function assertEntryBudget(
  state: InventoryState,
  limits: SkillPackageValidationLimits,
): void {
  state.entryCount += 1;
  if (state.entryCount > limits.maxEntries) {
    throw new Error("Skill package contains too many filesystem entries");
  }
}

async function inspectFile(
  fullPath: string,
  state: InventoryState,
  limits: SkillPackageValidationLimits,
): Promise<void> {
  const stat = await fs.stat(fullPath);
  state.fileCount += 1;
  if (state.fileCount > limits.maxFiles) {
    throw new Error("Skill package contains too many files");
  }
  if (stat.size > limits.maxFileBytes) {
    throw new Error("Skill package file size limit exceeded");
  }
  state.totalBytes += stat.size;
  if (state.totalBytes > limits.maxTotalBytes) {
    throw new Error("Skill package total size limit exceeded");
  }
}

async function inspectDirectory(
  rootDir: string,
  realRootDir: string,
  currentDir: string,
  depth: number,
  state: InventoryState,
  limits: SkillPackageValidationLimits,
): Promise<void> {
  if (depth > limits.maxDepth) {
    throw new Error("Skill package directory depth limit exceeded");
  }
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relativePath = path.relative(rootDir, fullPath);
    if (
      isInternalSkillRepoEntry(relativePath) ||
      shouldIgnoreSkillDirectoryEntry(relativePath)
    ) {
      continue;
    }
    assertEntryBudget(state, limits);
    if (entry.isSymbolicLink()) {
      continue;
    }
    const realPath = await fs.realpath(fullPath);
    if (!isPathWithin(realRootDir, realPath)) {
      throw new Error("Skill package entry resolves outside the package root");
    }
    if (entry.isDirectory()) {
      await inspectDirectory(
        rootDir,
        realRootDir,
        fullPath,
        depth + 1,
        state,
        limits,
      );
    } else if (entry.isFile()) {
      await inspectFile(fullPath, state, limits);
    } else {
      throw new Error("Skill package contains an unsupported filesystem entry");
    }
  }
}

/** Validate that fingerprinting and copying can represent the complete package. */
export async function validateMaterializedSkillPackage(
  packageDir: string,
  limits?: Partial<SkillPackageValidationLimits>,
): Promise<SkillPackageInventory> {
  const resolvedLimits = resolveValidationLimits(limits);
  const rootDir = path.resolve(packageDir);
  await assertRootSkillMarkdown(rootDir);
  const state: InventoryState = {
    fileCount: 0,
    totalBytes: 0,
    entryCount: 0,
  };
  await inspectDirectory(
    rootDir,
    await fs.realpath(rootDir),
    rootDir,
    0,
    state,
    resolvedLimits,
  );
  return {
    fileCount: state.fileCount,
    totalBytes: state.totalBytes,
  };
}
