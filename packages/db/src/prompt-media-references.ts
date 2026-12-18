import type Database from "./adapter";
import {
  LOCAL_IMAGE_PROTOCOL_PREFIX,
  LOCAL_VIDEO_PROTOCOL_PREFIX,
  RELATIVE_ASSETS_IMAGES_PREFIX,
  RELATIVE_ASSETS_VIDEOS_PREFIX,
  WEB_IMAGE_API_PREFIX,
  WEB_VIDEO_API_PREFIX,
  computeUnboundPromptMediaCandidates,
  createEmptyPromptMediaFileSet,
  extractEmbeddedFileNamesFromText,
  extractEmbeddedMediaReferencesFromText,
  extractPromptMediaReferences,
  filterNormalizedMediaList,
  hasPromptMediaCandidates,
  normalizeLocalMediaFileName,
  normalizeMediaComparisonKey,
  protectCandidatesMentionedInRawText,
  validateSafeMediaBaseFileName,
  type PromptMediaFileSet,
  type PromptMediaKind,
  type ReferencedPromptMediaSet,
} from "./prompt-media-parser";

export {
  computeUnboundPromptMediaCandidates,
  createEmptyPromptMediaFileSet,
  extractEmbeddedMediaReferencesFromText,
  extractPromptMediaReferences,
  hasPromptMediaCandidates,
  normalizeLocalMediaFileName,
  normalizeMediaComparisonKey,
  validateSafeMediaBaseFileName,
  type PromptMediaFileSet,
  type PromptMediaKind,
  type ReferencedPromptMediaSet,
};

/** 全库媒体引用盘点可选项。 */
export interface CollectReferencedPromptMediaOptions {
  /** 本次待判定候选集合；用于畸形 JSON 行与内嵌本地媒体链接的保守兜底匹配，防止误删。 */
  candidates?: PromptMediaFileSet;
  /** 由上层补充的额外受保护文件名（例如未迁移的历史磁盘设置文件、Skill 磁盘正文与历史快照）。 */
  extraProtected?: Partial<PromptMediaFileSet>;
  /**
   * 可选多用户归属作用域（供 Self-Hosted Web 按 `data/assets/<ownerUserId>/` 独立目录判定引用）。
   * 传入时仅纳入该用户自有记录、无归属记录（`NULL`）及共享记录（`visibility = 'shared'`），
   * 排除其他用户的私密记录与 `user_settings`，避免不同用户同名独立副本互相阻塞回收。
   */
  ownerUserId?: string;
}

interface PromptMediaRow {
  images: string | null;
  videos: string | null;
}

interface NameRow {
  name: string;
}

interface TextValueRow {
  text_value: string | null;
}

interface RequestJsonRow {
  request_json: string | null;
}

interface SettingValueRow {
  value: string | null;
}

const BACKGROUND_IMAGE_SETTING_KEY = "backgroundImageFileName";
const GENERATION_SOURCE_GENERATED = "generation";
const COLUMN_OWNER_USER_ID = "owner_user_id";
const COLUMN_VISIBILITY = "visibility";
const VISIBILITY_SHARED = "shared";

const TABLE_PROMPTS = "prompts";
const TABLE_PROMPT_VERSIONS = "prompt_versions";
const TABLE_GENERATION_BATCHES = "generation_batches";
const TABLE_SETTINGS = "settings";
const TABLE_USER_SETTINGS = "user_settings";
const TABLE_SKILLS = "skills";
const TABLE_SKILL_VERSIONS = "skill_versions";
const TABLE_PROMPT_TEST_RUNS = "prompt_test_runs";

const COLUMN_IMAGES = "images";
const COLUMN_VIDEOS = "videos";
const COLUMN_REQUEST_JSON = "request_json";

