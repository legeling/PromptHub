import {
  FolderDB,
  PromptDB,
  PromptOutputFormatDB,
  PromptRelationDB,
  buildPromptKeywordFilterSql,
  computeUnboundPromptMediaCandidates,
  containsNullByte,
  escapeSqlLikePattern,
  extractPromptMediaReferences,
  hasPromptMediaCandidates,
  readPromptDeleteMediaCandidates,
  type PromptMediaFileSet,
} from '@prompthub/db';
import { reclaimUnreferencedPromptMediaSync } from '@prompthub/core';
import type {
  CreateOutputFormatItemDTO,
  CreatePromptDTO,
  CreatePromptRelationDTO,
  OutputFormatItem,
  OutputFormatItemQuery,
  Prompt,
  PromptRelation,
  PromptRelationQuery,
  PromptSummary,
  PromptTagDeleteResult,
  PromptType,
  PromptVersion,
  SearchQuery,
  UpdateOutputFormatItemDTO,
  UpdatePromptDTO,
  UpdatePromptRelationDTO,
} from '@prompthub/shared';
import { getServerDatabase } from '../database.js';
import { getRootDir, getSkillsDir } from '../runtime-paths.js';
import { ErrorCode } from '../utils/response.js';
import { normalizeMediaFileName } from './media-filename.js';
import { getMediaDir } from './media-workspace.js';
import { syncPromptWorkspaceFromDatabase } from './prompt-workspace.js';

export interface PromptActor {
  userId: string;
  role: 'admin' | 'user';
}

interface PromptRow {
  id: string;
  owner_user_id: string | null;
  visibility: 'private' | 'shared';
}

interface PromptSummaryRow extends PromptRow {
  title: string;
  description: string | null;
  prompt_type: Prompt['promptType'] | null;
  tags: string | null;
  folder_id: string | null;
  parent_id: string | null;
  sort_order: number | null;
  images: string | null;
  videos: string | null;
  is_favorite: number;
  is_pinned: number;
  current_version: number;
  usage_count: number;
  source: string | null;
  created_at: number;
  updated_at: number;
}

interface PromptListRow extends PromptSummaryRow {
  system_prompt: string | null;
  system_prompt_en: string | null;
  user_prompt: string;
  user_prompt_en: string | null;
  variables: string | null;
  notes: string | null;
  last_ai_response: string | null;
}

const DEFAULT_PROMPT_TYPE: PromptType = 'text';
const DEFAULT_PROMPT_SORT_ORDER = 0;
const DEFAULT_LIST_OFFSET = 0;

/**
 * 列表投影严格只选 `PromptSummary` 所需的 19 个元数据列，
 * 与 `packages/db/src/prompt.ts` 的 `getAllMeta()` 保持字段对齐，
 * 刻意不投影大文本与大 JSON 列（user_prompt / system_prompt / notes / last_ai_response / variables）。
 */
const PROMPT_SUMMARY_SELECT_COLUMNS = [
  'id',
  'owner_user_id',
  'visibility',
  'title',
  'description',
  'prompt_type',
  'tags',
  'folder_id',
  'parent_id',
  'sort_order',
  'images',
  'videos',
  'is_favorite',
  'is_pinned',
  'usage_count',
  'source',
  'current_version',
  'created_at',
  'updated_at',
].join(', ');

const PROMPT_FULL_SELECT_COLUMNS = [
  PROMPT_SUMMARY_SELECT_COLUMNS,
  'system_prompt',
  'system_prompt_en',
  'user_prompt',
  'user_prompt_en',
  'variables',
  'notes',
  'last_ai_response',
].join(', ');

interface PromptTagRow extends PromptRow {
  tags: string | null;
}

interface FolderRow {
  id: string;
  owner_user_id: string | null;
  visibility: 'private' | 'shared';
}

export class PromptServiceError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 500,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PromptServiceError';
  }
}

export interface PromptDiffResult {
  from: PromptVersion;
  to: PromptVersion;
  fields: Array<{
    field: 'systemPrompt' | 'systemPromptEn' | 'userPrompt' | 'userPromptEn' | 'variables' | 'aiResponse';
    from: string;
    to: string;
  }>;
}

export interface PromptListResult {
  items: Prompt[];
  total: number;
}

export interface PromptSummaryListResult {
  items: PromptSummary[];
  total: number;
}

function parseJsonArray<T>(value: string | null | undefined): T[] {
  return JSON.parse(value || '[]') as T[];
}

function resolvePromptType(rawType: Prompt['promptType'] | null): PromptType {
  if (rawType) {
    return rawType;
  }

  return DEFAULT_PROMPT_TYPE;
}

export class PromptService {
  private readonly db = getServerDatabase();
  private readonly promptDb = new PromptDB(this.db);
  private readonly relationDb = new PromptRelationDB(this.db);
  private readonly outputFormatDb = new PromptOutputFormatDB(this.db);

