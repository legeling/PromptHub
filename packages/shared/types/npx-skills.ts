/**
 * `npx skills`（`vercel-labs/skills`）锁文件导入与反向导出共享类型契约。
 *
 * 供 Core 引擎、Desktop 主进程 IPC、Preload Bridge、渲染层及 CLI 统一消费，
 * 避免跨端各自维护锁文件结构、冲突状态或策略枚举导致契约漂移。
 */

import type { SkillSafetyLevel, SkillSafetyReport } from "./skill";

/** `npx skills` 锁文件来源作用域。 */
export type NpxSkillLockScope = "global" | "project" | "custom";

/** `npx skills` 锁文件条目来源类型。 */
export type NpxSkillSourceType =
  | "github"
  | "gitlab"
  | "git"
  | "local"
  | "well-known"
  | "custom";

/** 扫描条目与 PromptHub 现有库的增量比对状态。 */
export type NpxSkillConflictStatus = "new" | "conflict" | "unchanged";

/** 导入同名冲突时的处理策略。 */
export type NpxSkillConflictStrategy = "skip" | "overwrite" | "rename";

/** 候选条目在本地文件系统与远端坐标上的可用形态。 */
export type NpxSkillAvailability = "local" | "remote-only" | "invalid";

/** 单条 Skill 导入执行结果动作。 */
export type NpxSkillImportItemAction =
  | "imported"
  | "overwritten"
  | "renamed"
  | "skipped"
  | "failed";

/** 兼容 v1 / v2 / v3 的 `npx skills` 锁文件版本号。 */
export type NpxSkillLockVersion = 1 | 2 | 3;

/** 锁文件中单个 Skill 条目的原始字段集合（兼容 v1 / v2 / v3 schema）。 */
export interface NpxSkillLockEntry {
  source?: string;
  sourceType?: string;
  sourceUrl?: string;
  skillPath?: string;
  computedHash?: string;
  skillFolderHash?: string;
  commit?: string;
  branch?: string;
  ref?: string;
  installedAt?: string;
  updatedAt?: string;
}

/** 标准化后的 `skills-lock.json` / `.skill-lock.json` 文档结构。 */
export interface NpxSkillLockDocument {
  version: NpxSkillLockVersion;
  skills: Record<string, NpxSkillLockEntry>;
}

/** 扫描发现单个锁文件或目录来源的摘要信息。 */
export interface NpxSkillLockSourceSummary {
  path: string;
  scope: NpxSkillLockScope;
  version?: NpxSkillLockVersion;
  entryCount: number;
  error?: string;
}

/** 扫描 `npx skills` 锁文件与目录的输入参数。 */
export interface ScanNpxSkillsRequest {
  /** 显式指定的锁文件路径（`.skill-lock.json` / `skills-lock.json`）或包含锁文件/技能包的目录路径。 */
  lockPath?: string;
  /** 项目根目录路径（用于探测 `<project>/skills-lock.json` 与 `<project>/.agents/skills`）。 */
  projectDir?: string;
  /** 附加的本地物理 Skill 搜索目录列表。 */
  searchDirs?: string[];
  /** 是否自动探测全局锁文件（`~/.agents/.skill-lock.json` 等）；未显式指定 `lockPath` / `projectDir` 时默认为 `true`。 */
  includeGlobal?: boolean;
}

/** 扫描发现并完成本地目录融合与增量冲突比对后的单条 Skill 预览结果。 */
export interface DiscoveredNpxSkillEntry {
  /** 唯一条目标识（用于在多源扫描中精确区分同一名称的不同来源）。 */
  entryId: string;
  /** 锁文件原始键名或物理目录名。 */
  key: string;
  /** 规范化后的目标 Skill 名称（小写 kebab-case）。 */
  name: string;
  /** `SKILL.md` frontmatter 或锁文件中的原始名称。 */
  originalName: string;
  description?: string;
  version?: string;
  author?: string;
  tags?: string[];
  scope: NpxSkillLockScope;
  lockFilePath?: string;
  localDirPath?: string;
  availability: NpxSkillAvailability;
  conflictStatus: NpxSkillConflictStatus;
  existingSkillId?: string;
  existingSkillName?: string;
  source?: string;
  sourceType?: NpxSkillSourceType;
  /** 经协议白名单与脱敏校验后的远端仓库 URL；绝不包含内嵌凭据或本机绝对路径。 */
  sourceUrl?: string;
  sourceDirectory?: string;
  sourceBranch?: string;
  ref?: string;
  computedHash?: string;
  skillFolderHash?: string;
  commit?: string;
  installedAt?: string;
  updatedAt?: string;
  fileCount?: number;
  safetyReport?: SkillSafetyReport;
  /** 当 `availability === "invalid"` 时记录精确的失败原因。 */
  error?: string;
}

