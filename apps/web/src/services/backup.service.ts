import { WebSkillStorage } from "./skill-storage.js";
import { getWebSkillPackagePath } from "./skill-workspace.js";
import {
  skillVersionPayloadEntry,
  getSkillVersionPayloadPath,
} from "@prompthub/core/skill-version-files";
import { getSkillsDir } from "../runtime-paths.js";
import type { CanonicalEntryMutation } from "@prompthub/core/canonical-entry-publication";
import { publishSqliteEntries } from "@prompthub/core/sqlite-entry-publication";
import { getRootDir } from "../runtime-paths.js";
import {
  FolderDB,
  PromptDB,
  PromptOutputFormatDB,
  PromptRelationDB,
  SkillMetadataDB,
} from "@prompthub/db";
import {
  decodeSkillFileSnapshot,
  hasEncodedSkillSnapshots,
  SKILL_SNAPSHOT_SYNC_VERSION,
} from "@prompthub/shared/utils/skill-file-snapshot";
import type {
  AgentAssetFilesSnapshot,
  AgentAssetStoreSourcesSnapshot,
  Folder,
  McpLibraryFile,
  OutputFormatItem,
  PluginLibraryFile,
  PluginPackageSnapshot,
  Prompt,
  PromptRelation,
  PromptVersion,
  RuleBackupRecord,
  Settings,
  Skill,
  SkillFileSnapshot,
  SkillSafetyReport,
  SkillVersion,
} from "@prompthub/shared";
import { getServerDatabase } from "../database.js";
import {
  readAgentAssetsSnapshot,
  writeAgentAssetsSnapshotFromPayload,
} from "./agent-assets-sync.js";
import { SettingsService } from "./settings.service.js";
import {
  exportRuleBackupRecords,
  prepareRuleBackupImport,
  validateRuleWorkspaceSnapshotPaths,
} from "./rule-workspace.js";
import {
  collectSkillWorkspaceFiles,
  prepareWebSkillPackage,
  validateSkillWorkspaceSnapshotPaths,
} from "./skill-workspace.js";

export interface BackupActor {
  userId: string;
  role: "admin" | "user";
}

const VISIBILITY_PRIVATE = "private";
const VISIBILITY_SHARED = "shared";
const ROLE_ADMIN = "admin";
const ERR_RESTORE_FOLDER_FORBIDDEN =
  "Cannot restore Folder owned by another user";
const ERR_RESTORE_PROMPT_FORBIDDEN =
  "Cannot restore Prompt owned by another user";
const ERR_RESTORE_PROMPT_VERSION_FORBIDDEN =
  "Cannot restore Prompt version owned by another user";
const ERR_RESTORE_PROMPT_RELATION_FORBIDDEN =
  "Cannot restore Prompt relation owned by another user";
const ERR_RESTORE_OUTPUT_FORMAT_FORBIDDEN =
  "Cannot restore output format item owned by another user";
const ERR_RESTORE_SKILL_FORBIDDEN =
  "Cannot restore Skill owned by another user";
const ERR_RESTORE_SKILL_VERSION_FORBIDDEN =
  "Cannot restore Skill version owned by another user";

/**
 * 备份导入或同步合并命中跨租户或无权写入的既有资源时抛出的权限错误。
 */
export class BackupPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupPermissionError";
  }
}

export interface WebBackupPayload {
  version: string;
  exportedAt: string;
  prompts: Prompt[];
  promptVersions: PromptVersion[];
  versions?: PromptVersion[];
  folders: Folder[];
  rules?: RuleBackupRecord[];
  skills: Skill[];
  skillVersions: SkillVersion[];
  skillFiles?: Record<string, SkillFileSnapshot[]>;
  promptRelations?: PromptRelation[];
  outputFormatItems?: OutputFormatItem[];
  mcpLibrary?: McpLibraryFile;
  pluginLibrary?: PluginLibraryFile;
  pluginPackages?: PluginPackageSnapshot[];
  storeSources?: AgentAssetStoreSourcesSnapshot;
  agentAssetFiles?: AgentAssetFilesSnapshot;
  settings: Settings;
  settingsUpdatedAt?: string;
}

export interface BackupImportResult {
  promptsImported: number;
  foldersImported: number;
  rulesImported: number;
  skillsImported: number;
  promptRelationsImported?: number;
  promptRelationsSkipped?: number;
  outputFormatItemsImported?: number;
  outputFormatItemsSkipped?: number;
  mcpServersImported?: number;
  pluginsImported?: number;
  settingsUpdated: boolean;
}

