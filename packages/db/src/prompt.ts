import { matchesPromptUpdateCondition, PROMPT_UPDATE_CONFLICT, type PromptUpdateCondition } from "@prompthub/shared/utils/prompt-update-condition";
import { assertVersionImportMatches } from "./version-import";
import {
  checkPromptMediaBeforeCommit,
  runPromptMediaTransaction,
} from "./prompt-media-coordination";
import {
  buildPromptKeywordFilterSql,
  containsNullByte,
} from "./prompt-search-filter";
import Database from "./adapter";
import { v4 as uuidv4 } from "uuid";
import { assertPromptContent } from "@prompthub/shared/utils/prompt-content";
import type {
  Prompt,
  PromptSummary,
  CreatePromptDTO,
  UpdatePromptDTO,
  SearchQuery,
  PromptVersion,
  PromptType,
  ResourceVisibility,
} from "@prompthub/shared/types";

const DEFAULT_PROMPT_VISIBILITY = "private";

/**
 * Build an FTS5 MATCH expression from a user keyword.
 * 将用户搜索关键词构建为 FTS5 MATCH 表达式。
 *
 * Each whitespace-separated term becomes a quoted phrase (with embedded
 * quotes doubled for FTS5 escaping) and terms are joined with AND, so a
 * query matches records containing every term rather than requiring one
 * exact adjacency. Returns null when nothing searchable remains, letting
 * the caller skip keyword filtering entirely.
 * @throws {never} 只处理字符串。
 */
