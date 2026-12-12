/**
 * 集中 Agent 配置备份与历史 `*.prompthub-*` 残留治理的跨层共享 IPC 契约类型。
 * 渲染层仅可接收脱敏元数据、统计摘要与不透明 ID（`backupId`、`previewId`、`entryId`），
 * 严禁包含原始密文、明文凭据正文或内部存储绝对路径。
 */

export interface AgentConfigBackupListRequest {
  /** 可选内置 Agent 平台 ID 过滤条件。 */
  agentId?: string;
}

export interface AgentConfigBackupPublicEntry {
  backupId: string;
  agentId: string;
  entryId: string;
  fileName: string;
  targetFileName: string;
  sourcePath: string | null;
  encrypted: boolean;
  sha256: string | null;
  contentBytes: number | null;
  sizeBytes: number;
  createdAt: string;
  legacy: boolean;
  targetKey: string;
  /** 主进程依据内置平台白名单独立判定的可安全恢复标志。 */
  restorable: boolean;
  /** 是否为同一 `(agentId, targetKey)` 下最新的安全点副本。 */
  isLatestForTarget: boolean;
}

export interface AgentConfigBackupListResponse {
  entries: AgentConfigBackupPublicEntry[];
  totalCount: number;
  totalBytes: number;
  skippedCorruptCount: number;
}

export interface AgentConfigBackupRestoreRequest {
  backupId: string;
}

export interface AgentConfigBackupRestoreResponse {
  restoredBackupId: string;
  agentId: string;
  restoredFileName: string;
  restoredPath: string;
  safetyBackupCreated: boolean;
  safetyBackupId: string | null;
  safetyBackupDeduplicated: boolean;
  contentBytes: number;
  sha256: string;
}

export interface AgentConfigBackupDeleteRequest {
  backupId: string;
  /** 默认 `false`，保护每个目标最新安全点不被误删；仅在用户二次确认后显式传 `true`。 */
  allowDeleteLatest?: boolean;
}

export interface AgentConfigBackupDeleteResponse {
  backupId: string;
  deleted: boolean;
  freedBytes: number;
}

export type AgentLegacyArtifactScopeKind = "builtin-agent" | "project";

export type AgentLegacyArtifactCategory =
  | "protected-marker"
  | "migrate-to-central"
  | "cleanup-stale-temp"
  | "active-in-progress";

export type AgentLegacyArtifactAction =
  | "protect"
  | "migrate"
  | "delete"
  | "skip";

export type AgentLegacyArtifactReason =
  | "protected_ownership_marker"
  | "legacy_config_backup"
  | "exceeds_size_limit"
  | "stale_temp_artifact"
  | "active_temp_artifact";

export type AgentLegacyArtifactExecutionStatus =
  | "migrated"
  | "deleted"
  | "planned"
  | "rejected"
  | "skipped"
  | "failed";

export interface AgentLegacyArtifactPreviewRequest {
  /** 可选受控项目目录列表（主进程强制校验规范路径并拒绝用户 HOME 及其祖先）。 */
  projectDirs?: string[];
}

export interface AgentLegacyArtifactPublicEntry {
  entryId: string;
  agentId: string;
  scopeKind: AgentLegacyArtifactScopeKind;
  filePath: string;
  scanRoot: string;
  fileName: string;
  category: AgentLegacyArtifactCategory;
  recommendedAction: AgentLegacyArtifactAction;
  actionable: boolean;
  reason: AgentLegacyArtifactReason;
  sizeBytes: number;
  modifiedAt: string;
  derivedSourcePath: string | null;
}

export interface AgentLegacyArtifactCategorySummary {
  count: number;
  totalBytes: number;
  actionableCount: number;
  actionableBytes: number;
}

export interface AgentLegacyArtifactPreviewResponse {
  previewId: string;
  expiresAt: string;
  scannedAt: string;
  staleTempAgeMs: number;
  scannedRootCount: number;
  scannedEntryCount: number;
  truncated: boolean;
  skippedUnsafeCount: number;
  entries: AgentLegacyArtifactPublicEntry[];
  summary: {
    totalCount: number;
    totalBytes: number;
    byCategory: Record<
      AgentLegacyArtifactCategory,
      AgentLegacyArtifactCategorySummary
    >;
  };
}

export interface AgentLegacyArtifactExecuteRequest {
  previewId: string;
  selectedItemIds: string[];
  dryRun?: boolean;
}

export interface AgentLegacyArtifactExecutionPublicItemResult {
  entryId: string;
  filePath: string | null;
  agentId: string | null;
  category: AgentLegacyArtifactCategory | null;
  status: AgentLegacyArtifactExecutionStatus;
  freedBytes: number;
  centralBackupId: string | null;
  centralBackupDeduplicated: boolean;
  errorCode: string | null;
}

export interface AgentLegacyArtifactExecuteResponse {
  dryRun: boolean;
  executedAt: string;
  migratedCount: number;
  deletedCount: number;
  plannedCount: number;
  rejectedCount: number;
  skippedCount: number;
  failedCount: number;
  freedBytes: number;
  results: AgentLegacyArtifactExecutionPublicItemResult[];
}