export interface BackupImportOptions {
  forceSettingsImport?: boolean;
}

interface OwnedRecordRow {
  id: string;
  owner_user_id: string | null;
  visibility: "private" | "shared";
}

type PromptRecordRow = OwnedRecordRow;
type FolderRecordRow = OwnedRecordRow;
type SkillRecordRow = OwnedRecordRow;

interface DependencyImportStats {
  imported: number;
  skipped: number;
}

export class BackupService {
  private readonly db = getServerDatabase();
  private readonly promptDb = new PromptDB(this.db);
  private readonly promptRelationDb = new PromptRelationDB(this.db);
  private readonly promptOutputFormatDb = new PromptOutputFormatDB(this.db);
  private readonly folderDb = new FolderDB(this.db);
  private readonly skillDb = new WebSkillStorage(this.db);
  private readonly skillMetadata = new SkillMetadataDB(this.db);
  private readonly settingsService = new SettingsService();

  export(actor: BackupActor): WebBackupPayload {
    const prompts = this.listVisiblePrompts(actor);
    const promptVersions = prompts
      .flatMap((prompt) => this.promptDb.getVersions(prompt.id))
      .map((version) => ({
        ...version,
        createdAt: this.normalizeIsoTimestamp(version.createdAt),
      }));
    const folders = this.listVisibleFolders(actor);
    const skills = this.listVisibleSkills(actor);
    const skillVersions = skills
      .flatMap((skill) => this.skillDb.getVersions(skill.id))
      .map((version) => ({
        ...version,
        createdAt: this.normalizeIsoTimestamp(version.createdAt),
      }));
    const skillFiles = collectSkillWorkspaceFiles(skills);
    const visiblePromptIds = new Set(prompts.map((prompt) => prompt.id));
    const promptRelations = this.filterPromptRelations(
      this.promptRelationDb.list(),
      visiblePromptIds,
    );
    const outputFormatItems = this.filterOutputFormatItems(
      this.promptOutputFormatDb.list(),
      visiblePromptIds,
    );
    const settings = this.settingsService.get(actor.userId);
    const agentAssets = readAgentAssetsSnapshot(actor.userId);

    return {
      version: hasEncodedSkillSnapshots({ skillFiles, skillVersions })
        ? SKILL_SNAPSHOT_SYNC_VERSION
        : "web-backup-v2",
      exportedAt: new Date().toISOString(),
      prompts,
      promptVersions,
      versions: promptVersions,
      folders,
      rules: exportRuleBackupRecords(actor.userId),
      skills,
      skillVersions,
      skillFiles,
      promptRelations,
      outputFormatItems,
      mcpLibrary: agentAssets.mcpLibrary,
      pluginLibrary: agentAssets.pluginLibrary,
      pluginPackages: agentAssets.pluginPackages,
      storeSources: agentAssets.storeSources,
      agentAssetFiles: agentAssets.agentAssetFiles,
      settings,
      // An untouched default snapshot predates every user edit without writing defaults on read.
      settingsUpdatedAt:
        this.settingsService.getUpdatedAt(actor.userId) ??
        new Date(0).toISOString(),
    };
  }

