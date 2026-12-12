import {
  assertSafePayloadFileName,
  TEMP_FILE_SUFFIX,
} from "./agent-config-backup-fs";
import { MAX_BACKUP_CONTENT_BYTES } from "./agent-config-backup-store";

export const DEFAULT_STALE_TEMP_AGE_MS = 15 * 60 * 1000;
export const DEFAULT_LEGACY_SCAN_MAX_DEPTH = 6;
export const DEFAULT_LEGACY_SCAN_MAX_ENTRIES = 10_000;
export const MAX_LEGACY_SCAN_DEPTH = 16;
export const MAX_LEGACY_SCAN_ENTRIES = 100_000;
export const MAX_MIGRATABLE_ARTIFACT_BYTES = MAX_BACKUP_CONTENT_BYTES;

/**
 * 扫描时固定跳过的无关或高风险目录名，防止误入依赖树或版本库内部。
 */
export const EXCLUDED_LEGACY_SCAN_DIR_NAMES = new Set([
  "node_modules",
  ".git",
]);

/**
 * 受保护在用归属与状态标记白名单（全部小写用于跨平台一致匹配）：
 * 这些文件属于运行期归属权威或一次性迁移锚点，任何清理/迁移流程均永不删除或移动。
 */
export const PROTECTED_PROMPTHUB_MARKER_FILES = new Set([
  ".prompthub-platform-activations.json",
  ".prompthub-managed.json",
  ".prompthub-plugin-target.json",
  ".prompthub-shared-plugin.json",
  ".prompthub-restore-marker",
  ".prompthub-0.5.3-backup-done",
]);

const LEGACY_BACKUP_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?<origin>.+)\.prompthub-mcp-backup-(?<suffix>[A-Za-z0-9._-]+)$/u,
  /^(?<origin>.+)\.prompthub-config-backup-(?<suffix>[A-Za-z0-9._-]+)$/u,
  /^(?<origin>.+)\.prompthub-backup-(?<suffix>[A-Za-z0-9._-]+)$/u,
];

const TEMP_ARTIFACT_PATTERNS: ReadonlyArray<RegExp> = [
  /^.+\.prompthub-tmp-[A-Za-z0-9._-]+$/u,
  /^\.prompthub-pi-desktop-[A-Za-z0-9._-]+\.tmp$/u,
  /^.+\.prompthub-stage(?:-[A-Za-z0-9._-]+)?$/u,
  /^.+\.prompthub-prior(?:-[A-Za-z0-9._-]+)?$/u,
  /^\.prompthub-restore-(?:stage|prior)-[A-Za-z0-9._-]+$/u,
  /^\.prompthub-skill-edit-[A-Za-z0-9._-]+\.tmp$/u,
  /^\.prompthub-skills-lock-[A-Za-z0-9._-]+$/u,
  /^\.prompthub-export-[A-Za-z0-9._-]+\.tmp$/u,
  /^.+\.prompthub-[A-Za-z0-9._-]+\.tmp$/u,
  /^\.prompthub-[A-Za-z0-9._-]+\.tmp$/u,
];

export type LegacyPromptHubArtifactCategory =
  | "protected-marker"
  | "migrate-to-central"
  | "cleanup-stale-temp"
  | "active-in-progress";

export type LegacyPromptHubArtifactAction =
  | "protect"
  | "migrate"
  | "delete"
  | "skip";

export type LegacyPromptHubArtifactReason =
  | "protected_ownership_marker"
  | "legacy_config_backup"
  | "exceeds_size_limit"
  | "stale_temp_artifact"
  | "active_temp_artifact";

export interface ClassifiedLegacyArtifact {
  category: LegacyPromptHubArtifactCategory;
  recommendedAction: LegacyPromptHubArtifactAction;
  actionable: boolean;
  reason: LegacyPromptHubArtifactReason;
  derivedSourceFileName: string | null;
}

export interface ClassifyArtifactInput {
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
  nowMs: number;
  staleTempAgeMs: number;
}

