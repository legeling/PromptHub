// Database adapter
export { default as DatabaseAdapter } from "./adapter";
export type { default as Database } from "./adapter";

// Schema
export { SettingsDB } from "./settings";
export { PluginDB, PLUGIN_SCHEMA, PLUGIN_SCHEMA_VERSION } from "./plugin";
export type { StoredPluginVersion } from "./plugin";
export { GenerationDB } from "./generation";
export { SCHEMA_TABLES, SCHEMA_INDEXES, SCHEMA } from "./schema";

// Initialization
export {
  initDatabase,
  getDatabase,
  closeDatabase,
  isDatabaseEmpty,
  db,
} from "./init";
export type { InitDatabaseHooks } from "./init";
export {
  createDatabaseSafetyPoint,
  createConsistentDatabaseImage,
  getDatabaseSafetyPointRoot,
  listDatabaseSafetyPoints,
  pruneDatabaseSafetyPoints,
} from "./database-safety-point";
export type {
  DatabaseSafetyPoint,
  DatabaseSafetyPointFile,
  DatabaseSafetyPointManifest,
  DatabaseSafetyPointReason,
  DatabaseSafetyPointRetention,
} from "./database-safety-point";
export {
  cleanupOwnedTemporaryDatabase,
  createOwnedTemporaryDatabasePath,
  OWNED_TEMPORARY_DATABASE_MAX_BASENAME_LENGTH,
  OWNED_TEMPORARY_DATABASE_MAX_LABEL_LENGTH,
} from "./owned-temporary-database";
export {
  CURRENT_DATABASE_SCHEMA_VERSION,
  CURRENT_LEGACY_SCHEMA_MIGRATION_NAMES,
  DATABASE_MIGRATION_MANIFEST,
  getCurrentDatabaseSchemaInvariants,
} from "./database-migration-state";
export {
  recordCurrentDatabaseMigration,
  recordCurrentLegacySchemaMigrations,
} from "./database-migration-state";
export type {
  DatabaseLegacyMigrationManifestEntry,
  DatabaseMigrationManifestEntry,
  DatabaseSchemaInvariants,
} from "./database-migration-state";
export {
  acquireDatabaseClientLease,
  inspectDatabaseClientLeases,
  inspectDatabaseClientLock,
  recoverDatabaseClientLock,
} from "./database-client-lock";
export type {
  DatabaseClientLease,
  DatabaseClientLeaseInspection,
  DatabaseClientLeaseOptions,
  DatabaseLockInspection,
  DatabaseLockRecoveryReason,
  DatabaseLockRecoveryResult,
} from "./database-client-lock";
export {
  acquireDatabaseMigrationIntent,
  DatabaseMigrationBusyError,
} from "./database-migration-intent";
export type {
  DatabaseMigrationIntent,
  DatabaseMigrationIntentOptions,
} from "./database-migration-intent";

// DB classes
export {
  McpDB,
  MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX,
  buildPausedTargetExtrasSecretRef,
} from "./mcp";
export { copyMcpDatabaseState, clearMcpDatabaseState } from "./mcp-transfer";
export {
  MCP_PAUSED_SCHEMA_VERSION,
  MCP_SCHEMA_TABLES,
  migrateMcpServerPaused,
} from "./mcp-schema";
export { PromptDB, buildFtsPhraseQuery } from "./prompt";
export { withoutMediaBusyWait } from "./prompt-media-lock-store";
export {
  PROMPT_MEDIA_RECLAIM_CONFLICT_CODE,
  PromptMediaReclaimConflictError,
  extractPromptWriteMediaRefs,
  hasWaitingPromptMediaWriter,
  republishReclaimedPromptMedia,
  resolvePromptMediaLockScope,
  runPromptMediaTransaction,
  runPromptMediaTransactionAsync,
  tryAcquirePromptMediaReclaimLock,
  waitForInProcessPromptMediaReclaim,
  withPromptMediaWriteLocks,
  type PromptMediaCoordinationOptions,
  type PromptMediaLockPhase,
  type PromptMediaLockRole,
  type PromptMediaLockTarget,
  type PromptMediaReclaimLockHandle,
  type PromptMediaReclaimReceiptOutcome,
  type PromptMediaWritePayload,
} from "./prompt-media-coordination";
export {
  collectReferencedPromptMedia,
  computeUnboundPromptMediaCandidates,
  createEmptyPromptMediaFileSet,
  extractEmbeddedMediaReferencesFromText,
  extractPromptMediaReferences,
  hasPromptMediaCandidates,
  normalizeLocalMediaFileName,
  normalizeMediaComparisonKey,
  readPromptDeleteMediaCandidates,
  readPromptMediaReferencesById,
  resolveReclaimablePromptMedia,
  validateSafeMediaBaseFileName,
  type CollectReferencedPromptMediaOptions,
  type PromptMediaFileSet,
  type PromptMediaKind,
  type ReferencedPromptMediaSet,
} from "./prompt-media-references";
export {
  PROMPT_KEYWORD_SEARCH_COLUMNS,
  buildPromptKeywordFilterSql,
  containsNullByte,
  escapeSqlLikePattern,
  tokenizePromptSearchKeyword,
  type PromptKeywordSqlFilter,
} from "./prompt-search-filter";
export {
  repairPromptVersionConsistency,
  type PromptVersionConsistencyRepair,
} from "./prompt-version-consistency";
export { PromptRelationDB } from "./prompt-relation";
export { PromptOutputFormatDB } from "./prompt-output-format";
export {
  assertOptionalHideInAll,
  FOLDER_HIDE_IN_ALL_SCHEMA_VERSION,
  FolderDB,
  migrateFolderHideInAll,
} from "./folder";
export { SkillDB } from "./skill";
export { SkillMetadataDB } from "./skill-metadata";
export { VersionImportConflictError } from "./version-import";
export { RuleDB } from "./rule";
export { StoragePublicationDB } from "./storage-publication";
export { SyncTargetDB, SYNC_TARGET_SCHEMA_VERSION, type SyncTargetRow } from "./sync-target";
export { AgentProviderProfileDB } from "./agent-provider-profile";
export {
  CanonicalResourceDB,
  type CanonicalResourceRecord,
} from "./canonical-resource";
export { AgentSessionIndexDB } from "./agent-session-index";
export { AgentConversationDB } from "./agent-conversation";