const EMBEDDED_TEXT_TABLE_SPECS: ReadonlyArray<{
  table: string;
  columns: readonly string[];
}> = [
  {
    table: TABLE_PROMPTS,
    columns: [
      "description",
      "system_prompt",
      "system_prompt_en",
      "user_prompt",
      "user_prompt_en",
      "notes",
      "last_ai_response",
    ],
  },
  {
    table: TABLE_PROMPT_VERSIONS,
    columns: [
      "system_prompt",
      "system_prompt_en",
      "user_prompt",
      "user_prompt_en",
      "note",
      "ai_response",
    ],
  },
  {
    table: TABLE_SKILLS,
    columns: [
      "icon_url",
      "content",
    ],
  },
  {
    table: TABLE_SKILL_VERSIONS,
    columns: [
      "content",
    ],
  },
  {
    table: TABLE_PROMPT_TEST_RUNS,
    columns: [
      "snapshot_json",
    ],
  },
];

const EMBEDDED_MEDIA_SQL_MARKERS = [
  LOCAL_IMAGE_PROTOCOL_PREFIX,
  LOCAL_VIDEO_PROTOCOL_PREFIX,
  WEB_IMAGE_API_PREFIX,
  WEB_VIDEO_API_PREFIX,
  RELATIVE_ASSETS_IMAGES_PREFIX,
  RELATIVE_ASSETS_VIDEOS_PREFIX,
] as const;

/**
 * 安全解析 JSON 字符串数组列；损坏或非数组时返回 `null` 供上层触发保守保护。
 *
 * @param rawJson - 数据库列原始字符串
 * @returns 字符串数组；空值返回空数组；解析失败或非数组返回 `null`
 * @throws {never} 本函数不向外抛出解析异常
 */
function parseJsonStringArrayColumn(rawJson: string | null): string[] | null {
  if (rawJson === null) {
    return [];
  }

  const trimmed = rawJson.trim();
  if (trimmed.length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!Array.isArray(parsed)) {
    return null;
  }

  const result: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      result.push(item);
    }
  }

  return result;
}