/**
 * 判断文件名是否属于受保护在用 PromptHub 归属/状态标记。
 * 统一按小写比对，确保在大小写不敏感文件系统（macOS/Windows）下同样严防误删。
 *
 * @param fileName - 单级文件名
 * @returns 命中受保护标记时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isProtectedPromptHubMarkerFile(fileName: string): boolean {
  return PROTECTED_PROMPTHUB_MARKER_FILES.has(fileName.toLowerCase());
}

/**
 * 尝试从历史配置文件备份文件名中解析出对应的原配置文件名。
 * 若文件名以 `.tmp` 结尾或解析出的源文件名不合法，则拒绝识别为已完成备份。
 *
 * @param fileName - 单级文件名
 * @returns 合法原配置文件名，不匹配时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function extractLegacyBackupOriginFileName(
  fileName: string,
): string | null {
  if (fileName.endsWith(TEMP_FILE_SUFFIX)) {
    return null;
  }
  for (const pattern of LEGACY_BACKUP_PATTERNS) {
    const match = pattern.exec(fileName);
    if (!match || !match.groups) {
      continue;
    }
    const origin = match.groups.origin;
    if (!origin) {
      return null;
    }
    try {
      return assertSafePayloadFileName(origin);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 判断文件名是否属于 PromptHub 写入/导出/发布流程产生的临时或锁文件模式。
 *
 * @param fileName - 单级文件名
 * @returns 命中任一已知临时文件模式时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPromptHubTempArtifactName(fileName: string): boolean {
  for (const pattern of TEMP_ARTIFACT_PATTERNS) {
    if (pattern.test(fileName)) {
      return true;
    }
  }
  return false;
}

/**
 * 对单个常规文件的名称、体积与修改时间进行四态精准分类：
 * 1. `protected-marker`：受保护在用归属/状态标记，最高优先级永不可删或迁移；
 * 2. `migrate-to-central`：历史遗留配置备份文件（超 2 MiB 时标 `actionable: false` 拒绝自动迁移）；
 * 3. `cleanup-stale-temp`：静止时长达到 `staleTempAgeMs` 的孤儿临时文件（超 2 MiB 无摘要时标 `actionable: false` 仅展示不可自动删除）；
 * 4. `active-in-progress`：静止时长不足阈值（含未来时钟偏移）的活跃临时文件，跳过不操作。
 * 普通非 PromptHub 文件返回 `null`。
 *
 * @param input - 文件名、体积、修改时间、当前时钟与静止时间阈值
 * @returns 四态分类结果，或非 PromptHub 残留文件时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function classifyPromptHubArtifactFile(
  input: ClassifyArtifactInput,
): ClassifiedLegacyArtifact | null {
  const { fileName, sizeBytes, mtimeMs, nowMs, staleTempAgeMs } = input;
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) {
    return null;
  }

  // 优先级 1：受保护在用归属标记最高优拦截，绝不进入可迁移或可清理分支
  if (isProtectedPromptHubMarkerFile(fileName)) {
    return {
      category: "protected-marker",
      recommendedAction: "protect",
      actionable: false,
      reason: "protected_ownership_marker",
      derivedSourceFileName: null,
    };
  }

  // 优先级 2：历史遗留配置文件备份（如 *.prompthub-mcp-backup-*）
  const originFileName = extractLegacyBackupOriginFileName(fileName);
  if (originFileName !== null) {
    if (sizeBytes > MAX_MIGRATABLE_ARTIFACT_BYTES) {
      return {
        category: "migrate-to-central",
        recommendedAction: "skip",
        actionable: false,
        reason: "exceeds_size_limit",
        derivedSourceFileName: originFileName,
      };
    }
    return {
      category: "migrate-to-central",
      recommendedAction: "migrate",
      actionable: true,
      reason: "legacy_config_backup",
      derivedSourceFileName: originFileName,
    };
  }

  // 优先级 3/4：临时/暂存/锁文件按静止时间阈值区分过期残留与活跃事务
  if (isPromptHubTempArtifactName(fileName)) {
    const ageMs = nowMs - mtimeMs;
    if (Number.isFinite(ageMs) && ageMs >= staleTempAgeMs) {
      // 超 2 MiB 的临时文件不计算内容摘要，标为不可自动删除仅作展示，彻底封死无摘要删源风险
      if (sizeBytes > MAX_MIGRATABLE_ARTIFACT_BYTES) {
        return {
          category: "cleanup-stale-temp",
          recommendedAction: "skip",
          actionable: false,
          reason: "exceeds_size_limit",
          derivedSourceFileName: null,
        };
      }
      return {
        category: "cleanup-stale-temp",
        recommendedAction: "delete",
        actionable: true,
        reason: "stale_temp_artifact",
        derivedSourceFileName: null,
      };
    }
    return {
      category: "active-in-progress",
      recommendedAction: "skip",
      actionable: false,
      reason: "active_temp_artifact",
      derivedSourceFileName: null,
    };
  }

  return null;
}