  import(
    actor: BackupActor,
    payload: WebBackupPayload,
    options?: BackupImportOptions,
  ): BackupImportResult {
    validateSkillWorkspaceSnapshotPaths(
      payload.skills,
      payload.skillVersions,
      payload.skillFiles,
    );
    validateRuleWorkspaceSnapshotPaths(actor.userId, payload.rules ?? []);

    const skillPublication = this.prepareSkillImport(actor, payload);
    const rulePublication = prepareRuleBackupImport(
      actor.userId,
      payload.rules ?? [],
    );
    let result: BackupImportResult | undefined;
    publishSqliteEntries(this.db, {
      rootPath: getRootDir(),
      operationKey: "web-backup-import",
      entries: [...rulePublication.entries, ...skillPublication.entries],
      commit: () => {
        let promptsImported = 0;
        let foldersImported = 0;
        const rulesImported = payload.rules?.length ?? 0;
        let skillsImported = 0;

        const folderDepths = this.buildFolderDepthMap(payload.folders);
        const folders = [...payload.folders].sort(
          (left, right) =>
            (folderDepths.get(left.id) ?? 0) -
            (folderDepths.get(right.id) ?? 0),
        );

        for (const folder of folders) {
          if (this.mergeFolder(actor, folder)) {
            foldersImported += 1;
          }
        }

        const orderedPrompts = this.orderPromptsByParentDepth(payload.prompts);

        for (const prompt of orderedPrompts) {
          if (this.mergePrompt(actor, prompt)) {
            promptsImported += 1;
          }
        }

        this.mergePromptVersions(actor, payload);
        const promptRelations = this.mergePromptRelations(
          actor,
          payload.promptRelations ?? [],
        );
        const outputFormatItems = this.mergeOutputFormatItems(
          actor,
          payload.outputFormatItems ?? [],
        );

        for (const skill of skillPublication.skills) {
          this.skillMetadata.insertSkillDirect(skill);
          skillsImported += 1;
        }

        this.mergeSkillVersions(skillPublication.skillVersions);

        rulePublication.commit();

        const settingsUpdated = this.mergeSettings(actor, payload, options);

        result = {
          promptsImported,
          foldersImported,
          rulesImported,
          skillsImported,
          ...(payload.promptRelations?.length
            ? {
                promptRelationsImported: promptRelations.imported,
                promptRelationsSkipped: promptRelations.skipped,
              }
            : {}),
          ...(payload.outputFormatItems?.length
            ? {
                outputFormatItemsImported: outputFormatItems.imported,
                outputFormatItemsSkipped: outputFormatItems.skipped,
              }
            : {}),
          mcpServersImported: payload.mcpLibrary?.servers.length ?? 0,
          pluginsImported: payload.pluginLibrary?.plugins.length ?? 0,
          settingsUpdated,
        };
      },
    });
    writeAgentAssetsSnapshotFromPayload(actor.userId, payload);

    if (!result) throw new Error("Backup import did not produce a result");
    return result;
  }

  private listVisiblePrompts(actor: BackupActor): Prompt[] {
    const includeShared = actor.role === "admin";
    const rows = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM prompts WHERE (owner_user_id = ? AND visibility = ?) OR (? = 1 AND visibility = ?) ORDER BY updated_at DESC",
      )
      .all(
        actor.userId,
        "private",
        includeShared ? 1 : 0,
        "shared",
      ) as PromptRecordRow[];

    const prompts: Prompt[] = [];

    for (const row of rows) {
      const prompt = this.promptDb.getById(row.id);
      if (!prompt) {
        continue;
      }

      prompts.push({
        ...prompt,
        ownerUserId: row.owner_user_id ?? undefined,
        visibility: row.visibility,
        createdAt: this.normalizeIsoTimestamp(prompt.createdAt),
        updatedAt: this.normalizeIsoTimestamp(prompt.updatedAt),
      });
    }