export function buildFtsPhraseQuery(keyword: string, matchHanTitlePrefix = false): string | null {
  const phrases = keyword
    .trim()
    .split(/\s+/)
    .filter((term) => term.replace(/"/g, "") !== "")
    .map((term) => {
      const literal = `"${term.replace(/"/g, '""')}"`;
      // The default tokenizer keeps adjacent Han characters in a single token.
      // Expand plain terms only, at the start of the title. Keep punctuation literal.
      if (matchHanTitlePrefix && /\p{Script=Han}/u.test(term) && /^[\p{L}\p{N}]+$/u.test(term)) {
        return `(${literal} OR title : ^ ${literal}*)`;
      }
      return literal;
    });

  if (phrases.length === 0) {
    return null;
  }
  return phrases.join(" AND ");
}

interface PromptRow {
  id: string;
  owner_user_id: string | null;
  visibility: string;
  title: string;
  description: string | null;
  prompt_type: PromptType | null;
  system_prompt: string | null;
  system_prompt_en: string | null;
  user_prompt: string;
  user_prompt_en: string | null;
  variables: string | null;
  tags: string | null;
  folder_id: string | null;
  parent_id: string | null;
  sort_order: number;
  images: string | null;
  videos: string | null;
  is_favorite: number;
  is_pinned: number;
  current_version: number;
  usage_count: number;
  source: string | null;
  notes: string | null;
  last_ai_response: string | null;
  created_at: number;
  updated_at: number;
}

interface PromptVersionRow {
  id: string;
  prompt_id: string;
  version: number;
  system_prompt: string | null;
  system_prompt_en: string | null;
  user_prompt: string;
  user_prompt_en: string | null;
  variables: string | null;
  note: string | null;
  ai_response: string | null;
  created_at: number;
}

/**
 * 导入时间为空时沿用原有当前时间语义。
 * @throws {never} 无效时间由下游 SQLite 校验。
 */
function importTime(value?: string | null): number {
  if (value) {
    return new Date(value).getTime();
  }
  return Date.now();
}

/**
 * 调用者显式传入空值表示清空，只有 undefined 表示沿用旧值。
 * @throws {never} 只返回选定字段。
 */
function updatedField<T>(incoming: T | undefined, stored: T): T {
  if (incoming !== undefined) {
    return incoming;
  }
  return stored;
}

/**
 * 检查直接绑定的文本，避免 SQLite 将其截断。
 * @throws {Error} 文本包含空字符。
 */
function assertPromptTextHasNoNullBytes(
  data:
    | CreatePromptDTO
    | UpdatePromptDTO
    | Prompt
    | PromptVersion
    | { note?: string },
): void {
  // JSON-encoded fields escape null bytes; directly bound text would truncate.
  for (const [field, value] of Object.entries(data)) {
    if (typeof value === "string" && value.includes("\0")) {
      throw new Error(`Prompt ${field} must not contain null bytes`);
    }
  }
}

/**
 * 将导入的历史版本转换为可持久化的行。
 * @throws {Error} 文本、时间戳或变量无法表示。
 */
function normalizeImportedPromptVersion(
  version: PromptVersion,
): PromptVersionRow {
  assertPromptTextHasNoNullBytes(version);
  return {
    id: version.id,
    prompt_id: version.promptId,
    version: version.version,
    system_prompt: version.systemPrompt ?? null,
    system_prompt_en: version.systemPromptEn ?? null,
    user_prompt: version.userPrompt,
    user_prompt_en: version.userPromptEn ?? null,
    variables: JSON.stringify(version.variables ?? []),
    note: version.note ?? null,
    ai_response: version.aiResponse ?? null,
    created_at: importTime(version.createdAt),
  };
}

const INSERT_PROMPT_VERSION_SQL = `INSERT INTO prompt_versions (
  id, prompt_id, version, system_prompt, system_prompt_en, user_prompt,
  user_prompt_en, variables, note, ai_response, created_at
) VALUES (
  @id, @prompt_id, @version, @system_prompt, @system_prompt_en, @user_prompt,
  @user_prompt_en, @variables, @note, @ai_response, @created_at
)`;

// Stable-ID import updates must not cascade-delete dependent records.
// 冲突更新时保留既有记录的 owner_user_id（仅在原值为 NULL 时回填）与 visibility，防止直接导入越权改写归属。
const UPSERT_PROMPT_SQL = `INSERT INTO prompts (
  id, owner_user_id, visibility, title, description, prompt_type, system_prompt, system_prompt_en, user_prompt,
  user_prompt_en, variables, tags, folder_id, parent_id, sort_order, images, videos, is_favorite, is_pinned,
  current_version, usage_count, source, notes, last_ai_response, created_at, updated_at
) VALUES (
  @id, @owner_user_id, @visibility, @title, @description, @prompt_type, @system_prompt, @system_prompt_en, @user_prompt,
  @user_prompt_en, @variables, @tags, @folder_id, @parent_id, @sort_order, @images, @videos, @is_favorite, @is_pinned,
  @current_version, @usage_count, @source, @notes, @last_ai_response, @created_at, @updated_at
) ON CONFLICT(id) DO UPDATE SET
  owner_user_id = COALESCE(prompts.owner_user_id, excluded.owner_user_id),
  visibility = prompts.visibility,
  title = excluded.title,
  description = excluded.description,
  prompt_type = excluded.prompt_type,
  system_prompt = excluded.system_prompt,
  system_prompt_en = excluded.system_prompt_en,
  user_prompt = excluded.user_prompt,
  user_prompt_en = excluded.user_prompt_en,
  variables = excluded.variables,
  tags = excluded.tags,
  folder_id = excluded.folder_id,
  parent_id = excluded.parent_id,
  sort_order = excluded.sort_order,
  images = excluded.images,
  videos = excluded.videos,
  is_favorite = excluded.is_favorite,
  is_pinned = excluded.is_pinned,
  current_version = excluded.current_version,
  usage_count = excluded.usage_count,
  source = excluded.source,
  notes = excluded.notes,
  last_ai_response = excluded.last_ai_response,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at`;

export class PromptDB {
  constructor(protected readonly db: Database.Database) {}

  /**
   * Create Prompt
   * 创建 Prompt
   * 首版和正文共享一个提交点，媒体冲突时一起回滚。
   * @throws {Error} 内容不合法、媒体冲突或持久化失败。
   */
  create(data: CreatePromptDTO): Prompt {
    assertPromptTextHasNoNullBytes(data);
    assertPromptContent(data);
    return runPromptMediaTransaction(this.db, () => {
      const prompt = this.createWithInitialVersion(data);
      checkPromptMediaBeforeCommit(this.db, prompt.id, prompt);
      return prompt;
    });
  }

  /**
   * 在调用方事务中写入正文和初始版本。
   * @throws {Error} 插入失败或首版不完整。
   */
  private createWithInitialVersion(data: CreatePromptDTO): Prompt {
    const id = uuidv4();
    const now = Date.now();

    const stmt = this.db.prepare(`
      INSERT INTO prompts (
        id, visibility, title, description, prompt_type, system_prompt, system_prompt_en, user_prompt,
        user_prompt_en, variables, tags, folder_id, parent_id, sort_order, images, videos, source, notes,
        last_ai_response, is_favorite, current_version, usage_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      data.visibility || DEFAULT_PROMPT_VISIBILITY,
      data.title,
      data.description || null,
      data.promptType || "text",
      data.systemPrompt || null,
      data.systemPromptEn || null,
      data.userPrompt,
      data.userPromptEn || null,
      JSON.stringify(data.variables || []),
      JSON.stringify(data.tags || []),
      data.folderId || null,
      data.parentId || null,
      data.order ?? 0,
      JSON.stringify(data.images || []),
      JSON.stringify(data.videos || []),
      data.source || null,
      data.notes || null,
      null,
      0,
      0,
      0,
      now,
      now,
    );

    // Create initial version
    // 创建初始版本
    this.createVersion(id, "Initial version");
    // 初始版本

    return this.getById(id)!;
  }

  /**
   * Get Prompt by ID
   * 根据 ID 获取 Prompt
   * @throws {Error} 查询或行转换失败。
   */
  getById(id: string): Prompt | null {
    const stmt = this.db.prepare("SELECT * FROM prompts WHERE id = ?");
    const row = stmt.get(id) as PromptRow | undefined;
    if (!row) {
      return null;
    }
    return this.rowToPrompt(row);
  }

  /**
   * Get all Prompts
   * 获取所有 Prompt
   * @throws {Error} 查询或行转换失败。
   */
  getAll(): Prompt[] {
    const stmt = this.db.prepare(
      "SELECT * FROM prompts ORDER BY updated_at DESC",
    );
    const rows = stmt.all() as PromptRow[];
    return rows.map((row) => this.rowToPrompt(row));
  }

  /**
   * Get all Prompts as lightweight list summaries.
   *
   * Projects only the fields needed by list / search / kanban / gallery views
   * and deliberately avoids reading the large text columns
   * (user_prompt, system_prompt, notes, last_ai_response) from the rows,
   * keeping the IPC / HTTP list payload small.
   *
   * 获取所有 Prompt 的轻量列表投影：只读列表视图需要的字段，
   * 刻意不读大文本列，缩小列表主路径的传输体积。
   * @throws {Error} 查询或行转换失败。
   */
  getAllMeta(): PromptSummary[] {
    const stmt = this.db.prepare(
      `SELECT
        id, owner_user_id, visibility, title, description, prompt_type,
        tags, folder_id, parent_id, sort_order, images, videos,
        is_favorite, is_pinned, usage_count, source, current_version,
        created_at, updated_at
       FROM prompts ORDER BY updated_at DESC`,
    );
    const rows = stmt.all() as Array<{
      id: string;
      owner_user_id: string | null;
      visibility: string;
      title: string;
      description: string | null;
      prompt_type: PromptType | null;
      tags: string | null;
      folder_id: string | null;
      parent_id: string | null;
      sort_order: number;
      images: string | null;
      videos: string | null;
      is_favorite: number;
      is_pinned: number;
      usage_count: number;
      source: string | null;
      current_version: number;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map((row) => this.rowToPromptSummary(row));
  }

  /**
   * Update Prompt
   * 更新 Prompt
   * Performance optimized: Builds return object in memory instead of re-querying
   * 性能优化：在内存中构建返回对象，而不是重新查询
   * 基于同一快照写入变更，可见性扩大时连同历史版本核验。
   * @throws {Error} 并发版本不符、附件冲突或更新失败。
   */
  update(id: string, data: UpdatePromptDTO, expected?: PromptUpdateCondition): Prompt | null {
    assertPromptTextHasNoNullBytes(data);
    return runPromptMediaTransaction(this.db, () => {
      const current = this.getById(id);
      if (expected !== undefined && !matchesPromptUpdateCondition(current, expected)) {
        throw new Error(PROMPT_UPDATE_CONFLICT);
      }
      if (!current) {
        return null;
      }
      const updated = this.updateExisting(current, data);
      // 变更可见性会把已有媒体暴露给其他用户，需要按最终作用域重新校验。
      if (data.visibility !== undefined && data.visibility !== current.visibility) {
        checkPromptMediaBeforeCommit(this.db, id, updated);
        for (const version of this.getVersions(id)) {
          checkPromptMediaBeforeCommit(this.db, id, version);
        }
      } else {
        checkPromptMediaBeforeCommit(this.db, id, data);
      }
      return updated;
    });
  }

  /**
   * 按已读取的当前记录生成增量并在同一事务中写入新版本。
   * @throws {Error} 正文不可用或持久化失败。
   */
  private updateExisting(existingPrompt: Prompt, data: UpdatePromptDTO): Prompt {
    const id = existingPrompt.id;
    if (data.systemPrompt !== undefined || data.userPrompt !== undefined) {
      assertPromptContent({
        systemPrompt: updatedField(data.systemPrompt, existingPrompt.systemPrompt),
        userPrompt: updatedField(data.userPrompt, existingPrompt.userPrompt),
      });
    }

    // Even two edits in one clock tick must invalidate an older save condition.
    const now = Math.max(Date.now(), Date.parse(existingPrompt.updatedAt) + 1);
    const updates: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [now];

    if (data.title !== undefined) {
      updates.push("title = ?");
      values.push(data.title);
    }
    if (data.visibility !== undefined) {
      updates.push("visibility = ?");
      values.push(data.visibility);
    }
    if (data.description !== undefined) {
      updates.push("description = ?");
      values.push(data.description);
    }
    if (data.promptType !== undefined) {
      updates.push("prompt_type = ?");
      values.push(data.promptType);
    }
    if (data.systemPrompt !== undefined) {
      updates.push("system_prompt = ?");
      values.push(data.systemPrompt);
    }
    if (data.systemPromptEn !== undefined) {
      updates.push("system_prompt_en = ?");
      values.push(data.systemPromptEn);
    }
    if (data.userPrompt !== undefined) {
      updates.push("user_prompt = ?");
      values.push(data.userPrompt);
    }
    if (data.userPromptEn !== undefined) {
      updates.push("user_prompt_en = ?");
      values.push(data.userPromptEn);
    }
    if (data.variables !== undefined) {
      updates.push("variables = ?");
      values.push(JSON.stringify(data.variables));
    }
    if (data.tags !== undefined) {
      updates.push("tags = ?");
      values.push(JSON.stringify(data.tags));
    }
    if (data.folderId !== undefined) {
      updates.push("folder_id = ?");
      values.push(data.folderId);
    }
    if (data.parentId !== undefined) {
      updates.push("parent_id = ?");
      values.push(data.parentId);
    }
    if (data.order !== undefined) {
      updates.push("sort_order = ?");
      values.push(data.order);
    }
    if (data.images !== undefined) {
      updates.push("images = ?");
      values.push(JSON.stringify(data.images));
    }
    if (data.videos !== undefined) {
      updates.push("videos = ?");
      values.push(JSON.stringify(data.videos));
    }
    if (data.isFavorite !== undefined) {
      updates.push("is_favorite = ?");
      values.push(Number(Boolean(data.isFavorite)));
    }
    if (data.isPinned !== undefined) {
      updates.push("is_pinned = ?");
      values.push(Number(Boolean(data.isPinned)));
    }
    if (data.source !== undefined) {
      updates.push("source = ?");
      values.push(data.source);
    }
    if (data.notes !== undefined) {
      updates.push("notes = ?");
      values.push(data.notes);
    }
    if (data.usageCount !== undefined) {
      updates.push("usage_count = ?");
      values.push(data.usageCount);
    }
    if (data.lastAiResponse !== undefined) {
      updates.push("last_ai_response = ?");
      values.push(data.lastAiResponse);
    }

    values.push(id);

    const stmt = this.db.prepare(
      `UPDATE prompts SET ${updates.join(", ")} WHERE id = ?`,
    );
    stmt.run(...values);

    // Create a new version if content changes
    // 如果内容有变化，创建新版本
    if (
      data.systemPrompt !== undefined ||
      data.systemPromptEn !== undefined ||
      data.userPrompt !== undefined ||
      data.userPromptEn !== undefined ||
      data.variables !== undefined
    ) {
      this.createVersion(id);
    }

    // Build updated prompt in memory instead of re-querying (performance optimization)
    // 在内存中构建更新后的 prompt 对象，而不是重新查询（性能优化）
    const updatedPrompt: Prompt = {
      ...existingPrompt,
      updatedAt: new Date(now).toISOString(),
      ...(data.title !== undefined && { title: data.title }),
      ...(data.visibility !== undefined && { visibility: data.visibility }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.promptType !== undefined && { promptType: data.promptType }),
      ...(data.systemPrompt !== undefined && {
        systemPrompt: data.systemPrompt,
      }),
      ...(data.systemPromptEn !== undefined && {
        systemPromptEn: data.systemPromptEn,
      }),
      ...(data.userPrompt !== undefined && { userPrompt: data.userPrompt }),
      ...(data.userPromptEn !== undefined && {
        userPromptEn: data.userPromptEn,
      }),
      ...(data.variables !== undefined && { variables: data.variables }),
      ...(data.tags !== undefined && { tags: data.tags }),
      ...(data.folderId !== undefined && { folderId: data.folderId }),
      ...(data.parentId !== undefined && { parentId: data.parentId }),
      ...(data.order !== undefined && { order: data.order }),
      ...(data.images !== undefined && { images: data.images }),
      ...(data.videos !== undefined && { videos: data.videos }),
      ...(data.isFavorite !== undefined && { isFavorite: data.isFavorite }),
      ...(data.isPinned !== undefined && { isPinned: data.isPinned }),
      ...(data.usageCount !== undefined && { usageCount: data.usageCount }),
      ...(data.source !== undefined && { source: data.source }),
      ...(data.notes !== undefined && { notes: data.notes }),
      ...(data.lastAiResponse !== undefined && {
        lastAiResponse: data.lastAiResponse,
      }),
    };

    if (
      data.systemPrompt !== undefined ||
      data.systemPromptEn !== undefined ||
      data.userPrompt !== undefined ||
      data.userPromptEn !== undefined ||
      data.variables !== undefined
    ) {
      const nextVersion = existingPrompt.currentVersion + 1;
      updatedPrompt.currentVersion = nextVersion;
      updatedPrompt.version = nextVersion;
    }

    return updatedPrompt;
  }

  /**
   * Delete Prompt
   * 删除 Prompt
   * @throws {Error} 数据库执行失败。
   */
  delete(id: string): boolean {
    const stmt = this.db.prepare("DELETE FROM prompts WHERE id = ?");
    const result = stmt.run(id);
    return result.changes > 0;
  }

  /**
   * 按关键词及结构化过滤条件检索 Prompt 完整记录。
   *
   * 关键词过滤与 `searchIds` / 自托管 Web 共用 `buildPromptKeywordFilterSql`，
   * 统一覆盖标题、描述、中英系统/用户提示词、备注与 `tags` JSON 元素，支持中日韩任意子串、
   * 特殊符号转义、空字节拦截及空白多词跨字段严格 AND。保留可选 `matchHanTitlePrefix`
   * 入参仅为维持历史调用方类型兼容。
   *
   * @param query - 检索条件（关键词、可见域、文件夹、收藏、标签、排序与分页）
   * @returns 命中的 Prompt 记录数组；关键词含空字节时直接返回空数组
   * @throws {Error} 底层 SQLite 查询异常时向上传播
   */
  search(query: SearchQuery & { matchHanTitlePrefix?: boolean }): Prompt[] {
    let sql = "SELECT * FROM prompts WHERE 1=1";
    const params: Array<string | number> = [];

    if (query.keyword) {
      if (containsNullByte(query.keyword)) {
        return [];
      }
      const keywordFilter = buildPromptKeywordFilterSql(query.keyword);
      if (keywordFilter !== null) {
        sql += ` AND ${keywordFilter.whereSql}`;
        params.push(...keywordFilter.params);
      }
    }

    if (query.scope && query.scope !== "all") {
      sql += " AND visibility = ?";
      params.push(query.scope);
    }

    if (query.folderId) {
      sql += " AND folder_id = ?";
      params.push(query.folderId);
    }

    if (query.isFavorite !== undefined) {
      sql += " AND is_favorite = ?";
      params.push(Number(Boolean(query.isFavorite)));
    }

    if (query.tags && query.tags.length > 0) {
      // Simple tag match
      // 简单的标签匹配
      const tagConditions = query.tags.map(() => "tags LIKE ?").join(" OR ");
      sql += ` AND (${tagConditions})`;
      params.push(...query.tags.map((tag) => `%"${tag}"%`));
    }

    // Sorting
    // 排序
    const sortBy = query.sortBy || "updatedAt";
    const sortOrder = query.sortOrder || "desc";
    const sortColumn =
      (
        {
          title: "title",
          createdAt: "created_at",
          updatedAt: "updated_at",
          usageCount: "usage_count",
        } as Record<string, string>
      )[sortBy] ?? "updated_at";
    let safeOrder = "DESC";
    if (sortOrder.toUpperCase() === "ASC") {
      safeOrder = "ASC";
    }
    sql += ` ORDER BY ${sortColumn} ${safeOrder}`;

    // Pagination
    // 分页
    if (query.limit) {
      sql += " LIMIT ?";
      params.push(query.limit);
      if (query.offset) {
        sql += " OFFSET ?";
        params.push(query.offset);
      }
    }

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as PromptRow[];
    return rows.map((row) => this.rowToPrompt(row));
  }

  /**
   * 仅按关键词全文检索命中的 Prompt ID 列表（不回传大文本正文）。
   *
   * 覆盖标题、描述、中英系统/用户提示词、备注与标签，支持空白多词 AND 与中日韩任意子串匹配，
   * 且严格只查询 `id` 列，守住桌面列表列裁剪投影的内存与 IPC 载荷收益。
   *
   * @param keyword - 用户输入的搜索关键词
   * @returns 命中的 Prompt ID 数组（按 `updated_at DESC` 排序）；空词或含空字节返回空数组
   * @throws {Error} 底层 SQLite 查询异常时向上传播
   */
  searchIds(keyword: string): string[] {
    if (typeof keyword !== "string") {
      return [];
    }

    if (containsNullByte(keyword)) {
      return [];
    }

    const filter = buildPromptKeywordFilterSql(keyword);
    if (!filter) {
      return [];
    }

    const stmt = this.db.prepare(
      `SELECT id FROM prompts WHERE ${filter.whereSql} ORDER BY updated_at DESC`,
    );
    const rows = stmt.all(...filter.params) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * Increment usage count
   * 增加使用次数
   * @throws {Error} 更新计数失败。
   */
  incrementUsage(id: string): void {
    const stmt = this.db.prepare(
      "UPDATE prompts SET usage_count = usage_count + 1 WHERE id = ?",
    );
    stmt.run(id);
  }

  /**
   * 仅原子递增指定 Prompt 的 `usage_count` 并返回最新记录，严格不修改 `updated_at`。
   * 用于前端复制或快捷使用后同步计数，避免误刷更新时间导致排序跳动。
   *
   * @param id - Prompt ID
   * @returns 更新后的完整 Prompt；若目标不存在则返回 `null`
   * @throws {Error} 底层 SQLite 执行异常时透传
   */
  incrementUsageAndReturn(id: string): Prompt | null {
    const result = this.db
      .prepare("UPDATE prompts SET usage_count = usage_count + 1 WHERE id = ?")
      .run(id);
    if (result.changes === 0) {
      return null;
    }

    return this.getById(id);
  }

  /**
   * Create version
   * 创建版本
   * 在同一写事务读取当前内容，保存历史快照并更新版本号。
   * @throws {Error} 插入、更新或提交前媒体校验失败。
   */
  createVersion(promptId: string, note?: string): PromptVersion | null {
    assertPromptTextHasNoNullBytes({ note });
    return runPromptMediaTransaction(this.db, () => {
      // 直接从同一事务取正文和版本号，等待后重试绝不复用之前的快照。
      const prompt = this.getById(promptId);
      if (!prompt) {
        return null;
      }
      const version = (prompt.currentVersion ?? 0) + 1;
      const id = uuidv4();
      const now = Date.now();

      this.db
        .prepare(
          `
      INSERT INTO prompt_versions (
        id, prompt_id, version, system_prompt, system_prompt_en, user_prompt,
        user_prompt_en, variables, note, ai_response, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
        )
        .run(
          id,
          promptId,
          version,
          prompt.systemPrompt || null,
          prompt.systemPromptEn || null,
          prompt.userPrompt,
          prompt.userPromptEn || null,
          JSON.stringify(prompt.variables),
          note || null,
          prompt.lastAiResponse || null,
          now,
        );

      // Update current version number
      // 更新当前版本号
      this.db
        .prepare("UPDATE prompts SET current_version = ? WHERE id = ?")
        .run(version, promptId);

      const snapshot: PromptVersion = {
        id,
        promptId,
        version,
        systemPrompt: prompt.systemPrompt,
        systemPromptEn: prompt.systemPromptEn,
        userPrompt: prompt.userPrompt,
        userPromptEn: prompt.userPromptEn,
        variables: prompt.variables,
        note: note ?? null,
        aiResponse: prompt.lastAiResponse,
        createdAt: new Date(now).toISOString(),
      };
      checkPromptMediaBeforeCommit(this.db, promptId, snapshot);
      return snapshot;
    });
  }

  /**
   * Get all versions
   * 获取所有版本
   * @throws {Error} 查询或转换失败。
   */
  getVersions(promptId: string): PromptVersion[] {
    const stmt = this.db.prepare(
      "SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC",
    );
    const rows = stmt.all(promptId) as PromptVersionRow[];
    return rows.map((row) => this.rowToVersion(row));
  }

  /**
   * 按标识删除历史记录。
   * @throws {Error} 删除失败。
   */
  deleteVersion(versionId: string): boolean {
    const versionRow = this.db
      .prepare("SELECT version FROM prompt_versions WHERE id = ?")
      .get(versionId) as { version: number } | undefined;
    if (!versionRow || versionRow.version <= 1) {
      return false;
    }

    const stmt = this.db.prepare("DELETE FROM prompt_versions WHERE id = ?");
    const result = stmt.run(versionId);
    return result.changes > 0;
  }

  /**
   * Insert a version row directly (for backup restore).
   * 直接插入版本行（用于备份恢复）。
   * 按稳定标识恢复历史，验证已存在版本的内容一致性。
   * @throws {Error} 历史冲突或版本引用了已回收媒体。
   */
  insertVersionDirect(version: PromptVersion): PromptVersion {
    const row = normalizeImportedPromptVersion(version);
    const candidate = this.rowToVersion(row);
    return runPromptMediaTransaction(this.db, () => {
      // The typed adapter row is normalized before semantic JSON comparison.
      const existing = this.db
        .prepare(
          "SELECT * FROM prompt_versions WHERE id = ? OR (prompt_id = ? AND version = ?)",
        )
        .all(row.id, row.prompt_id, row.version) as PromptVersionRow[];
      if (existing.length > 0) {
        assertVersionImportMatches(
          "Prompt",
          row.id,
          existing.map((value) => this.rowToVersion(value)),
          candidate,
        );
        return this.rowToVersion(existing[0]);
      }
      this.db
        .prepare(INSERT_PROMPT_VERSION_SQL)
        .run(
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [`@${key}`, value]),
          ),
        );
      // Readback catches unsupported text representations before committing.
      const stored = this.db
        .prepare("SELECT * FROM prompt_versions WHERE id = ?")
        .get(row.id) as PromptVersionRow | undefined;
      const persisted: PromptVersion[] = [];
      if (stored) {
        persisted.push(this.rowToVersion(stored));
      }
      assertVersionImportMatches(
        "Prompt",
        row.id,
        persisted,
        candidate,
      );
      checkPromptMediaBeforeCommit(this.db, row.prompt_id, persisted[0]);
      return persisted[0];
    });
  }

  /**
   * 仅恢复流程可原子替换已核准的历史版本，全部共用一次提交。
   * @throws {Error} 任一版本写入失败或含无效媒体引用。
   */
  replaceVersionsForRecovery(versions: readonly PromptVersion[]): void {
    const normalized = versions.map((version) =>
      this.rowToVersion(normalizeImportedPromptVersion(version)),
    );
    // 每个版本登记到同一提交点，任一冲突连同已删除的旧记录一起回滚。
    runPromptMediaTransaction(this.db, () => {
      const remove = this.db.prepare(
        "DELETE FROM prompt_versions WHERE id = ? OR (prompt_id = ? AND version = ?)",
      );
      for (const version of normalized) {
        remove.run(version.id, version.promptId, version.version);
      }
      for (const version of normalized) {
        this.insertVersionDirect(version);
      }
    });
  }

  /**
   * 按稳定标识导入，在写事务最终归属下检查附件。
   * @throws {Error} 记录非法、媒体冲突或导入失败。
   */
  insertPromptDirect(prompt: Prompt): void {
    assertPromptTextHasNoNullBytes(prompt);
    runPromptMediaTransaction(this.db, () => {
      checkPromptMediaBeforeCommit(this.db, prompt.id, prompt);
      this.db.prepare(UPSERT_PROMPT_SQL).run({
        "@id": prompt.id,
        "@owner_user_id": prompt.ownerUserId ?? null,
        "@visibility": prompt.visibility ?? DEFAULT_PROMPT_VISIBILITY,
        "@title": prompt.title,
        "@description": prompt.description ?? null,
        "@prompt_type": prompt.promptType ?? "text",
        "@system_prompt": prompt.systemPrompt ?? null,
        "@system_prompt_en": prompt.systemPromptEn ?? null,
        "@user_prompt": prompt.userPrompt,
        "@user_prompt_en": prompt.userPromptEn ?? null,
        "@variables": JSON.stringify(prompt.variables ?? []),
        "@tags": JSON.stringify(prompt.tags ?? []),
        "@folder_id": prompt.folderId ?? null,
        "@parent_id": prompt.parentId ?? null,
        "@sort_order": prompt.order ?? 0,
        "@images": JSON.stringify(prompt.images ?? []),
        "@videos": JSON.stringify(prompt.videos ?? []),
        "@is_favorite": Number(Boolean(prompt.isFavorite)),
        "@is_pinned": Number(Boolean(prompt.isPinned)),
        "@current_version": prompt.currentVersion ?? prompt.version ?? 1,
        "@usage_count": prompt.usageCount ?? 0,
        "@source": prompt.source ?? null,
        "@notes": prompt.notes ?? null,
        "@last_ai_response": prompt.lastAiResponse ?? null,
        "@created_at": importTime(prompt.createdAt),
        "@updated_at": importTime(prompt.updatedAt),
      });
    });
  }

  /**
   * Rollback to specified version
   * 回滚到指定版本
   * 读取指定历史内容并作为新的修改写入。
   * @throws {Error} 版本内容非法或所引用媒体不可用。
   */
  rollback(promptId: string, version: number): Prompt | null {
    const stmt = this.db.prepare(
      "SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?",
    );
    const row = stmt.get(promptId, version) as PromptVersionRow | undefined;
    if (!row) {
      return null;
    }

    const versionData = this.rowToVersion(row);

    return this.update(promptId, {
      systemPrompt: versionData.systemPrompt ?? undefined,
      systemPromptEn: versionData.systemPromptEn ?? undefined,
      userPrompt: versionData.userPrompt,
      userPromptEn: versionData.userPromptEn ?? undefined,
      variables: versionData.variables,
      lastAiResponse: versionData.aiResponse ?? undefined,
    });
  }

  /**
   * Get all unique tags across all prompts
   * 获取所有唯一的标签
   * @throws {Error} 标签查询失败。
   */
  getAllTags(): string[] {
    const rows = this.db
      .prepare(
        `SELECT tags FROM prompts WHERE tags IS NOT NULL AND tags != '[]'`,
      )
      .all() as { tags: string }[];
    const tagSet = new Set<string>();

    for (const row of rows) {
      try {
        const tags = JSON.parse(row.tags);
        if (!Array.isArray(tags)) {
          continue;
        }
        for (const tag of tags) {
          if (typeof tag === "string" && tag.trim()) {
            tagSet.add(tag.trim());
          }
        }
      } catch {
        // 旧版非法标签行不应使整张标签列表不可读。
        continue;
      }
    }

    // Sort case-insensitively
    return Array.from(tagSet).sort((a, b) => a.localeCompare(b));
  }

  /**
   * Rename a tag across all prompts.
   * Each changed prompt records a real `prompt_versions` row (via createVersion)
   * before its pointer advances, so the canonical graph never carries a
   * `current_version` that has no matching version row.
   * 全局重命名标签：每次变更都新建一条版本行，确保 current_version 有对应行。
   * @throws {Error} 写入或新增版本失败。
   */
  renameTag(oldTag: string, newTag: string): void {
    if (!oldTag || !newTag || oldTag === newTag) {
      return;
    }

    const txn = this.db.transaction(() => {
      // Match parsed values: JSON can encode the same tag with different escapes.
      const rows = this.db
        .prepare(
          `SELECT id, tags FROM prompts WHERE tags IS NOT NULL AND tags != '[]'`,
        )
        .all() as { id: string; tags: string }[];

      const updateStmt = this.db.prepare(`
        UPDATE prompts
        SET tags = ?, updated_at = ?
        WHERE id = ?
      `);

      const now = Date.now();

      for (const row of rows) {
        let tags: unknown;
        try {
          tags = JSON.parse(row.tags);
        } catch {
          // Skip only malformed tag JSON; snapshot/write failures must roll back.
          continue;
        }
        if (Array.isArray(tags) && tags.includes(oldTag)) {
          // Replace oldTag with newTag.
          // If newTag already exists in the array, just remove oldTag (to avoid duplicates)
          const newTags = Array.from(
            new Set(tags.map((value) => {
              if (value === oldTag) {
                return newTag;
              }
              return value;
            })),
          );
          updateStmt.run(JSON.stringify(newTags), now, row.id);
          // Persist a version row then let createVersion advance the pointer.
          this.createVersion(row.id);
        }
      }
    });

    txn();
  }

  /**
   * Delete a tag across all prompts.
   * Each changed prompt records a real `prompt_versions` row (via createVersion)
   * before its pointer advances, so the canonical graph never carries a
   * `current_version` without a matching version row.
   * 全局删除标签：每次删除都同步保留一条新版本行，指针与版本集合保持一致。
   * @throws {Error} 数据库更新或历史写入失败。
   */
  deleteTag(tag: string): void {
    if (!tag) {
      return;
    }

    const txn = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id, tags FROM prompts WHERE tags IS NOT NULL AND tags != '[]'`,
        )
        .all() as { id: string; tags: string }[];

      const updateStmt = this.db.prepare(`
        UPDATE prompts
        SET tags = ?, updated_at = ?
        WHERE id = ?
      `);

      const now = Date.now();

      for (const row of rows) {
        let tags: unknown;
        try {
          tags = JSON.parse(row.tags);
        } catch {
          // Skip only malformed tag JSON; snapshot/write failures must roll back.
          continue;
        }
        if (Array.isArray(tags) && tags.includes(tag)) {
          const newTags = tags.filter((t) => t !== tag);
          updateStmt.run(JSON.stringify(newTags), now, row.id);
          this.createVersion(row.id);
        }
      }
    });

    txn();
  }

  /**
   * Atomically delete a tag only when no prompt currently references it.
   * Runs the reference check and the removal inside one SQLite transaction so
   * a concurrent writer cannot slip a new reference between a separate
   * "count then delete" call pair. Returns how many prompts still reference the
   * tag when deletion is refused (0 when the tag is gone/unreferenced).
   *
   * 事务化：仅当没有任何 prompt 引用该标签时才删除，防止竞态；返回仍引用数。
   * @throws {Error} 读取或事务执行失败。
   */
  deleteTagIfUnreferenced(tag: string): {
    deleted: boolean;
    referenced: number;
  } {
    if (!tag) {
      return {
        deleted: true,
        referenced: 0,
      };
    }

    const result = {
      deleted: false,
      referenced: 0,
    };
    const run = this.db.transaction(() => {
      const rows = this.db
        .prepare(`SELECT id, tags FROM prompts WHERE tags LIKE ?`)
        .all(`%"${tag}"%`) as { id: string; tags: string }[];

      const matched: Array<{ id: string; tags: string[] }> = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.tags ?? "[]") as unknown;
          if (Array.isArray(parsed) && parsed.includes(tag)) {
            matched.push({
              id: row.id,
              tags: parsed as string[],
            });
          }
        } catch {
          // ignore unparseable rows, mirroring deleteTag behavior
        }
      }

      if (matched.length > 0) {
        result.referenced = matched.length;
        return;
      }

      result.deleted = true;
    });
    run();
    return result;
  }

  /**
   * Move a prompt under another prompt, or reorder it within the same level.
   * 移动提示词并整理同级排序。
   * @throws {Error} 目标无效或写入失败。
   */
  movePrompt(
    promptId: string,
    newParentId: string | null,
    newOrder: number,
  ): void {
    if (!Number.isFinite(newOrder) || newOrder < 0) {
      throw new Error("Prompt order must be a non-negative number");
    }
    if (newParentId !== null && newParentId.trim().length === 0) {
      throw new Error("Parent prompt id must be null or a non-empty string");
    }

    const txn = this.db.transaction(() => {
      const current = this.db
        .prepare("SELECT id, parent_id FROM prompts WHERE id = ?")
        .get(promptId) as { id: string; parent_id: string | null } | undefined;

      if (!current) {

        return;

      }

      if (newParentId === promptId) {
        throw new Error("Cannot move a prompt under itself");
      }

      this.assertValidPromptParent(promptId, newParentId);

      const oldParentId = current.parent_id;
      const targetParentId = newParentId ?? null;

      if (oldParentId !== targetParentId) {
        this.rewritePromptSiblingOrder(
          oldParentId,
          this.getPromptSiblingIds(oldParentId).filter((id) => id !== promptId),
        );
      }

      const targetSiblingIds = this.getPromptSiblingIds(targetParentId).filter(
        (id) => id !== promptId,
      );
      const targetIndex = Math.min(
        Math.trunc(newOrder),
        targetSiblingIds.length,
      );
      targetSiblingIds.splice(targetIndex, 0, promptId);
      this.rewritePromptSiblingOrder(
        targetParentId,
        targetSiblingIds,
        promptId,
        Date.now(),
      );

      // Keep the hierarchy and folder scopes aligned: when a prompt is moved
      // under a parent, the whole subtree adopts the parent's folder so folder
      // views never silently flatten the relationship (folder filtering hides
      // the parent → getVisibleParentId drops it → child renders as a root).
      // Moving to the root keeps its own folder untouched.
      if (targetParentId !== null) {
        this.syncPromptSubtreeFolder(promptId, targetParentId, Date.now());
      }
    });

    txn();
  }

  /**
   * Recursively adopt the parent's folder for the moved subtree.
   * 将移动子树的 folder_id 同步为目标父节点的 folder_id；移动到根不动。
   * @throws {Error} 递归更新失败。
   */
  private syncPromptSubtreeFolder(
    promptId: string,
    parentId: string,
    timestamp: number,
  ): void {
    // UNION also terminates malformed cycles; the move's outer transaction
    // keeps hierarchy, sibling order and every descendant folder atomic.
    this.db
      .prepare(
        `
      WITH RECURSIVE subtree(id) AS (
        SELECT id FROM prompts WHERE id = ?
        UNION
        SELECT prompts.id FROM prompts JOIN subtree ON prompts.parent_id = subtree.id
      )
      UPDATE prompts
      SET folder_id = (SELECT folder_id FROM prompts WHERE id = ?), updated_at = ?
      WHERE id IN (SELECT id FROM subtree)
    `,
      )
      .run(promptId, parentId, timestamp);
  }

  /**
   * 拒绝不存在或造成环的父节点。
   * @throws {Error} 父节点选择无效或查询失败。
   */
  private assertValidPromptParent(
    promptId: string,
    parentId: string | null,
  ): void {
    if (parentId === null) {
      return;
    }

    let currentParentId: string | null = parentId;
    const visited = new Set<string>();

    while (currentParentId) {
      if (currentParentId === promptId) {
        throw new Error("Cannot move a prompt under its descendant");
      }
      if (visited.has(currentParentId)) {
        throw new Error("Cannot move prompt into a cyclic hierarchy");
      }
      visited.add(currentParentId);

      const parent = this.db
        .prepare("SELECT parent_id FROM prompts WHERE id = ?")
        .get(currentParentId) as { parent_id: string | null } | undefined;

      if (!parent) {
        throw new Error("Parent prompt does not exist");
      }

      currentParentId = parent.parent_id;
    }
  }

  /**
   * 按显示顺序取得同级提示词标识。
   * @throws {Error} 查询失败。
   */
  private getPromptSiblingIds(parentId: string | null): string[] {
    const rows = this.readSiblings(parentId, "id") as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * 两处兄弟节点读取共享同一排序规则，IS 同时支持根节点和具体父节点。
   * @throws {Error} 查询失败向上抛出。
   */
  private readSiblings(parentId: string | null, fields: "id" | "*"): unknown[] {
    return this.db.prepare(
      `SELECT ${fields} FROM prompts WHERE parent_id IS ? ORDER BY sort_order ASC, updated_at DESC, id ASC`,
    ).all(parentId);
  }

  /**
   * 按输入序列写回同级顺序。
   * @throws {Error} 更新失败。
   */
  private rewritePromptSiblingOrder(
    parentId: string | null,
    orderedIds: string[],
    movedPromptId?: string,
    movedAt?: number,
  ): void {
    const siblingStmt = this.db.prepare(
      "UPDATE prompts SET parent_id = ?, sort_order = ? WHERE id = ?",
    );
    const movedStmt = this.db.prepare(
      "UPDATE prompts SET parent_id = ?, sort_order = ?, updated_at = ? WHERE id = ?",
    );

    orderedIds.forEach((id, index) => {
      if (id === movedPromptId) {
        movedStmt.run(
          parentId,
          index,
          movedAt ?? Date.now(),
          id,
        );
        return;
      }

      siblingStmt.run(parentId, index, id);
    });
  }

  /**
   * Get children of a prompt in stored sibling order.
   * 读取指定父节点的直接子项。
   * @throws {Error} 查询或行转换失败。
   */
  getChildren(parentId: string | null): Prompt[] {
    const rows = this.readSiblings(parentId, "*") as PromptRow[];
    return rows.map((row) => this.rowToPrompt(row));
  }

  /**
   * Convert database row to Prompt object

   * 数据库行转 Prompt 对象
   * @throws {Error} 存储内容无法解析。
   */
  private rowToPrompt(row: PromptRow): Prompt {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id ?? undefined,
      visibility: (row.visibility as ResourceVisibility) ?? DEFAULT_PROMPT_VISIBILITY,
      title: row.title,
      description: row.description,
      promptType: row.prompt_type || "text",
      systemPrompt: row.system_prompt,
      systemPromptEn: row.system_prompt_en,
      userPrompt: row.user_prompt,
      userPromptEn: row.user_prompt_en,
      variables: JSON.parse(row.variables || "[]"),
      tags: JSON.parse(row.tags || "[]"),
      folderId: row.folder_id,
      parentId: row.parent_id,
      order: row.sort_order,
      images: JSON.parse(row.images || "[]"),
      videos: JSON.parse(row.videos || "[]"),
      isFavorite: row.is_favorite === 1,
      isPinned: row.is_pinned === 1,
      version: row.current_version,
      currentVersion: row.current_version,
      usageCount: row.usage_count,
      source: row.source,
      notes: row.notes,
      lastAiResponse: row.last_ai_response,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  /**
   * Convert database row to PromptSummary (list projection)
   * 数据库行转 PromptSummary（列表投影）
   * @throws {Error} 元数据无法解析。
   */
  private rowToPromptSummary(row: {
    id: string;
    owner_user_id: string | null;
    visibility: string;
    title: string;
    description: string | null;
    prompt_type: PromptType | null;
    tags: string | null;
    folder_id: string | null;
    parent_id: string | null;
    sort_order: number;
    images: string | null;
    videos: string | null;
    is_favorite: number;
    is_pinned: number;
    usage_count: number;
    source: string | null;
    current_version: number;
    created_at: number;
    updated_at: number;
  }): PromptSummary {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id ?? undefined,
      visibility: (row.visibility as ResourceVisibility) ?? DEFAULT_PROMPT_VISIBILITY,
      title: row.title,
      description: row.description,
      promptType: row.prompt_type || "text",
      tags: JSON.parse(row.tags || "[]"),
      folderId: row.folder_id,
      parentId: row.parent_id,
      order: row.sort_order,
      images: JSON.parse(row.images || "[]"),
      videos: JSON.parse(row.videos || "[]"),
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

  /**
   * Convert database row to PromptVersion object
   * 数据库行转 PromptVersion 对象
   * @throws {Error} 历史数据无法解析。
   */
  private rowToVersion(row: PromptVersionRow): PromptVersion {
    return {
      id: row.id,
      promptId: row.prompt_id,
      version: row.version,
      systemPrompt: row.system_prompt,
      systemPromptEn: row.system_prompt_en,
      userPrompt: row.user_prompt,
      userPromptEn: row.user_prompt_en,
      variables: JSON.parse(row.variables || "[]"),
      note: row.note,
      aiResponse: row.ai_response,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }
}