  create(actor: PromptActor, data: CreatePromptDTO): Prompt {
    // Upstream #219: when the client omits visibility for a folder assignment,
    // derive it from the target folder instead of forcing the private default
    // into a guaranteed 422 mismatch. Inference never escalates actor
    // permissions: a non-admin targeting a shared folder keeps the original
    // 422 validation failure instead of surfacing a different error class.
    const visibility =
      data.visibility ?? this.resolveInferredVisibility(actor, data.folderId, 'private', 'create');
    this.assertCanCreate(actor, visibility);
    this.assertFolderAllowed(actor, data.folderId ?? undefined, visibility);
    this.assertMediaReferencesAllowed(data.images, 'image');
    this.assertMediaReferencesAllowed(data.videos, 'video');

    return this.db.transaction(() => {
      const prompt = this.promptDb.create(data);
      this.db
        .prepare('UPDATE prompts SET owner_user_id = ?, visibility = ? WHERE id = ?')
        .run(actor.userId, visibility, prompt.id);

      return this.getById(actor, prompt.id);
    })();
  }

  /**
   * 查询当前用户可见的完整 Prompt 列表（含正文、变量、备注与 AI 响应）。
   *
   * 保留给导出、同步与显式请求完整记录的调用方，避免破坏既有全量契约。
   *
   * @param actor - 当前认证用户上下文
   * @param query - 列表筛选、排序与分页参数
   * @returns 完整 Prompt 列表及过滤后总条数
   * @throws {PromptServiceError} 查询执行异常时向上传播
   */
  list(actor: PromptActor, query: SearchQuery): PromptListResult {
    return this.listWithProjection<PromptListRow, Prompt>(
      actor,
      query,
      PROMPT_FULL_SELECT_COLUMNS,
      (row) => this.rowToPrompt(row),
    );
  }

  /**
   * 查询当前用户可见的轻量 PromptSummary 列表投影。
   *
   * SQL 层仅投影列表视图所需的元数据列，不读取也不返回正文、变量、备注与 AI 响应；
   * WHERE 条件仍共用同一过滤逻辑，因此权限隔离、正文关键词召回、排序与分页语义与全量列表一致。
   *
   * @param actor - 当前认证用户上下文
   * @param query - 列表筛选、排序与分页参数
   * @returns 轻量 PromptSummary 列表及过滤后总条数
   * @throws {PromptServiceError} 查询执行异常时向上传播
   */
  listSummaries(actor: PromptActor, query: SearchQuery): PromptSummaryListResult {
    return this.listWithProjection<PromptSummaryRow, PromptSummary>(
      actor,
      query,
      PROMPT_SUMMARY_SELECT_COLUMNS,
      (row) => this.rowToPromptSummary(row),
    );
  }

  getById(actor: PromptActor, id: string): Prompt {
    const row = this.getRow(id);
    if (!row) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }

    this.assertCanRead(actor, row);