/** 扫描 `npx skills` 的汇总统计。 */
export interface ScanNpxSkillsSummary {
  total: number;
  newCount: number;
  conflictCount: number;
  unchangedCount: number;
  localCount: number;
  remoteOnlyCount: number;
  invalidCount: number;
}

/** 扫描 `npx skills` 预览结果。 */
export interface ScanNpxSkillsResult {
  sources: NpxSkillLockSourceSummary[];
  entries: DiscoveredNpxSkillEntry[];
  summary: ScanNpxSkillsSummary;
}

/** 执行 `npx skills` 增量导入的输入参数。 */
export interface ImportNpxSkillsRequest extends ScanNpxSkillsRequest {
  /** 冲突处理策略，默认 `"skip"`。 */
  strategy?: NpxSkillConflictStrategy;
  /** 可选精确条目标识白名单（对应 `DiscoveredNpxSkillEntry.entryId`），用于在跨多锁文件场景中精确区分同名条目。 */
  entryIds?: string[];
  /** 可选白名单：仅导入名称或锁文件键名命中的条目。 */
  skillNames?: string[];
  /** 是否允许对缺失本地目录的 `remote-only` 条目发起安全远端拉取，默认 `false`。 */
  includeRemote?: boolean;
  /** 是否仅执行干跑预览而不落盘或修改数据库，默认 `false`。 */
  dryRun?: boolean;
}

/** 单条 `npx skills` 条目导入执行结果。 */
export interface ImportNpxSkillItemResult {
  entryId: string;
  key: string;
  name: string;
  finalName?: string;
  action: NpxSkillImportItemAction;
  conflictStatus: NpxSkillConflictStatus;
  availability: NpxSkillAvailability;
  skillId?: string;
  managedRepoPath?: string;
  sourceUrl?: string;
  safetyLevel?: SkillSafetyLevel;
  error?: string;
}

/** 执行 `npx skills` 导入的汇总统计。 */
export interface ImportNpxSkillsSummary {
  total: number;
  imported: number;
  overwritten: number;
  renamed: number;
  skipped: number;
  failed: number;
}

/** 执行 `npx skills` 导入的结果。 */
export interface ImportNpxSkillsResult {
  dryRun: boolean;
  strategy: NpxSkillConflictStrategy;
  sources: NpxSkillLockSourceSummary[];
  items: ImportNpxSkillItemResult[];
  summary: ImportNpxSkillsSummary;
}

/** 反向导出 `skills-lock.json` 的输入参数。 */
export interface ExportNpxSkillsLockRequest {
  /** 按 Skill ID 过滤导出集合（可选）。 */
  skillIds?: string[];
  /** 按 Skill 名称过滤导出集合（可选）。 */
  skillNames?: string[];
  /** 可选输出文件路径；提供时将原子写入该文件。 */
  outputPath?: string;
  /** 当 `outputPath` 已存在时是否允许覆盖，默认 `false`。 */
  overwrite?: boolean;
}

/** 反向导出时跳过的 Skill 记录。 */
export interface SkippedNpxSkillExportItem {
  id: string;
  name: string;
  reason: string;
}

/** 反向导出 `skills-lock.json` 的结果。 */
export interface ExportNpxSkillsLockResult {
  document: NpxSkillLockDocument;
  json: string;
  exportedCount: number;
  outputPath?: string;
  skippedSkills: SkippedNpxSkillExportItem[];
}