/**
 * 仅按主键轻量读取指定 Prompt 当前绑定的本地媒体文件名，避免加载大文本列。
 *
 * @param database - SQLite 数据库实例
 * @param promptId - Prompt ID
 * @returns 该 Prompt 的规范本地媒体文件名集合；记录不存在时返回空集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
export function readPromptMediaReferencesById(
  database: Database.Database,
  promptId: string,
): PromptMediaFileSet {
  const row = database
    .prepare("SELECT images, videos FROM prompts WHERE id = ?")
    .get(promptId) as PromptMediaRow | undefined;

  if (!row) {
    return createEmptyPromptMediaFileSet();
  }

  const parsedImages = parseJsonStringArrayColumn(row.images);
  const parsedVideos = parseJsonStringArrayColumn(row.videos);

  return extractPromptMediaReferences({
    images: parsedImages ?? [],
    videos: parsedVideos ?? [],
  });
}

/**
 * 在删除指定 Prompt 前，收集其自身及即将随 `ON DELETE CASCADE` 一并移除的
 * `prompt_versions`、`prompt_test_runs` 中全部规范本地媒体文件名作为回收候选集。
 *
 * 覆盖：
 * - `prompts` 当前行的 `images`/`videos` 数组与正文内嵌本地媒体链接；
 * - 该 `promptId` 对应全部 `prompt_versions`（含可选 `images`/`videos` 列与版本正文内嵌链接）；
 * - 该 `promptId` 对应全部 `prompt_test_runs.snapshot_json` 内嵌链接。
 *
 * 删除事务提交后再经 `resolveReclaimablePromptMedia` 复核全库剩余引用，即可在零误删前提下
 * 释放仅剩历史版本引用的媒体文件，消除级联删除后的孤儿残留。
 *
 * @param database - SQLite 数据库实例（须在 `DELETE FROM prompts` 执行前调用）
 * @param promptId - 即将被删除的 Prompt ID
 * @returns 去重后的删除候选媒体集合（保留原始文件名大小写）
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
export function readPromptDeleteMediaCandidates(
  database: Database.Database,
  promptId: string,
): PromptMediaFileSet {
  const rawImages: string[] = [];
  const rawVideos: string[] = [];
  const tables = listExistingTableNames(database);

  if (tables.has(TABLE_PROMPTS)) {
    const promptColumns = listTableColumns(database, TABLE_PROMPTS);
    const selectColumns: string[] = [];
    const textColumns: string[] = [];
    const hasImages = promptColumns.has(COLUMN_IMAGES);
    const hasVideos = promptColumns.has(COLUMN_VIDEOS);
    if (hasImages) {
      selectColumns.push(COLUMN_IMAGES);
    }
    if (hasVideos) {
      selectColumns.push(COLUMN_VIDEOS);
    }
    const promptTextSpec = EMBEDDED_TEXT_TABLE_SPECS[0];
    for (const column of promptTextSpec.columns) {
      if (promptColumns.has(column)) {
        selectColumns.push(column);
        textColumns.push(column);
      }
    }

    if (selectColumns.length > 0) {
      const row = database
        .prepare(
          `SELECT ${selectColumns.join(", ")} FROM ${TABLE_PROMPTS} WHERE id = ?`,
        )
        .get(promptId) as Record<string, string | null> | undefined;

      if (row) {
        if (hasImages) {
          const parsedImages = parseJsonStringArrayColumn(row[COLUMN_IMAGES] ?? null);
          if (parsedImages !== null) {
            rawImages.push(...parsedImages);
          }
        }
        if (hasVideos) {
          const parsedVideos = parseJsonStringArrayColumn(row[COLUMN_VIDEOS] ?? null);
          if (parsedVideos !== null) {
            rawVideos.push(...parsedVideos);
          }
        }
        for (const column of textColumns) {
          const textValue = row[column];
          if (typeof textValue === "string" && textValue.length > 0) {
            rawImages.push(...extractEmbeddedFileNamesFromText(textValue, "images"));
            rawVideos.push(...extractEmbeddedFileNamesFromText(textValue, "videos"));
          }
        }
      }
    }
  }

  if (tables.has(TABLE_PROMPT_VERSIONS)) {
    const versionColumns = listTableColumns(database, TABLE_PROMPT_VERSIONS);
    const selectColumns: string[] = [];
    const textColumns: string[] = [];
    const hasImages = versionColumns.has(COLUMN_IMAGES);
    const hasVideos = versionColumns.has(COLUMN_VIDEOS);
    if (hasImages) {
      selectColumns.push(COLUMN_IMAGES);
    }
    if (hasVideos) {
      selectColumns.push(COLUMN_VIDEOS);
    }
    const versionTextSpec = EMBEDDED_TEXT_TABLE_SPECS[1];
    for (const column of versionTextSpec.columns) {
      if (versionColumns.has(column)) {
        selectColumns.push(column);
        textColumns.push(column);
      }
    }

    if (selectColumns.length > 0) {
      const rows = database
        .prepare(
          `SELECT ${selectColumns.join(", ")} FROM ${TABLE_PROMPT_VERSIONS} WHERE prompt_id = ?`,
        )
        .all(promptId) as Array<Record<string, string | null>>;

      for (const row of rows) {
        if (hasImages) {
          const parsedImages = parseJsonStringArrayColumn(row[COLUMN_IMAGES] ?? null);
          if (parsedImages !== null) {
            rawImages.push(...parsedImages);
          }
        }
        if (hasVideos) {
          const parsedVideos = parseJsonStringArrayColumn(row[COLUMN_VIDEOS] ?? null);
          if (parsedVideos !== null) {
            rawVideos.push(...parsedVideos);
          }
        }
        for (const column of textColumns) {
          const textValue = row[column];
          if (typeof textValue === "string" && textValue.length > 0) {
            rawImages.push(...extractEmbeddedFileNamesFromText(textValue, "images"));
            rawVideos.push(...extractEmbeddedFileNamesFromText(textValue, "videos"));
          }
        }
      }
    }
  }

  if (tables.has(TABLE_PROMPT_TEST_RUNS)) {
    const runColumns = listTableColumns(database, TABLE_PROMPT_TEST_RUNS);
    if (runColumns.has("snapshot_json")) {
      const rows = database
        .prepare(
          `SELECT snapshot_json AS text_value FROM ${TABLE_PROMPT_TEST_RUNS} WHERE prompt_id = ? AND snapshot_json IS NOT NULL`,
        )
        .all(promptId) as TextValueRow[];
      for (const row of rows) {
        if (typeof row.text_value === "string" && row.text_value.length > 0) {
          rawImages.push(...extractEmbeddedFileNamesFromText(row.text_value, "images"));
          rawVideos.push(...extractEmbeddedFileNamesFromText(row.text_value, "videos"));
        }
      }
    }
  }

  return extractPromptMediaReferences({
    images: rawImages,
    videos: rawVideos,
  });
}

/**
 * 读取当前 SQLite 数据库中存在的全部表名集合。
 *
 * @param database - SQLite 数据库实例
 * @returns 表名集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function listExistingTableNames(database: Database.Database): Set<string> {
  const rows = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as NameRow[];

  const names = new Set<string>();
  for (const row of rows) {
    names.add(row.name);
  }

  return names;
}

/**
 * 读取指定白名单表的列名集合，用于兼容可选扩展列（如 `prompt_versions` 历史快照扩展）。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - 已白名单确认的表名
 * @returns 列名集合
 * @throws {Error} 底层 SQLite PRAGMA 失败时向上传播
 */
