import { unzipSync } from "fflate";
import type { SkillFileSnapshot } from "@prompthub/shared/types/skill";
import {
  MAX_REMOTE_SKILL_ARCHIVE_ENTRIES,
  MAX_REMOTE_SKILL_ARCHIVE_FILE_BYTES,
  MAX_REMOTE_SKILL_ARCHIVE_TOTAL_BYTES,
} from "@prompthub/shared/constants/skill-package";
import {
  encodeSkillFileSnapshot,
  validateSkillSnapshotPath,
} from "@prompthub/shared/utils/skill-file-snapshot";
import { parseManagedSkillFiles } from "@prompthub/shared/utils/managed-skill-files";

export interface SkillZipImportLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

/** Browser-safe ZIP ingress: enforce declared archive bomb budgets before decompression. */
export function readSkillPackageZip(
  bytes: Uint8Array,
  limits?: Partial<SkillZipImportLimits>,
): SkillFileSnapshot[] {
  const maxEntries = limits?.maxEntries ?? MAX_REMOTE_SKILL_ARCHIVE_ENTRIES;
  const maxFileBytes =
    limits?.maxFileBytes ?? MAX_REMOTE_SKILL_ARCHIVE_FILE_BYTES;
  const maxTotalBytes =
    limits?.maxTotalBytes ?? MAX_REMOTE_SKILL_ARCHIVE_TOTAL_BYTES;

  if (bytes.length > maxTotalBytes) {
    throw new Error("Skill archive exceeds the size limit");
  }
  let count = 0;
  let total = 0;
  const names = new Set<string>();
  const entries = unzipSync(bytes, {
    filter(entry) {
      count += 1;
      if (count > maxEntries) {
        throw new Error("Skill archive entry limit exceeded");
      }
      if (entry.name.endsWith("/")) {
        return false;
      }
      validateSkillSnapshotPath(entry.name);
      const key = entry.name.toLowerCase();
      if (names.has(key)) {
        throw new Error("Duplicate Skill archive path");
      }
      names.add(key);
      total += entry.originalSize;
      if (entry.originalSize > maxFileBytes || total > maxTotalBytes) {
        throw new Error("Skill archive byte limit exceeded");
      }
      return true;
    },
  });
  return parseManagedSkillFiles(
    Object.entries(entries).map(([name, content]) =>
      encodeSkillFileSnapshot(name, content),
    ),
  );
}