    const prompt = this.promptDb.getById(id);
    if (!prompt) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }

    return {
      ...prompt,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  update(actor: PromptActor, id: string, data: UpdatePromptDTO): Prompt {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    const existing = this.promptDb.getById(id);
    if (!existing) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }
    const nextFolderId = data.folderId !== undefined ? data.folderId : existing.folderId;
    // Upstream #219: derive visibility from the destination folder when the
    // update actually moves the prompt and the client sent no explicit
    // visibility. Folder-preserving edits keep the stored visibility as-is,
    // and inference never escalates actor permissions.
    const folderIsChanging = nextFolderId !== existing.folderId;
    const nextVisibility =
      data.visibility ??
      (folderIsChanging
        ? this.resolveInferredVisibility(actor, nextFolderId, row.visibility, 'update')
        : row.visibility);
    if (nextVisibility !== row.visibility && actor.role !== 'admin') {
      throw new PromptServiceError(
        403,
        ErrorCode.FORBIDDEN,
        'Only admin can change shared visibility',
      );
    }

    this.assertFolderAllowed(actor, nextFolderId ?? undefined, nextVisibility);
    this.assertMediaReferencesAllowed(data.images, 'image');
    this.assertMediaReferencesAllowed(data.videos, 'video');

    const tracksMediaChange = data.images !== undefined || data.videos !== undefined;
    let beforeMedia: PromptMediaFileSet | null = null;
    if (tracksMediaChange) {
      beforeMedia = extractPromptMediaReferences(existing);
    }

    const updated = this.db.transaction(() => {
      const prompt = this.promptDb.update(id, data);
      if (!prompt) {
        throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
      }

      if (nextVisibility !== row.visibility) {
        this.db.prepare('UPDATE prompts SET visibility = ? WHERE id = ?').run(nextVisibility, id);
      }

      return this.getById(actor, id);
    })();

    if (beforeMedia !== null) {
      const candidates = computeUnboundPromptMediaCandidates(
        beforeMedia,
        extractPromptMediaReferences(updated),
      );
      if (hasPromptMediaCandidates(candidates)) {
        const mediaOwnerUserId = row.owner_user_id ?? actor.userId;
        this.reclaimUnboundMedia(mediaOwnerUserId, candidates);
      }
    }

    return updated;
  }

  delete(actor: PromptActor, id: string): void {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    const beforeMedia = readPromptDeleteMediaCandidates(this.db, id);
    const deleted = this.promptDb.delete(id);
    if (!deleted) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }

    const candidates = computeUnboundPromptMediaCandidates(beforeMedia);
    if (hasPromptMediaCandidates(candidates)) {
      const mediaOwnerUserId = row.owner_user_id ?? actor.userId;
      this.reclaimUnboundMedia(mediaOwnerUserId, candidates);
    }
  }

  move(actor: PromptActor, id: string, parentId: string | null, order: number): Prompt {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    if (parentId !== null) {
      const parent = this.getRequiredRow(parentId);
      this.assertCanWrite(actor, parent);
      this.assertMatchingVisibility(row, parent, 'Prompt parent visibility must match prompt visibility');
    }

    try {
      this.promptDb.movePrompt(id, parentId, order);
    } catch (error) {
      throw new PromptServiceError(
        422,
        ErrorCode.VALIDATION_ERROR,
        error instanceof Error ? error.message : 'Unable to move prompt',
      );
    }

    return this.getById(actor, id);
  }

  createRelation(actor: PromptActor, data: CreatePromptRelationDTO): PromptRelation {
    this.assertRelationEndpointsWritable(actor, data.sourcePromptId, data.targetPromptId);
    return this.runRelationMutation(() => this.relationDb.create(data));
  }

  listRelations(actor: PromptActor, query: PromptRelationQuery = {}): PromptRelation[] {
    if (query.promptId) {
      this.assertCanRead(actor, this.getRequiredRow(query.promptId));
    }

    return this.relationDb.list(query).filter((relation) => this.canReadRelation(actor, relation));
  }

  updateRelation(actor: PromptActor, id: string, data: UpdatePromptRelationDTO): PromptRelation {
    const relation = this.getRequiredRelation(id);
    this.assertRelationEndpointsWritable(actor, relation.sourcePromptId, relation.targetPromptId);

    return this.runRelationMutation(() => this.relationDb.update(id, data));
  }

  deleteRelation(actor: PromptActor, id: string): void {
    const relation = this.getRequiredRelation(id);
    this.assertRelationEndpointsWritable(actor, relation.sourcePromptId, relation.targetPromptId);
    this.relationDb.delete(id);
  }

  createOutputFormat(actor: PromptActor, data: CreateOutputFormatItemDTO): OutputFormatItem {
    this.assertOutputEndpointsWritable(actor, data.sourcePromptId, data.targetPromptId);
    return this.runOutputFormatMutation(() => this.outputFormatDb.create(data));
  }

  listOutputFormats(actor: PromptActor, query: OutputFormatItemQuery = {}): OutputFormatItem[] {
    if (query.sourcePromptId) {
      this.assertCanRead(actor, this.getRequiredRow(query.sourcePromptId));
    }

    return this.outputFormatDb.list(query).filter((item) => this.canReadOutputFormat(actor, item));
  }

  updateOutputFormat(actor: PromptActor, id: string, data: UpdateOutputFormatItemDTO): OutputFormatItem {
    const item = this.getRequiredOutputFormat(id);
    this.assertOutputEndpointsWritable(actor, item.sourcePromptId, item.targetPromptId);
    return this.runOutputFormatMutation(() => this.outputFormatDb.update(id, data));
  }

  deleteOutputFormat(actor: PromptActor, id: string): void {
    const item = this.getRequiredOutputFormat(id);
    this.assertOutputEndpointsWritable(actor, item.sourcePromptId, item.targetPromptId);
    this.outputFormatDb.delete(id);
  }

  reorderOutputFormat(actor: PromptActor, sourcePromptId: string, itemId: string, sortOrder: number): void {
    const item = this.getRequiredOutputFormat(itemId);
    if (item.sourcePromptId !== sourcePromptId) {
      throw new PromptServiceError(422, ErrorCode.VALIDATION_ERROR, 'Output format item source does not match');
    }
    this.assertOutputEndpointsWritable(actor, item.sourcePromptId, item.targetPromptId);
    this.outputFormatDb.reorder(sourcePromptId, itemId, sortOrder);
  }

  insertDirect(actor: PromptActor, prompt: Prompt): Prompt {
    const visibility = prompt.visibility ?? 'private';
    this.assertCanCreate(actor, visibility);

    const existing = this.getRow(prompt.id);
    if (existing) this.assertCanWrite(actor, existing);
    this.assertFolderAllowed(actor, prompt.folderId ?? undefined, visibility);
    this.promptDb.insertPromptDirect({
      ...prompt,
      ownerUserId: actor.userId,
      visibility,
    });

    return this.getById(actor, prompt.id);
  }

  duplicate(actor: PromptActor, id: string): Prompt {
    const existing = this.getById(actor, id);
    const folderId = this.getCopyFolderId(actor, existing.folderId ?? undefined);

    const duplicated = this.promptDb.create({
      title: `${existing.title} (Copy)`,
      description: existing.description ?? undefined,
      promptType: existing.promptType,
      systemPrompt: existing.systemPrompt ?? undefined,
      systemPromptEn: existing.systemPromptEn ?? undefined,
      userPrompt: existing.userPrompt,
      userPromptEn: existing.userPromptEn ?? undefined,
      variables: existing.variables,
      tags: existing.tags,
      folderId,
      images: existing.images,
      videos: existing.videos,
      source: existing.source ?? undefined,
      notes: existing.notes ?? undefined,
    });

    this.db
      .prepare('UPDATE prompts SET owner_user_id = ?, visibility = ? WHERE id = ?')
      .run(actor.userId, 'private', duplicated.id);

    return this.getById(actor, duplicated.id);
  }

  /**
   * 仅递增指定可读 Prompt 的 `usage_count` 并返回最新记录，严格不修改 `updated_at` 或内容。
   * 共享 Prompt 允许所有已认证用户复制并计数，私有 Prompt 仅归属者可读可计数。
   *
   * @param actor - 当前认证用户上下文
   * @param id - Prompt ID
   * @returns 递增计数后的完整 Prompt
   * @throws {PromptServiceError} 当 Prompt 不存在或无可读权限时抛出 404
   */
  incrementUsage(actor: PromptActor, id: string): Prompt {
    const row = this.getRequiredRow(id);
    this.assertCanRead(actor, row);

    const updated = this.promptDb.incrementUsageAndReturn(id);
    if (!updated) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }

    return {
      ...updated,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
    };
  }

  getVersions(actor: PromptActor, id: string): PromptVersion[] {
    this.getById(actor, id);
    return this.promptDb.getVersions(id);
  }

  createVersion(actor: PromptActor, id: string, note?: string): PromptVersion {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    const version = this.promptDb.createVersion(id, note);
    if (!version) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }

    return version;
  }

  insertVersionDirect(actor: PromptActor, version: PromptVersion): PromptVersion {
    const row = this.getRequiredRow(version.promptId);
    this.assertCanWrite(actor, row);

    return this.promptDb.insertVersionDirect(version);
  }

  deleteVersionById(actor: PromptActor, versionId: string): void {
    const row = this.db
      .prepare(
        `SELECT prompts.id, prompts.owner_user_id, prompts.visibility
         FROM prompt_versions
         JOIN prompts ON prompts.id = prompt_versions.prompt_id
         WHERE prompt_versions.id = ?`,
      )
      .get(versionId) as PromptRow | undefined;

    if (!row) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }

    this.assertCanWrite(actor, row);

    const deleted = this.promptDb.deleteVersion(versionId);
    if (!deleted) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }
  }

  deleteVersion(actor: PromptActor, id: string, versionId: string): void {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    const versionRow = this.db.prepare('SELECT prompt_id FROM prompt_versions WHERE id = ?').get(versionId) as { prompt_id: string }
      | undefined;
    if (!versionRow || versionRow.prompt_id !== id) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }

    const deleted = this.promptDb.deleteVersion(versionId);
    if (!deleted) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }
  }

  rollback(actor: PromptActor, id: string, version: number): Prompt {
    const row = this.getRequiredRow(id);
    this.assertCanWrite(actor, row);

    const prompt = this.promptDb.rollback(id, version);
    if (!prompt) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }

    return this.getById(actor, id);
  }

  diff(actor: PromptActor, id: string, fromVersion: number, toVersion: number): PromptDiffResult {
    this.getById(actor, id);

    const versions = this.promptDb.getVersions(id);
    const from = versions.find((version) => version.version === fromVersion);
    const to = versions.find((version) => version.version === toVersion);

    if (!from || !to) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt version not found');
    }

    const fields: PromptDiffResult['fields'] = [];

    this.pushDiff(fields, 'systemPrompt', from.systemPrompt, to.systemPrompt);
    this.pushDiff(fields, 'systemPromptEn', from.systemPromptEn, to.systemPromptEn);
    this.pushDiff(fields, 'userPrompt', from.userPrompt, to.userPrompt);
    this.pushDiff(fields, 'userPromptEn', from.userPromptEn, to.userPromptEn);
    this.pushDiff(fields, 'variables', JSON.stringify(from.variables), JSON.stringify(to.variables));
    this.pushDiff(fields, 'aiResponse', from.aiResponse, to.aiResponse);

    return { from, to, fields };
  }

  getAllTags(actor: PromptActor): string[] {
    const tagSet = new Set<string>();

    for (const row of this.getTagRowsForRead(actor)) {
      for (const tag of this.parseTags(row.tags)) {
        tagSet.add(tag);
      }
    }

    return Array.from(tagSet).sort((left, right) => left.localeCompare(right));
  }

  renameTag(actor: PromptActor, oldTag: string, newTag: string): void {
    if (!oldTag || !newTag || oldTag === newTag) {
      return;
    }

    this.updateScopedTags(actor, (tags) => {
      if (!tags.includes(oldTag)) {
        return null;
      }

      return Array.from(new Set(tags.map((tag) => (tag === oldTag ? newTag : tag))));
    });
  }

  deleteTag(actor: PromptActor, tag: string): PromptTagDeleteResult {
    return this.db.transaction(() => {
      const referenced = this.getTagRowsForWrite(actor).filter(
        (row) => this.parseTags(row.tags).includes(tag),
      ).length;
      return { deleted: referenced === 0, referenced };
    })();
  }

  syncWorkspace(): void {
    syncPromptWorkspaceFromDatabase(this.promptDb, new FolderDB(this.db));
  }

  /**
   * 使用指定 SQL 列投影与行映射函数执行可见 Prompt 列表查询。
   *
   * 标题排序依赖本地化 `localeCompare`，因此与全量查询保持一致在内存中完成排序与切片；
   * 其他排序字段直接下推到 SQL 执行分页并单独统计过滤后总数。
   *
   * @param actor - 当前认证用户上下文
   * @param query - 列表筛选、排序与分页参数
   * @param selectColumnsSql - SELECT 子句列清单
   * @param mapRow - 数据库行到业务对象的映射函数
   * @returns 列表项与过滤后总条数
   * @throws {Error} 底层 SQLite 查询异常时向上传播
   */
  private listWithProjection<TRow, TItem extends PromptSummary>(
    actor: PromptActor,
    query: SearchQuery,
    selectColumnsSql: string,
    mapRow: (row: TRow) => TItem,
  ): { items: TItem[]; total: number } {
    const hasPagination = query.limit !== undefined || query.offset !== undefined;
    const shouldPageInSql = query.sortBy !== 'title' && hasPagination;
    const rows = this.getVisibleRows<TRow>(
      actor,
      query,
      shouldPageInSql,
      selectColumnsSql,
    );
    const baseData = rows.map((row) => mapRow(row));

    if (shouldPageInSql) {
      return {
        items: baseData,
        total: this.countVisibleRows(actor, query),
      };
    }

    let sorted = baseData;
    if (query.sortBy === 'title') {
      sorted = this.sortPrompts(baseData, query.sortBy, query.sortOrder);
    }

    const total = baseData.length;
    const offset = query.offset ?? DEFAULT_LIST_OFFSET;
    const limit = query.limit ?? sorted.length;

    return {
      items: sorted.slice(offset, offset + limit),
      total,
    };
  }

  private getVisibleRows<TRow>(
    actor: PromptActor,
    query: SearchQuery,
    paginateInSql: boolean,
    selectColumnsSql: string,
  ): TRow[] {
    const filter = this.buildPromptListFilter(actor, query);
    let sql = `SELECT ${selectColumnsSql} FROM prompts WHERE ${filter.whereSql}`;

    if (query.sortBy !== 'title') {
      sql += ` ${this.getPromptListOrderSql(query)}`;
    }

    if (paginateInSql) {
      if (query.limit !== undefined) {
        sql += ' LIMIT ?';
        filter.params.push(query.limit);
      } else {
        sql += ' LIMIT -1';
      }

      if (query.offset !== undefined) {
        sql += ' OFFSET ?';
        filter.params.push(query.offset);
      }
    }

    return this.db.prepare(sql).all(...filter.params) as TRow[];
  }

  private countVisibleRows(actor: PromptActor, query: SearchQuery): number {
    const filter = this.buildPromptListFilter(actor, query);
    const row = this.db
      .prepare(`SELECT COUNT(*) as total FROM prompts WHERE ${filter.whereSql}`)
      .get(...filter.params) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  private buildPromptListFilter(
    actor: PromptActor,
    query: SearchQuery,
  ): {
    whereSql: string;
    params: Array<string | number>;
  } {
    const scope = query.scope ?? 'private';
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (scope === 'private') {
      clauses.push('owner_user_id = ? AND visibility = ?');
      params.push(actor.userId, 'private');
    } else if (scope === 'shared') {
      clauses.push("visibility = 'shared'");
    } else {
      clauses.push('((owner_user_id = ? AND visibility = ?) OR visibility = ?)');
      params.push(actor.userId, 'private', 'shared');
    }

    if (query.keyword) {
      if (containsNullByte(query.keyword)) {
        clauses.push('1 = 0');
      } else {
        const keywordFilter = buildPromptKeywordFilterSql(query.keyword);
        if (keywordFilter) {
          clauses.push(keywordFilter.whereSql);
          params.push(...keywordFilter.params);
        }
      }
    }

    for (const tag of query.tags ?? []) {
      clauses.push("tags LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLikePattern(JSON.stringify(tag))}%`);
    }

    if (query.folderId) {
      clauses.push('folder_id = ?');
      params.push(query.folderId);
    }

    if (query.isFavorite !== undefined) {
      clauses.push('is_favorite = ?');
      params.push(query.isFavorite ? 1 : 0);
    }

    return {
      whereSql: clauses.join(' AND '),
      params,
    };
  }

  private getPromptListOrderSql(query: SearchQuery): string {
    const sortColumn =
      {
        title: 'title',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        usageCount: 'usage_count',
      }[query.sortBy ?? 'updatedAt'] ?? 'updated_at';
    const sortOrder = query.sortOrder === 'asc' ? 'ASC' : 'DESC';
    return `ORDER BY ${sortColumn} ${sortOrder}`;
  }

  /**
   * 将裁剪投影后的数据库行映射为轻量 `PromptSummary`，确保不携带任何正文或大 JSON 字段。
   *
   * @param row - 仅含元数据列的数据库行
   * @returns 列表投影摘要对象
   * @throws {SyntaxError} 持久化 JSON 列（tags/images/videos）损坏时抛出
   */
  private rowToPromptSummary(row: PromptSummaryRow): PromptSummary {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id,
      visibility: row.visibility,
      title: row.title,
      description: row.description,
      promptType: resolvePromptType(row.prompt_type),
      tags: parseJsonArray<string>(row.tags),
      folderId: row.folder_id,
      parentId: row.parent_id,
      order: row.sort_order ?? DEFAULT_PROMPT_SORT_ORDER,
      images: parseJsonArray<string>(row.images),
      videos: parseJsonArray<string>(row.videos),
      isFavorite: row.is_favorite === 1,
      isPinned: row.is_pinned === 1,
      usageCount: row.usage_count,
      source: row.source,
      version: row.current_version,
      currentVersion: row.current_version,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private rowToPrompt(row: PromptListRow): Prompt {
    return {
      ...this.rowToPromptSummary(row),
      systemPrompt: row.system_prompt,
      systemPromptEn: row.system_prompt_en,
      userPrompt: row.user_prompt,
      userPromptEn: row.user_prompt_en,
      variables: parseJsonArray(row.variables),
      notes: row.notes,
      lastAiResponse: row.last_ai_response,
    };
  }

  private getTagRowsForRead(actor: PromptActor): PromptTagRow[] {
    return this.db
      .prepare(
        `SELECT id, owner_user_id, visibility, tags
         FROM prompts
         WHERE tags IS NOT NULL
           AND tags != '[]'
           AND ((owner_user_id = ? AND visibility = ?) OR visibility = ?)
         ORDER BY updated_at DESC`,
      )
      .all(actor.userId, 'private', 'shared') as PromptTagRow[];
  }

  private getTagRowsForWrite(actor: PromptActor): PromptTagRow[] {
    if (actor.role === 'admin') {
      return this.db
        .prepare(
          `SELECT id, owner_user_id, visibility, tags
           FROM prompts
           WHERE tags IS NOT NULL
             AND tags != '[]'
             AND ((owner_user_id = ? AND visibility = ?) OR visibility = ?)
           ORDER BY updated_at DESC`,
        )
        .all(actor.userId, 'private', 'shared') as PromptTagRow[];
    }

    return this.db
      .prepare(
        `SELECT id, owner_user_id, visibility, tags
         FROM prompts
         WHERE tags IS NOT NULL
           AND tags != '[]'
           AND owner_user_id = ?
           AND visibility = ?
         ORDER BY updated_at DESC`,
      )
      .all(actor.userId, 'private') as PromptTagRow[];
  }

  private parseTags(rawTags: string | null): string[] {
    try {
      const tags = JSON.parse(rawTags ?? '[]');
      if (!Array.isArray(tags)) {
        return [];
      }

      return tags
        .filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
        .map((tag) => tag.trim());
    } catch {
      return [];
    }
  }

  private updateScopedTags(actor: PromptActor, update: (tags: string[]) => string[] | null): void {
    const rows = this.getTagRowsForWrite(actor);
    const updateStmt = this.db.prepare(`
      UPDATE prompts
      SET tags = ?, updated_at = ?
      WHERE id = ?
    `);
    const now = Date.now();

    const transaction = this.db.transaction(() => {
      for (const row of rows) {
        const nextTags = update(this.parseTags(row.tags));
        if (!nextTags) {
          continue;
        }

        updateStmt.run(JSON.stringify(nextTags), now, row.id);
        this.promptDb.createVersion(row.id);
      }
    });

    transaction();
  }

  private getRequiredRelation(id: string): PromptRelation {
    const relation = this.relationDb.getById(id);
    if (!relation) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt relation not found');
    }
    return relation;
  }

  private getRequiredOutputFormat(id: string): OutputFormatItem {
    const item = this.outputFormatDb.getById(id);
    if (!item) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Output format item not found');
    }
    return item;
  }

  private assertRelationEndpointsWritable(actor: PromptActor, sourcePromptId: string, targetPromptId: string): void {
    const source = this.getRequiredRow(sourcePromptId);
    const target = this.getRequiredRow(targetPromptId);
    this.assertCanWrite(actor, source);
    this.assertCanWrite(actor, target);
    this.assertMatchingVisibility(source, target, 'Related prompts must have matching visibility');
  }

  private assertOutputEndpointsWritable(
    actor: PromptActor,
    sourcePromptId: string,
    targetPromptId: string | null,
  ): void {
    const source = this.getRequiredRow(sourcePromptId);
    this.assertCanWrite(actor, source);
    if (targetPromptId !== null) {
      const target = this.getRequiredRow(targetPromptId);
      this.assertCanWrite(actor, target);
      this.assertMatchingVisibility(source, target, 'Output format prompts must have matching visibility');
    }
  }

  private assertMatchingVisibility(source: PromptRow, target: PromptRow, message: string): void {
    if (source.visibility !== target.visibility) {
      throw new PromptServiceError(422, ErrorCode.VALIDATION_ERROR, message);
    }
  }

  private canReadRelation(actor: PromptActor, relation: PromptRelation): boolean {
    return (
      this.canReadPrompt(actor, relation.sourcePromptId) && this.canReadPrompt(actor, relation.targetPromptId)
    );
  }

  private canReadOutputFormat(actor: PromptActor, item: OutputFormatItem): boolean {
    return (
      this.canReadPrompt(actor, item.sourcePromptId) &&
      (item.targetPromptId === null || this.canReadPrompt(actor, item.targetPromptId))
    );
  }

  private canReadPrompt(actor: PromptActor, id: string): boolean {
    const row = this.getRow(id);
    return (
      row !== null && (row.visibility === 'shared' || row.owner_user_id === actor.userId)
    );
  }

  private runRelationMutation(mutation: () => PromptRelation | null): PromptRelation {
    try {
      const relation = mutation();
      if (!relation) {
        throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt relation not found');
      }
      return relation;
    } catch (error) {
      if (error instanceof PromptServiceError) {
        throw error;
      }
      throw new PromptServiceError(
        422,
        ErrorCode.VALIDATION_ERROR,
        error instanceof Error ? error.message : 'Unable to update prompt relation',
      );
    }
  }

  private runOutputFormatMutation(mutation: () => OutputFormatItem | null): OutputFormatItem {
    try {
      const item = mutation();
      if (!item) {
        throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Output format item not found');
      }
      return item;
    } catch (error) {
      if (error instanceof PromptServiceError) {
        throw error;
      }
      throw new PromptServiceError(
        422,
        ErrorCode.VALIDATION_ERROR,
        error instanceof Error ? error.message : 'Unable to update output format',
      );
    }
  }

  private getRow(id: string): PromptRow | null {
    const row = this.db.prepare('SELECT id, owner_user_id, visibility FROM prompts WHERE id = ?').get(id) as PromptRow
      | undefined;
    return row ?? null;
  }

  private getRequiredRow(id: string): PromptRow {
    const row = this.getRow(id);
    if (!row) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }
    return row;
  }

  private assertCanCreate(actor: PromptActor, visibility: 'private' | 'shared'): void {
    if (visibility === 'shared' && actor.role !== 'admin') {
      throw new PromptServiceError(403, ErrorCode.FORBIDDEN, 'Only admin can create shared prompts');
    }
  }

  private resolveFolderVisibility(
    folderId: string | null | undefined,
  ): 'private' | 'shared' | undefined {
    if (!folderId) {
      return undefined;
    }
    return this.getFolderRow(folderId)?.visibility ?? undefined;
  }

  /**
   * Folder-derived visibility used when a request omits an explicit value.
   * The derived value is honored only when the actor could legitimately hold
   * it (shared requires admin); otherwise the previous/default visibility is
   * preserved so existing validation errors stay identical.
   */
  private resolveInferredVisibility(
    actor: PromptActor,
    folderId: string | null | undefined,
    fallback: 'private' | 'shared',
    intent: 'create' | 'update',
  ): 'private' | 'shared' {
    const inferred = this.resolveFolderVisibility(folderId);
    if (!inferred || inferred === fallback) {
      return fallback;
    }
    if (intent === 'create' && actor.role !== 'admin' && inferred === 'shared') {
      return fallback;
    }
    if (intent === 'update' && actor.role !== 'admin') {
      return fallback;
    }
    return inferred;
  }

  private getFolderRow(id: string): FolderRow | null {
    const row = this.db.prepare('SELECT id, owner_user_id, visibility FROM folders WHERE id = ?').get(id) as FolderRow
      | undefined;
    return row ?? null;
  }

  private assertFolderAllowed(
    actor: PromptActor,
    folderId: string | undefined,
    visibility: 'private' | 'shared',
  ): void {
    if (!folderId) {
      return;
    }

    const folder = this.getFolderRow(folderId);
    if (!folder) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Folder not found');
    }

    if (folder.visibility === 'private' && folder.owner_user_id !== actor.userId) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Folder not found');
    }

    if (folder.visibility !== visibility) {
      throw new PromptServiceError(
        422,
        ErrorCode.VALIDATION_ERROR,
        'Prompt folder visibility must match prompt visibility',
      );
    }
  }

  private getCopyFolderId(actor: PromptActor, folderId: string | undefined): string | undefined {
    try {
      this.assertFolderAllowed(actor, folderId, 'private');
      return folderId;
    } catch (routeError) {
      if (routeError instanceof PromptServiceError) {
        return undefined;
      }
      throw routeError;
    }
  }

  private assertMediaReferencesAllowed(fileNames: string[] | undefined, label: 'image' | 'video'): void {
    for (const fileName of fileNames ?? []) {
      try {
        normalizeMediaFileName(fileName, `Invalid ${label} filename`);
      } catch {
        throw new PromptServiceError(422, ErrorCode.VALIDATION_ERROR, `Invalid ${label} filename: ${fileName}`);
      }
    }
  }

  /**
   * 在 DB 主事务提交后，安全回收指定用户目录下确认全库零引用的孤儿媒体文件。
   *
   * 回收过程严格非阻断：单文件缺失按幂等处理，I/O 或锁繁忙仅记录告警而不回滚已提交变更。
   *
   * @param mediaOwnerUserId - 对应媒体资产目录归属用户 ID
   * @param candidates - 本次被解绑的规范本地媒体候选集合
   * @throws {never} 所有文件系统异常均在共享回收层内部收敛为告警
   */
  private reclaimUnboundMedia(
    mediaOwnerUserId: string,
    candidates: PromptMediaFileSet,
  ): void {
    reclaimUnreferencedPromptMediaSync({
      database: this.db,
      candidates,
      imagesDir: getMediaDir(mediaOwnerUserId, 'images'),
      videosDir: getMediaDir(mediaOwnerUserId, 'videos'),
      rootPath: getRootDir(),
      skillsDir: getSkillsDir(),
      ownerUserId: mediaOwnerUserId,
      logger: console,
    });
  }

  private assertCanRead(actor: PromptActor, row: PromptRow): void {
    if (row.visibility === 'shared') {
      return;
    }

    if (row.owner_user_id !== actor.userId) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }
  }

  private assertCanWrite(actor: PromptActor, row: PromptRow): void {
    if (row.visibility === 'shared') {
      if (actor.role !== 'admin') {
        throw new PromptServiceError(403, ErrorCode.FORBIDDEN, 'Only admin can modify shared prompts');
      }
      return;
    }

    if (row.owner_user_id !== actor.userId) {
      throw new PromptServiceError(404, ErrorCode.NOT_FOUND, 'Prompt not found');
    }
  }

  private sortPrompts<T extends PromptSummary>(
    prompts: T[],
    sortBy: SearchQuery['sortBy'],
    sortOrder: SearchQuery['sortOrder'],
  ): T[] {
    let direction = -1;
    if (sortOrder === 'asc') {
      direction = 1;
    }

    const copy = [...prompts];

    copy.sort((a, b) => {
      if (sortBy === 'title') {
        return a.title.localeCompare(b.title) * direction;
      }

      if (sortBy === 'usageCount') {
        return (a.usageCount - b.usageCount) * direction;
      }

      if (sortBy === 'createdAt') {
        return (
          (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * direction
        );
      }

      return (
        (new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()) * direction
      );
    });

    return copy;
  }

  private pushDiff(
    fields: PromptDiffResult['fields'],
    field: PromptDiffResult['fields'][number]['field'],
    from: string | null | undefined,
    to: string | null | undefined,
  ): void {
    const fromValue = from ?? '';
    const toValue = to ?? '';

    if (fromValue !== toValue) {
      fields.push({ field, from: fromValue, to: toValue });
    }
  }
}