function listTableColumns(
  database: Database.Database,
  tableName: string,
): Set<string> {
  const rows = database.pragma(`table_info(${tableName})`) as NameRow[];
  const columns = new Set<string>();
  for (const row of rows) {
    columns.add(row.name);
  }

  return columns;
}

interface OwnerScopeSqlFilter {
  joinSql: string;
  andWhereSql: string;
  params: string[];
}

const EMPTY_OWNER_SCOPE_FILTER: OwnerScopeSqlFilter = {
  joinSql: "",
  andWhereSql: "",
  params: [],
};

/**
 * 构造针对指定表的归属作用域 SQL 过滤条件。
 *
 * 当传入 `ownerUserId`（Self-Hosted Web 多用户目录隔离场景）时：
 * - `prompts` / `skills` 仅纳入归属该用户、归属为空（`NULL`）或 `visibility = 'shared'` 的记录；
 * - `prompt_versions` / `prompt_test_runs` 关联父表 `prompts`、`skill_versions` 关联父表 `skills`
 *   执行同等作用域过滤（若父行意外缺失则保守纳入）；
 * - 未传 `ownerUserId` 或旧测试表缺失 `owner_user_id` 列时保持全表查询。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - 已白名单确认的表名
 * @param existingColumns - 当前表已存在的列名集合
 * @param existingTables - 数据库已存在的表名集合
 * @param ownerUserId - 可选归属用户 ID
 * @returns 参数化的 JOIN 与 WHERE 追加片段
 * @throws {Error} 底层 SQLite PRAGMA 失败时向上传播
 */