    return prompts;
  }

  private listVisibleFolders(actor: BackupActor): Folder[] {
    const includeShared = actor.role === "admin";
    const rows = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM folders WHERE (owner_user_id = ? AND visibility = ?) OR (? = 1 AND visibility = ?) ORDER BY sort_order ASC",
      )
      .all(
        actor.userId,
        "private",
        includeShared ? 1 : 0,
        "shared",
      ) as FolderRecordRow[];

    const folders: Folder[] = [];

    for (const row of rows) {
      const folder = this.folderDb.getById(row.id);
      if (!folder) {
        continue;
      }

      folders.push({
        ...folder,
        ownerUserId: row.owner_user_id ?? undefined,
        visibility: row.visibility,
        createdAt: this.normalizeIsoTimestamp(folder.createdAt),
        updatedAt: this.normalizeIsoTimestamp(folder.updatedAt),
      });
    }

    return folders;
  }

  private listVisibleSkills(actor: BackupActor): Skill[] {
    const includeShared = actor.role === "admin";
    const rows = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM skills WHERE (owner_user_id = ? AND visibility = ?) OR (? = 1 AND visibility = ?) ORDER BY updated_at DESC",
      )
      .all(
        actor.userId,
        "private",
        includeShared ? 1 : 0,
        "shared",
      ) as SkillRecordRow[];

    const skills: Skill[] = [];

    for (const row of rows) {
      const skill = this.skillDb.getById(row.id);
      if (!skill) {
        continue;
      }

      skills.push({
        ...skill,
        ownerUserId: row.owner_user_id ?? undefined,
        visibility: row.visibility,
      });
    }

    return skills;
  }

  private buildFolderDepthMap(folders: Folder[]): Map<string, number> {
    const folderById = new Map(folders.map((folder) => [folder.id, folder]));
    const depths = new Map<string, number>();
    const visiting = new Set<string>();

    const getDepth = (folder: Folder): number => {
      const cachedDepth = depths.get(folder.id);
      if (cachedDepth !== undefined) {
        return cachedDepth;
      }
      if (visiting.has(folder.id)) {
        throw new Error(
          `Invalid folder hierarchy: parent cycle at ${folder.id}`,
        );
      }

      visiting.add(folder.id);
      try {
        const parent = folder.parentId
          ? folderById.get(folder.parentId)
          : undefined;
        const depth = parent ? getDepth(parent) + 1 : 0;
        depths.set(folder.id, depth);
        return depth;
      } finally {
        visiting.delete(folder.id);
      }
    };

    for (const folder of folders) {
      getDepth(folder);
    }

    return depths;
  }

  private resolveVisibility(
    actor: BackupActor,
    visibility: "private" | "shared" | undefined,
  ): "private" | "shared" {
    if (visibility === "shared" && actor.role === "admin") {
      return "shared";
    }
    return "private";
  }

  private shouldReplaceByTimestamp(
    existing: string | number | undefined,
    incoming: string | number | undefined,
  ): boolean {
    if (existing === undefined) {
      return true;
    }

    const existingTime = this.toMillis(existing);
    const incomingTime = this.toMillis(incoming);
    if (incomingTime == null) {
      return false;
    }
    if (existingTime == null) {
      return true;
    }
    return incomingTime >= existingTime;
  }

  private toMillis(value: string | number | undefined): number | null {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value !== "string" || !value.trim()) {
      return null;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /**
   * 判定当前操作者是否具备既有记录的写入权限。
   * 共享记录仅允许管理员维护，私有记录仅允许归属者本人维护。
   *
   * @param actor - 当前认证用户上下文
   * @param row - 既有记录的归属与可见性行
   * @returns 具备写权限返回 `true`，否则返回 `false`
   * @throws {never} 本方法仅做内存权限判定，不抛出异常
   */
  private canWriteRecord(
    actor: BackupActor,
    row: OwnedRecordRow,
  ): boolean {
    if (row.visibility === VISIBILITY_SHARED) {
      return actor.role === ROLE_ADMIN;
    }

    return row.owner_user_id === actor.userId;
  }

  /**
   * 判定当前操作者是否具备既有记录的只读访问权限。
   *
   * @param actor - 当前认证用户上下文
   * @param row - 既有记录的归属与可见性行
   * @returns 可读返回 `true`，否则返回 `false`
   * @throws {never} 本方法仅做内存权限判定，不抛出异常
   */
  private canReadRecord(
    actor: BackupActor,
    row: OwnedRecordRow,
  ): boolean {
    if (row.visibility === VISIBILITY_SHARED) {
      return true;
    }

    return row.owner_user_id === actor.userId;
  }

  /**
   * 按 ID 查询文件夹归属与可见性行。
   *
   * @param folderId - 文件夹 ID
   * @returns 匹配行或 `null`
   * @throws {Error} SQLite 查询失败时向上抛出异常
   */
  private getFolderRow(folderId: string): FolderRecordRow | null {
    const row = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM folders WHERE id = ?",
      )
      .get(folderId) as FolderRecordRow | undefined;

    return row ?? null;
  }

  /**
   * 按 ID 查询 Prompt 归属与可见性行。
   *
   * @param promptId - Prompt ID
   * @returns 匹配行或 `null`
   * @throws {Error} SQLite 查询失败时向上抛出异常
   */
  private getPromptRow(promptId: string): PromptRecordRow | null {
    const row = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM prompts WHERE id = ?",
      )
      .get(promptId) as PromptRecordRow | undefined;

    return row ?? null;
  }

  /**
   * 按 ID 查询 Skill 归属与可见性行。
   *
   * @param skillId - Skill ID
   * @returns 匹配行或 `null`
   * @throws {Error} SQLite 查询失败时向上抛出异常
   */
  private getSkillRow(skillId: string): SkillRecordRow | null {
    const row = this.db
      .prepare(
        "SELECT id, owner_user_id, visibility FROM skills WHERE id = ?",
      )
      .get(skillId) as SkillRecordRow | undefined;

    return row ?? null;
  }

  /**
   * 校验待挂载的父目录/目标目录是否属于当前操作者可写且与子记录可见性一致。
   *
   * @param actor - 当前认证用户上下文
   * @param folderId - 目标目录 ID
   * @param targetVisibility - 子记录的目标可见性
   * @returns 允许挂载返回 `true`，否则返回 `false`
   * @throws {Error} SQLite 查询失败时向上抛出异常
   */
  private canLinkFolder(
    actor: BackupActor,
    folderId: string | null | undefined,
    targetVisibility: "private" | "shared",
  ): boolean {
    if (!folderId) {
      return false;
    }

    const row = this.getFolderRow(folderId);
    if (!row) {
      return false;
    }

    if (!this.canWriteRecord(actor, row)) {
      return false;
    }

    return row.visibility === targetVisibility;
  }

  /**
   * 校验待挂载的父 Prompt 是否属于当前操作者可写且与子 Prompt 可见性一致。
   *
   * @param actor - 当前认证用户上下文
   * @param promptId - 父 Prompt ID
   * @param targetVisibility - 子 Prompt 的目标可见性
   * @returns 允许挂载返回 `true`，否则返回 `false`
   * @throws {Error} SQLite 查询失败时向上抛出异常
   */
  private canLinkPrompt(
    actor: BackupActor,
    promptId: string | null | undefined,
    targetVisibility: "private" | "shared",
  ): boolean {
    if (!promptId) {
      return false;
    }

    const row = this.getPromptRow(promptId);
    if (!row) {
      return false;
    }

    if (!this.canWriteRecord(actor, row)) {
      return false;
    }

    return row.visibility === targetVisibility;
  }

  /**
   * 按父子层级深度对导入 Prompt 排序，确保合法父 Prompt 先于子 Prompt 落库。
   *
   * @param prompts - 导入批次中的 Prompt 列表
   * @returns 父节点在前的排序副本
   * @throws {never} 遇到循环引用时安全回退深度 0，不抛出异常
   */
  private orderPromptsByParentDepth(prompts: Prompt[]): Prompt[] {
    const promptById = new Map(prompts.map((item) => [item.id, item]));
    const depths = new Map<string, number>();
    const visiting = new Set<string>();

    const getDepth = (item: Prompt): number => {
      const cached = depths.get(item.id);
      if (cached !== undefined) {
        return cached;
      }

      if (visiting.has(item.id)) {
        return 0;
      }

      visiting.add(item.id);
      let depth = 0;
      if (item.parentId) {
        const parent = promptById.get(item.parentId);
        if (parent) {
          depth = getDepth(parent) + 1;
        }
      }
      visiting.delete(item.id);
      depths.set(item.id, depth);
      return depth;
    };

    for (const item of prompts) {
      getDepth(item);
    }

    return [...prompts].sort(
      (left, right) => (depths.get(left.id) ?? 0) - (depths.get(right.id) ?? 0),
    );
  }

  private mergeFolder(actor: BackupActor, folder: Folder): boolean {
    const existingRow = this.getFolderRow(folder.id);
    if (existingRow && !this.canWriteRecord(actor, existingRow)) {
      throw new BackupPermissionError(ERR_RESTORE_FOLDER_FORBIDDEN);
    }

    const existing = this.folderDb.getById(folder.id);
    if (
      existing &&
      !this.shouldReplaceByTimestamp(existing.updatedAt, folder.updatedAt)
    ) {
      return false;
    }

    let visibility = this.resolveVisibility(actor, folder.visibility);
    let ownerUserId = actor.userId;
    if (existingRow) {
      visibility = existingRow.visibility;
      if (existingRow.owner_user_id) {
        ownerUserId = existingRow.owner_user_id;
      }
    }

    let parentId: string | undefined;
    if (
      folder.parentId &&
      folder.parentId !== folder.id &&
      this.canLinkFolder(actor, folder.parentId, visibility)
    ) {
      parentId = folder.parentId;
    }

    let resolvedHideInAll: boolean;
    if (typeof folder.hideInAll === "boolean") {
      resolvedHideInAll = folder.hideInAll;
    } else if (existing) {
      resolvedHideInAll = existing.hideInAll === true;
    } else {
      resolvedHideInAll = false;
    }

    this.folderDb.insertFolderDirect({
      ...folder,
      ownerUserId,
      parentId,
      visibility,
      isPrivate: folder.isPrivate ?? false,
      hideInAll: resolvedHideInAll,
    });
    return true;
  }

  private mergePrompt(actor: BackupActor, prompt: Prompt): boolean {
    const existingRow = this.getPromptRow(prompt.id);
    if (existingRow && !this.canWriteRecord(actor, existingRow)) {
      throw new BackupPermissionError(ERR_RESTORE_PROMPT_FORBIDDEN);
    }

    const existing = this.promptDb.getById(prompt.id);
    if (
      existing &&
      !this.shouldReplaceByTimestamp(existing.updatedAt, prompt.updatedAt)
    ) {
      return false;
    }

    let visibility = this.resolveVisibility(actor, prompt.visibility);
    let ownerUserId = actor.userId;
    if (existingRow) {
      visibility = existingRow.visibility;
      if (existingRow.owner_user_id) {
        ownerUserId = existingRow.owner_user_id;
      }
    }

    let folderId: string | null = null;
    if (
      prompt.folderId &&
      this.canLinkFolder(actor, prompt.folderId, visibility)
    ) {
      folderId = prompt.folderId;
    }

    let parentId: string | null = null;
    if (
      prompt.parentId &&
      prompt.parentId !== prompt.id &&
      this.canLinkPrompt(actor, prompt.parentId, visibility)
    ) {
      parentId = prompt.parentId;
    }

    this.promptDb.insertPromptDirect({
      ...prompt,
      ownerUserId,
      folderId,
      parentId,
      visibility,
    });
    return true;
  }

  private mergePromptVersions(
    actor: BackupActor,
    payload: WebBackupPayload,
  ): void {
    let promptVersions = payload.promptVersions;
    if (promptVersions.length === 0) {
      promptVersions = payload.versions ?? [];
    }

    for (const version of promptVersions) {
      const promptRow = this.getPromptRow(version.promptId);
      if (!promptRow) {
        continue;
      }

      if (!this.canWriteRecord(actor, promptRow)) {
        throw new BackupPermissionError(ERR_RESTORE_PROMPT_VERSION_FORBIDDEN);
      }

      const existingById = this.db
        .prepare("SELECT prompt_id FROM prompt_versions WHERE id = ?")
        .get(version.id) as { prompt_id: string } | undefined;

      if (existingById && existingById.prompt_id !== version.promptId) {
        throw new BackupPermissionError(ERR_RESTORE_PROMPT_VERSION_FORBIDDEN);
      }

      const existing = this.db
        .prepare(
          "SELECT id, created_at FROM prompt_versions WHERE prompt_id = ? AND version = ?",
        )
        .get(version.promptId, version.version) as
        | { id: string; created_at: number }
        | undefined;

      if (existing) {
        const incomingCreatedAt = this.toMillis(version.createdAt);
        if (
          !this.shouldReplaceByTimestamp(
            existing.created_at,
            incomingCreatedAt ?? undefined,
          )
        ) {
          continue;
        }
        this.db
          .prepare(
            "DELETE FROM prompt_versions WHERE prompt_id = ? AND version = ?",
          )
          .run(version.promptId, version.version);
      }

      this.promptDb.insertVersionDirect(version);
    }
  }

  private filterPromptRelations(
    relations: PromptRelation[],
    promptIds: Set<string>,
  ): PromptRelation[] | undefined {
    const valid = relations.filter(
      (relation) =>
        relation.sourcePromptId !== relation.targetPromptId &&
        promptIds.has(relation.sourcePromptId) &&
        promptIds.has(relation.targetPromptId),
    );
    return valid.length > 0 ? valid : undefined;
  }

  private filterOutputFormatItems(
    items: OutputFormatItem[],
    promptIds: Set<string>,
  ): OutputFormatItem[] | undefined {
    const valid = items.filter(
      (item) =>
        promptIds.has(item.sourcePromptId) &&
        (item.targetPromptId === null || promptIds.has(item.targetPromptId)),
    );
    return valid.length > 0 ? valid : undefined;
  }

  private mergePromptRelations(
    actor: BackupActor,
    relations: PromptRelation[],
  ): DependencyImportStats {
    const stats: DependencyImportStats = { imported: 0, skipped: 0 };

    for (const relation of relations) {
      if (relation.sourcePromptId === relation.targetPromptId) {
        stats.skipped += 1;
        continue;
      }

      const sourceRow = this.getPromptRow(relation.sourcePromptId);
      const targetRow = this.getPromptRow(relation.targetPromptId);

      if (
        (sourceRow && !this.canWriteRecord(actor, sourceRow)) ||
        (targetRow && !this.canWriteRecord(actor, targetRow))
      ) {
        throw new BackupPermissionError(ERR_RESTORE_PROMPT_RELATION_FORBIDDEN);
      }

      if (!sourceRow || !targetRow) {
        stats.skipped += 1;
        continue;
      }

      if (sourceRow.visibility !== targetRow.visibility) {
        stats.skipped += 1;
        continue;
      }

      const existing = this.promptRelationDb.getById(relation.id);
      if (existing) {
        const existingSource = this.getPromptRow(existing.sourcePromptId);
        const existingTarget = this.getPromptRow(existing.targetPromptId);
        if (
          (existingSource && !this.canWriteRecord(actor, existingSource)) ||
          (existingTarget && !this.canWriteRecord(actor, existingTarget))
        ) {
          throw new BackupPermissionError(
            ERR_RESTORE_PROMPT_RELATION_FORBIDDEN,
          );
        }

        if (
          !this.shouldReplaceByTimestamp(existing.updatedAt, relation.updatedAt)
        ) {
          stats.skipped += 1;
          continue;
        }
      }

      this.promptRelationDb.insertRelationDirect(relation);
      stats.imported += 1;
    }

    return stats;
  }

  private mergeOutputFormatItems(
    actor: BackupActor,
    items: OutputFormatItem[],
  ): DependencyImportStats {
    const stats: DependencyImportStats = { imported: 0, skipped: 0 };

    for (const item of items) {
      const sourceRow = this.getPromptRow(item.sourcePromptId);
      let targetRow: PromptRecordRow | null = null;
      if (item.targetPromptId !== null) {
        targetRow = this.getPromptRow(item.targetPromptId);
      }

      if (
        (sourceRow && !this.canWriteRecord(actor, sourceRow)) ||
        (targetRow && !this.canWriteRecord(actor, targetRow))
      ) {
        throw new BackupPermissionError(ERR_RESTORE_OUTPUT_FORMAT_FORBIDDEN);
      }

      if (!sourceRow || (item.targetPromptId !== null && !targetRow)) {
        stats.skipped += 1;
        continue;
      }

      if (targetRow && sourceRow.visibility !== targetRow.visibility) {
        stats.skipped += 1;
        continue;
      }

      const existing = this.promptOutputFormatDb.getById(item.id);
      if (existing) {
        const existingSource = this.getPromptRow(existing.sourcePromptId);
        let existingTarget: PromptRecordRow | null = null;
        if (existing.targetPromptId !== null) {
          existingTarget = this.getPromptRow(existing.targetPromptId);
        }

        if (
          (existingSource && !this.canWriteRecord(actor, existingSource)) ||
          (existingTarget && !this.canWriteRecord(actor, existingTarget))
        ) {
          throw new BackupPermissionError(ERR_RESTORE_OUTPUT_FORMAT_FORBIDDEN);
        }

        if (!this.shouldReplaceByTimestamp(existing.updatedAt, item.updatedAt)) {
          stats.skipped += 1;
          continue;
        }
      }

      this.promptOutputFormatDb.insertItemDirect(item);
      stats.imported += 1;
    }

    return stats;
  }

  private prepareSkillImport(
    actor: BackupActor,
    payload: WebBackupPayload,
  ): {
    skills: Skill[];
    skillVersions: SkillVersion[];
    entries: CanonicalEntryMutation[];
  } {
    const skills: Skill[] = [];
    const entries: CanonicalEntryMutation[] = [];
    const selected = new Set<string>();
    for (const skill of payload.skills) {
      const existingRow = this.getSkillRow(skill.id);
      if (existingRow && !this.canWriteRecord(actor, existingRow)) {
        throw new BackupPermissionError(ERR_RESTORE_SKILL_FORBIDDEN);
      }

      const existing = this.skillDb.getById(skill.id);
      if (
        existing &&
        !this.shouldReplaceByTimestamp(existing.updated_at, skill.updated_at)
      ) {
        continue;
      }

      const files = payload.skillFiles?.[skill.id];
      const entrypoint = files?.find(
        (file) => file.relativePath.toLowerCase() === "skill.md",
      );
      let content = skill.instructions ?? skill.content;
      if (entrypoint) {
        content = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(decodeSkillFileSnapshot(entrypoint));
      }

      let resolvedVisibility = this.resolveVisibility(actor, skill.visibility);
      let resolvedOwnerUserId = actor.userId;
      if (existingRow) {
        resolvedVisibility = existingRow.visibility;
        if (existingRow.owner_user_id) {
          resolvedOwnerUserId = existingRow.owner_user_id;
        }
      }

      const imported = {
        ...skill,
        content,
        instructions: content,
        ownerUserId: resolvedOwnerUserId,
        visibility: resolvedVisibility,
        local_repo_path: getWebSkillPackagePath(skill.id),
      };
      skills.push(imported);
      selected.add(skill.id);
      entries.push(prepareWebSkillPackage(imported, files, !existing));
    }
    const skillVersions = payload.skillVersions.filter((version) => {
      const targetSkillRow = this.getSkillRow(version.skillId);
      if (targetSkillRow && !this.canWriteRecord(actor, targetSkillRow)) {
        throw new BackupPermissionError(ERR_RESTORE_SKILL_VERSION_FORBIDDEN);
      }

      const existingById = this.db
        .prepare("SELECT skill_id FROM skill_versions WHERE id = ?")
        .get(version.id) as { skill_id: string } | undefined;
      if (existingById && existingById.skill_id !== version.skillId) {
        throw new BackupPermissionError(ERR_RESTORE_SKILL_VERSION_FORBIDDEN);
      }

      if (!selected.has(version.skillId)) {
        return false;
      }

      const existing = this.skillDb.getVersion(
        version.skillId,
        version.version,
      );
      if (
        existing &&
        !this.shouldReplaceByTimestamp(
          this.toMillis(existing.createdAt) ?? undefined,
          this.toMillis(version.createdAt) ?? undefined,
        )
      ) {
        return false;
      }

      if (existing && existing.id !== version.id) {
        entries.push({
          targetPath: getSkillVersionPayloadPath(
            existing.skillId,
            existing.id,
            getSkillsDir(),
          ),
          delete: true,
        });
      }

      entries.push(
        skillVersionPayloadEntry(version, getSkillsDir(), getRootDir()),
      );
      return true;
    });
    return { skills, entries, skillVersions };
  }

  private mergeSkillVersions(versions: SkillVersion[]): void {
    for (const version of versions) {
      const resolvedSkillId = version.skillId;
      const existing = this.db
        .prepare(
          "SELECT id, created_at FROM skill_versions WHERE skill_id = ? AND version = ?",
        )
        .get(resolvedSkillId, version.version) as
        | { id: string; created_at: number }
        | undefined;

      if (existing) {
        const incomingCreatedAt = this.toMillis(version.createdAt);
        if (
          !this.shouldReplaceByTimestamp(
            existing.created_at,
            incomingCreatedAt ?? undefined,
          )
        ) {
          continue;
        }
        this.db
          .prepare(
            "DELETE FROM skill_versions WHERE skill_id = ? AND version = ?",
          )
          .run(resolvedSkillId, version.version);
      }

      this.skillMetadata.insertVersionDirect({
        ...version,
        skillId: resolvedSkillId,
      });
    }
  }

  private mergeSettings(
    actor: BackupActor,
    payload: WebBackupPayload,
    options?: BackupImportOptions,
  ): boolean {
    const localUpdatedAt = this.settingsService.getUpdatedAt(actor.userId);
    if (
      !options?.forceSettingsImport &&
      localUpdatedAt &&
      payload.settingsUpdatedAt &&
      !this.shouldReplaceByTimestamp(localUpdatedAt, payload.settingsUpdatedAt)
    ) {
      return false;
    }

    let resolvedDefaultFolderId: string | undefined;
    if (payload.settings.defaultFolderId) {
      const folderRow = this.getFolderRow(payload.settings.defaultFolderId);
      if (folderRow && this.canReadRecord(actor, folderRow)) {
        resolvedDefaultFolderId = payload.settings.defaultFolderId;
      }
    }

    this.settingsService.set(actor.userId, {
      ...payload.settings,
      defaultFolderId: resolvedDefaultFolderId,
    });
    return true;
  }

  private cloneSafetyReport(report: SkillSafetyReport): SkillSafetyReport {
    return {
      ...report,
      findings: report.findings.map((finding) => ({ ...finding })),
    };
  }

  private normalizeIsoTimestamp(value: string | number): string {
    return typeof value === "number" ? new Date(value).toISOString() : value;
  }
}