function buildOwnerScopeSqlFilter(
  database: Database.Database,
  tableName: string,
  existingColumns: ReadonlySet<string>,
  existingTables: ReadonlySet<string>,
  ownerUserId: string | undefined,
): OwnerScopeSqlFilter {
  if (ownerUserId === undefined || ownerUserId.length === 0) {
    return EMPTY_OWNER_SCOPE_FILTER;
  }

  if (tableName === TABLE_PROMPTS || tableName === TABLE_SKILLS) {
    if (!existingColumns.has(COLUMN_OWNER_USER_ID)) {
      return EMPTY_OWNER_SCOPE_FILTER;
    }

    if (existingColumns.has(COLUMN_VISIBILITY)) {
      return {
        joinSql: "",
        andWhereSql: ` AND (t.${COLUMN_OWNER_USER_ID} = ? OR t.${COLUMN_OWNER_USER_ID} IS NULL OR t.${COLUMN_VISIBILITY} = '${VISIBILITY_SHARED}')`,
        params: [ownerUserId],
      };
    }

    return {
      joinSql: "",
      andWhereSql: ` AND (t.${COLUMN_OWNER_USER_ID} = ? OR t.${COLUMN_OWNER_USER_ID} IS NULL)`,
      params: [ownerUserId],
    };
  }

  if (
    (tableName === TABLE_PROMPT_VERSIONS || tableName === TABLE_PROMPT_TEST_RUNS) &&
    existingColumns.has("prompt_id") &&
    existingTables.has(TABLE_PROMPTS)
  ) {
    const parentColumns = listTableColumns(database, TABLE_PROMPTS);
    if (!parentColumns.has(COLUMN_OWNER_USER_ID)) {
      return EMPTY_OWNER_SCOPE_FILTER;
    }

    if (parentColumns.has(COLUMN_VISIBILITY)) {
      return {
        joinSql: `LEFT JOIN ${TABLE_PROMPTS} p ON t.prompt_id = p.id`,
        andWhereSql: ` AND (p.id IS NULL OR p.${COLUMN_OWNER_USER_ID} = ? OR p.${COLUMN_OWNER_USER_ID} IS NULL OR p.${COLUMN_VISIBILITY} = '${VISIBILITY_SHARED}')`,
        params: [ownerUserId],
      };
    }

    return {
      joinSql: `LEFT JOIN ${TABLE_PROMPTS} p ON t.prompt_id = p.id`,
      andWhereSql: ` AND (p.id IS NULL OR p.${COLUMN_OWNER_USER_ID} = ? OR p.${COLUMN_OWNER_USER_ID} IS NULL)`,
      params: [ownerUserId],
    };
  }

  if (
    tableName === TABLE_SKILL_VERSIONS &&
    existingColumns.has("skill_id") &&
    existingTables.has(TABLE_SKILLS)
  ) {
    const parentColumns = listTableColumns(database, TABLE_SKILLS);
    if (!parentColumns.has(COLUMN_OWNER_USER_ID)) {
      return EMPTY_OWNER_SCOPE_FILTER;
    }

    if (parentColumns.has(COLUMN_VISIBILITY)) {
      return {
        joinSql: `LEFT JOIN ${TABLE_SKILLS} s ON t.skill_id = s.id`,
        andWhereSql: ` AND (s.id IS NULL OR s.${COLUMN_OWNER_USER_ID} = ? OR s.${COLUMN_OWNER_USER_ID} IS NULL OR s.${COLUMN_VISIBILITY} = '${VISIBILITY_SHARED}')`,
        params: [ownerUserId],
      };
    }

    return {
      joinSql: `LEFT JOIN ${TABLE_SKILLS} s ON t.skill_id = s.id`,
      andWhereSql: ` AND (s.id IS NULL OR s.${COLUMN_OWNER_USER_ID} = ? OR s.${COLUMN_OWNER_USER_ID} IS NULL)`,
      params: [ownerUserId],
    };
  }

  return EMPTY_OWNER_SCOPE_FILTER;
}

/**
 * 将单列 JSON 媒体数组解析并写入引用集合；遇到损坏 JSON 时触发保守子串保护。
 *
 * @param rawJson - 数据库列原始字符串
 * @param kind - 媒体类型
 * @param candidates - 可选候选集
 * @param targetSet - 目标规范比对键集合
 * @throws {never} 本函数不向外抛出解析异常
 */
function collectStructuredColumnValue(
  rawJson: string | null,
  kind: PromptMediaKind,
  candidates: PromptMediaFileSet | undefined,
  targetSet: Set<string>,
): void {
  if (rawJson === null) {
    return;
  }

  const parsed = parseJsonStringArrayColumn(rawJson);
  if (parsed === null) {
    protectCandidatesMentionedInRawText(rawJson, kind, candidates, targetSet);
    return;
  }

  for (const item of parsed) {
    const normalized = normalizeLocalMediaFileName(item, kind);
    if (normalized !== null) {
      targetSet.add(normalizeMediaComparisonKey(normalized));
    }
  }
}

/**
 * 将指定表（`prompts` 或带扩展列的 `prompt_versions`）中的结构化 `images`/`videos` 列汇总到引用集合。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - 已白名单确认的表名
 * @param existingColumns - 该表实际存在的列名集合
 * @param scope - 可选多用户归属作用域过滤
 * @param candidates - 可选候选集（损坏 JSON 保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectStructuredMediaColumns(
  database: Database.Database,
  tableName: string,
  existingColumns: ReadonlySet<string>,
  scope: OwnerScopeSqlFilter,
  candidates: PromptMediaFileSet | undefined,
  target: ReferencedPromptMediaSet,
): void {
  const hasImages = existingColumns.has(COLUMN_IMAGES);
  const hasVideos = existingColumns.has(COLUMN_VIDEOS);
  if (!hasImages && !hasVideos) {
    return;
  }

  let selectSql = "SELECT NULL AS images, NULL AS videos";
  const whereClauses: string[] = [];

  if (hasImages && hasVideos) {
    selectSql = "SELECT t.images, t.videos";
    whereClauses.push("(t.images IS NOT NULL AND t.images != '' AND t.images != '[]')");
    whereClauses.push("(t.videos IS NOT NULL AND t.videos != '' AND t.videos != '[]')");
  } else if (hasImages) {
    selectSql = "SELECT t.images, NULL AS videos";
    whereClauses.push("(t.images IS NOT NULL AND t.images != '' AND t.images != '[]')");
  } else {
    selectSql = "SELECT NULL AS images, t.videos";
    whereClauses.push("(t.videos IS NOT NULL AND t.videos != '' AND t.videos != '[]')");
  }

  const sql = `${selectSql} FROM ${tableName} t ${scope.joinSql} WHERE (${whereClauses.join(" OR ")})${scope.andWhereSql}`;
  const rows = database.prepare(sql).all(...scope.params) as PromptMediaRow[];

  for (const row of rows) {
    if (hasImages) {
      collectStructuredColumnValue(row.images, "images", candidates, target.images);
    }
    if (hasVideos) {
      collectStructuredColumnValue(row.videos, "videos", candidates, target.videos);
    }
  }
}

/**
 * 利用 SQL `INSTR` 预筛指定表的文本列，仅将命中本地媒体协议/路径标记的行拉回并提取文件名。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - 已白名单确认的表名
 * @param columns - 需要扫描的文本列名列表
 * @param existingColumns - 该表实际存在的列名集合
 * @param scope - 可选多用户归属作用域过滤
 * @param candidates - 可选候选集（用于复杂内嵌文本保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectEmbeddedTextColumnReferences(
  database: Database.Database,
  tableName: string,
  columns: readonly string[],
  existingColumns: ReadonlySet<string>,
  scope: OwnerScopeSqlFilter,
  candidates: PromptMediaFileSet | undefined,
  target: ReferencedPromptMediaSet,
): void {
  for (const column of columns) {
    if (!existingColumns.has(column)) {
      continue;
    }

    const markerClauses: string[] = [];
    for (const marker of EMBEDDED_MEDIA_SQL_MARKERS) {
      markerClauses.push(`INSTR(LOWER(t.${column}), '${marker}') > 0`);
    }

    const sql = `SELECT t.${column} AS text_value FROM ${tableName} t ${scope.joinSql} WHERE t.${column} IS NOT NULL AND (${markerClauses.join(" OR ")})${scope.andWhereSql}`;
    const rows = database.prepare(sql).all(...scope.params) as TextValueRow[];

    for (const row of rows) {
      if (typeof row.text_value === "string") {
        extractEmbeddedMediaReferencesFromText(row.text_value, target, candidates);
      }
    }
  }
}

/**
 * 收集生图工作台 `generation_batches.request_json` 中引用的本地参考图文件名（`source !== "generation"`）。
 *
 * 源 Prompt 删除后批次行的 `source_prompt_id` 会置空但记录仍保留，因此必须保护其 `referenceImages`。
 *
 * @param database - SQLite 数据库实例
 * @param candidates - 可选候选集（损坏 JSON 保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectGenerationBatchReferences(
  database: Database.Database,
  candidates: PromptMediaFileSet | undefined,
  target: ReferencedPromptMediaSet,
): void {
  const rows = database
    .prepare(
      "SELECT request_json FROM generation_batches WHERE request_json IS NOT NULL AND request_json != ''",
    )
    .all() as RequestJsonRow[];

  for (const row of rows) {
    if (typeof row.request_json !== "string") {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(row.request_json);
    } catch {
      protectCandidatesMentionedInRawText(
        row.request_json,
        "images",
        candidates,
        target.images,
      );
      continue;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      continue;
    }

    const referenceImages = (parsed as Record<string, unknown>).referenceImages;
    if (!Array.isArray(referenceImages)) {
      continue;
    }

    for (const entry of referenceImages) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        continue;
      }

      const refRecord = entry as Record<string, unknown>;
      if (
        refRecord.source === GENERATION_SOURCE_GENERATED ||
        typeof refRecord.fileName !== "string"
      ) {
        continue;
      }

      const normalized = normalizeLocalMediaFileName(refRecord.fileName, "images");
      if (normalized !== null) {
        target.images.add(normalizeMediaComparisonKey(normalized));
      }
    }
  }
}

/**
 * 盘点指定设置表（`settings` 或 `user_settings`）中的外观背景图引用。
 *
 * 当针对 `user_settings` 且传入 `ownerUserId` 时，仅校验该用户自己的背景图设置，
 * 避免不同用户同名独立目录文件互相阻塞回收。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - `settings` 或 `user_settings`
 * @param ownerUserId - 可选多用户归属 ID（仅作用于 `user_settings`）
 * @param candidates - 可选候选集（损坏值保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectSettingsTableBackgroundImages(
  database: Database.Database,
  tableName: typeof TABLE_SETTINGS | typeof TABLE_USER_SETTINGS,
  ownerUserId: string | undefined,
  candidates: PromptMediaFileSet | undefined,
  target: ReferencedPromptMediaSet,
): void {
  let rows: SettingValueRow[];
  if (
    tableName === TABLE_USER_SETTINGS &&
    ownerUserId !== undefined &&
    ownerUserId.length > 0
  ) {
    rows = database
      .prepare(`SELECT value FROM ${tableName} WHERE key = ? AND user_id = ?`)
      .all(BACKGROUND_IMAGE_SETTING_KEY, ownerUserId) as SettingValueRow[];
  } else {
    rows = database
      .prepare(`SELECT value FROM ${tableName} WHERE key = ?`)
      .all(BACKGROUND_IMAGE_SETTING_KEY) as SettingValueRow[];
  }

  for (const row of rows) {
    if (typeof row.value !== "string") {
      continue;
    }

    const trimmed = row.value.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let candidateString: string | null = null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        candidateString = parsed;
      }
    } catch {
      candidateString = trimmed;
      protectCandidatesMentionedInRawText(
        trimmed,
        "images",
        candidates,
        target.images,
      );
    }

    if (candidateString !== null) {
      const normalized = normalizeLocalMediaFileName(candidateString, "images");
      if (normalized !== null) {
        target.images.add(normalizeMediaComparisonKey(normalized));
      }
    }
  }
}

/**
 * 盘点全库（或指定用户作用域内）所有现存媒体引用集合（零误删核心防线）。
 *
 * 覆盖：
 * - `prompts`（含私密/隐藏目录、`images`/`videos` 与正文内嵌本地媒体链接）
 * - `prompt_versions`（可选 `images`/`videos` 扩展列及版本正文内嵌本地媒体链接）
 * - `generation_batches`（`request_json.referenceImages` 中指向本地 `assets/images` 的参考图）
 * - `settings` 与 `user_settings`（外观背景图 `backgroundImageFileName`）
 * - `skills`、`skill_versions` 与 `prompt_test_runs`（正文/图标/快照内嵌本地媒体链接）
 * - 调用方传入的 `extraProtected`（如历史磁盘设置文件、Skill 磁盘正文与历史版本快照）
 *
 * @param database - SQLite 数据库实例
 * @param options - 可选候选集、外部受保护文件名与多用户归属作用域
 * @returns 仍被引用的图片与视频规范比对键集合（NFC + 小写）
 * @throws {Error} 当数据库查询异常时向上传播
 */
export function collectReferencedPromptMedia(
  database: Database.Database,
  options: CollectReferencedPromptMediaOptions = {},
): ReferencedPromptMediaSet {
  const referenced: ReferencedPromptMediaSet = {
    images: new Set<string>(),
    videos: new Set<string>(),
  };
  const tables = listExistingTableNames(database);

  for (const spec of EMBEDDED_TEXT_TABLE_SPECS) {
    if (!tables.has(spec.table)) {
      continue;
    }

    const columns = listTableColumns(database, spec.table);
    const scope = buildOwnerScopeSqlFilter(
      database,
      spec.table,
      columns,
      tables,
      options.ownerUserId,
    );
    if (spec.table === TABLE_PROMPTS || spec.table === TABLE_PROMPT_VERSIONS) {
      collectStructuredMediaColumns(
        database,
        spec.table,
        columns,
        scope,
        options.candidates,
        referenced,
      );
    }

    collectEmbeddedTextColumnReferences(
      database,
      spec.table,
      spec.columns,
      columns,
      scope,
      options.candidates,
      referenced,
    );
  }

  if (tables.has(TABLE_GENERATION_BATCHES)) {
    const generationColumns = listTableColumns(
      database,
      TABLE_GENERATION_BATCHES,
    );
    if (generationColumns.has(COLUMN_REQUEST_JSON)) {
      collectGenerationBatchReferences(database, options.candidates, referenced);
    }
  }

  if (tables.has(TABLE_SETTINGS)) {
    collectSettingsTableBackgroundImages(
      database,
      TABLE_SETTINGS,
      undefined,
      options.candidates,
      referenced,
    );
  }

  if (tables.has(TABLE_USER_SETTINGS)) {
    collectSettingsTableBackgroundImages(
      database,
      TABLE_USER_SETTINGS,
      options.ownerUserId,
      options.candidates,
      referenced,
    );
  }

  if (options.extraProtected) {
    const emptyExcluded = new Set<string>();
    for (const image of filterNormalizedMediaList(
      options.extraProtected.images,
      "images",
      emptyExcluded,
    )) {
      referenced.images.add(normalizeMediaComparisonKey(image));
    }
    for (const video of filterNormalizedMediaList(
      options.extraProtected.videos,
      "videos",
      emptyExcluded,
    )) {
      referenced.videos.add(normalizeMediaComparisonKey(video));
    }
  }

  return referenced;
}

/**
 * 依据全库（或指定用户作用域内）现存引用集合，从本次解绑候选中精准筛出确认零引用的可回收文件名。
 *
 * 当候选集合为空时直接走零查询快速路径返回空集合，不增加任何无媒体 Prompt 的删除/更新开销。
 *
 * @param database - SQLite 数据库实例（应在 DB 主事务提交后调用）
 * @param candidates - 本次被删除/编辑解绑的媒体候选集合
 * @param extraProtected - 可选外部受保护文件名集合（例如历史磁盘设置文件、Skill 磁盘正文与历史快照）
 * @param ownerUserId - 可选多用户归属作用域 ID（供 Self-Hosted Web 独立资产目录使用）
 * @returns 确认零引用且文件名安全的待回收媒体集合
 * @throws {Error} 底层 SQLite 查询异常时向上传播
 */
export function resolveReclaimablePromptMedia(
  database: Database.Database,
  candidates: PromptMediaFileSet,
  extraProtected?: Partial<PromptMediaFileSet>,
  ownerUserId?: string,
): PromptMediaFileSet {
  if (!hasPromptMediaCandidates(candidates)) {
    return createEmptyPromptMediaFileSet();
  }

  const referenced = collectReferencedPromptMedia(database, {
    candidates,
    extraProtected,
    ownerUserId,
  });

  return {
    images: filterNormalizedMediaList(
      candidates.images,
      "images",
      referenced.images,
    ),
    videos: filterNormalizedMediaList(
      candidates.videos,
      "videos",
      referenced.videos,
    ),
  };
}
