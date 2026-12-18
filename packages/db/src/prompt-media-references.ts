import type Database from "./adapter";

/** 受管 Prompt 媒体资产分类。 */
export type PromptMediaKind = "images" | "videos";

/** 规范化后的 Prompt 本地媒体文件名集合（按分类去重，保留首次出现大小写）。 */
export interface PromptMediaFileSet {
  images: string[];
  videos: string[];
}

/** 全库仍被引用的本地媒体文件名集合（统一转为小写键以兼容大小写不敏感文件系统）。 */
export interface ReferencedPromptMediaSet {
  images: Set<string>;
  videos: Set<string>;
}

/** 全库媒体引用盘点可选项。 */
export interface CollectReferencedPromptMediaOptions {
  /** 本次待判定候选集合；用于畸形 JSON 行触发保守子串兜底匹配，防止误删。 */
  candidates?: PromptMediaFileSet;
  /** 由上层补充的额外受保护文件名（例如未迁移的历史磁盘设置文件中的背景图）。 */
  extraProtected?: Partial<PromptMediaFileSet>;
}

interface PromptMediaSourceLike {
  images?: readonly string[] | null;
  videos?: readonly string[] | null;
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

const MAX_MEDIA_FILE_NAME_BYTES = 240;
const CURRENT_DIR_SEGMENT = ".";
const PARENT_DIR_SEGMENT = "..";
const BACKGROUND_IMAGE_SETTING_KEY = "backgroundImageFileName";
const GENERATION_SOURCE_GENERATED = "generation";

const LOCAL_IMAGE_PROTOCOL_PREFIX = "local-image://";
const LOCAL_VIDEO_PROTOCOL_PREFIX = "local-video://";
const WEB_IMAGE_API_PREFIX = "/api/media/images/";
const WEB_VIDEO_API_PREFIX = "/api/media/videos/";
const RELATIVE_ASSETS_IMAGES_PREFIX = "assets/images/";
const RELATIVE_ASSETS_VIDEOS_PREFIX = "assets/videos/";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const EXTERNAL_OR_OTHER_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const EMBEDDED_IMAGE_REF_PATTERN =
  /(?:local-image:\/\/|\/api\/media\/images\/|assets\/images\/)([^\s"'`<>()[\]{}]+)/giu;
const EMBEDDED_VIDEO_REF_PATTERN =
  /(?:local-video:\/\/|\/api\/media\/videos\/|assets\/videos\/)([^\s"'`<>()[\]{}]+)/giu;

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
 * 创建空的本地媒体文件名集合。
 *
 * @returns 空的 `PromptMediaFileSet`
 * @throws {never} 本函数仅构造新对象，不抛出异常
 */
export function createEmptyPromptMediaFileSet(): PromptMediaFileSet {
  return {
    images: [],
    videos: [],
  };
}

/**
 * 判断候选媒体集合是否至少包含一个待评估的本地图片或视频文件名。
 *
 * @param candidates - 待检查的候选媒体集合
 * @returns 存在至少一个图片或视频候选时返回 `true`
 * @throws {never} 本函数仅做数组长度检查，不抛出异常
 */
export function hasPromptMediaCandidates(
  candidates: PromptMediaFileSet,
): boolean {
  return candidates.images.length > 0 || candidates.videos.length > 0;
}

/**
 * 去除本地媒体 URL 尾部的 `?query` 与 `#hash` 片段。
 *
 * @param rawTail - 已剥离受管前缀后的路径尾部
 * @returns 去除查询与锚点后的文件名片段
 * @throws {never} 本函数不抛出异常
 */
function stripUriQueryAndHash(rawTail: string): string {
  const queryIndex = rawTail.indexOf("?");
  const hashIndex = rawTail.indexOf("#");

  let cutIndex = rawTail.length;
  if (queryIndex >= 0 && queryIndex < cutIndex) {
    cutIndex = queryIndex;
  }
  if (hashIndex >= 0 && hashIndex < cutIndex) {
    cutIndex = hashIndex;
  }

  return rawTail.slice(0, cutIndex);
}

/**
 * 解码 URI 百分号转义；若存在畸形转义序列则保守返回原文交由白名单校验裁决。
 *
 * @param value - 原始文件名片段
 * @returns 解码后或原始字符串
 * @throws {never} 本函数捕获 `URIError` 不向外抛出
 */
function safeDecodeUriSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 校验并规范化单层受管基础文件名（拒绝目录穿越、路径分隔符、NTFS 流分隔符、控制字符与超长名称）。
 *
 * @param candidate - 剥离协议后的候选基础文件名
 * @returns 合法基础文件名；非法时返回 `null`
 * @throws {never} 本函数仅执行纯字符串与字节长度校验，不抛出异常
 */
export function validateSafeMediaBaseFileName(candidate: string): string | null {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return null;
  }

  if (
    candidate === CURRENT_DIR_SEGMENT ||
    candidate === PARENT_DIR_SEGMENT ||
    candidate.includes(PARENT_DIR_SEGMENT)
  ) {
    return null;
  }

  if (
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes(":") ||
    CONTROL_CHAR_PATTERN.test(candidate)
  ) {
    return null;
  }

  if (Buffer.byteLength(candidate, "utf8") > MAX_MEDIA_FILE_NAME_BYTES) {
    return null;
  }

  return candidate;
}

/**
 * 将原始媒体引用（裸文件名、`local-image://`、`local-video://` 或 `/api/media/{images,videos}/`）
 * 规范化为受管基础文件名；外部 URL 或不安全路径一律返回 `null`。
 *
 * 裸文件名保持原样不做 `decodeURIComponent`，避免含字面 `%` 的合法文件名失真；
 * 仅命中受管协议/API 前缀时剥离 `?query`/`#hash` 并解码 URI 段。
 *
 * @param rawValue - 原始媒体引用字符串
 * @param kind - 目标媒体类型（`images` 或 `videos`）
 * @returns 规范化后的安全基础文件名；非本地受管媒体或不安全时返回 `null`
 * @throws {never} 本函数为纯校验转换，不抛出异常
 */
export function normalizeLocalMediaFileName(
  rawValue: string,
  kind: PromptMediaKind,
): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let protocolPrefix = LOCAL_IMAGE_PROTOCOL_PREFIX;
  let webApiPrefix = WEB_IMAGE_API_PREFIX;
  if (kind === "videos") {
    protocolPrefix = LOCAL_VIDEO_PROTOCOL_PREFIX;
    webApiPrefix = WEB_VIDEO_API_PREFIX;
  }

  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed.startsWith(protocolPrefix)) {
    const tail = stripUriQueryAndHash(trimmed.slice(protocolPrefix.length));
    return validateSafeMediaBaseFileName(safeDecodeUriSegment(tail));
  }

  if (lowerTrimmed.startsWith(webApiPrefix)) {
    const tail = stripUriQueryAndHash(trimmed.slice(webApiPrefix.length));
    return validateSafeMediaBaseFileName(safeDecodeUriSegment(tail));
  }

  if (EXTERNAL_OR_OTHER_SCHEME_PATTERN.test(trimmed)) {
    return null;
  }

  return validateSafeMediaBaseFileName(trimmed);
}

/**
 * 规范化并按排除集合过滤单类媒体文件名（统一使用小写键做去重与排除，兼容大小写不敏感文件系统）。
 *
 * @param rawEntries - 原始文件名数组
 * @param kind - 媒体类型
 * @param excludedLowerKeys - 需要排除的小写文件名集合
 * @returns 过滤并去重后的安全基础文件名数组
 * @throws {never} 本函数不抛出异常
 */
function filterNormalizedMediaList(
  rawEntries: readonly string[] | null | undefined,
  kind: PromptMediaKind,
  excludedLowerKeys: ReadonlySet<string>,
): string[] {
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return [];
  }

  const seenLower = new Set<string>();
  const result: string[] = [];

  for (const entry of rawEntries) {
    if (typeof entry !== "string") {
      continue;
    }

    const fileName = normalizeLocalMediaFileName(entry, kind);
    if (fileName === null) {
      continue;
    }

    const lowerKey = fileName.toLowerCase();
    if (excludedLowerKeys.has(lowerKey) || seenLower.has(lowerKey)) {
      continue;
    }

    seenLower.add(lowerKey);
    result.push(fileName);
  }

  return result;
}

/**
 * 从 Prompt 对象或投影中提取全部规范本地图片与视频文件名。
 *
 * @param source - 含 `images` / `videos` 字段的 Prompt 或摘要对象
 * @returns 去重后的本地媒体文件名集合
 * @throws {never} 本函数为纯提取逻辑，不抛出异常
 */
export function extractPromptMediaReferences(
  source: PromptMediaSourceLike | null | undefined,
): PromptMediaFileSet {
  if (!source) {
    return createEmptyPromptMediaFileSet();
  }

  const emptyExcluded = new Set<string>();
  return {
    images: filterNormalizedMediaList(source.images, "images", emptyExcluded),
    videos: filterNormalizedMediaList(source.videos, "videos", emptyExcluded),
  };
}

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
 * 计算单次删除或编辑操作中被该 Prompt 解绑的本地媒体候选文件名。
 *
 * 删除操作省略 `after`（视为空集合），编辑操作传入更新后的媒体集合；
 * 成员比对采用大小写不敏感匹配，避免仅调整文件名大小写时在 APFS/NTFS 上误回收同一物理文件。
 *
 * @param before - 变更前该 Prompt 引用的规范本地媒体集合
 * @param after - 变更后该 Prompt 仍引用的规范本地媒体集合；删除时省略
 * @returns 仅包含本次被解绑文件名的候选集合
 * @throws {never} 本函数为纯集合差集计算，不抛出异常
 */
export function computeUnboundPromptMediaCandidates(
  before: PromptMediaFileSet,
  after?: PromptMediaFileSet,
): PromptMediaFileSet {
  const afterImageKeys = new Set<string>();
  const afterVideoKeys = new Set<string>();

  if (after) {
    for (const image of after.images) {
      afterImageKeys.add(image.toLowerCase());
    }
    for (const video of after.videos) {
      afterVideoKeys.add(video.toLowerCase());
    }
  }

  return {
    images: filterNormalizedMediaList(before.images, "images", afterImageKeys),
    videos: filterNormalizedMediaList(before.videos, "videos", afterVideoKeys),
  };
}

/**
 * 使用指定正则模式从文本中提取内嵌本地媒体文件名并写入目标小写集合。
 *
 * @param text - 待扫描文本
 * @param pattern - 全局匹配正则（第 1 捕获组为路径尾部）
 * @param targetSet - 目标小写文件名集合
 * @throws {never} 本函数不抛出异常
 */
function collectEmbeddedMatches(
  text: string,
  pattern: RegExp,
  targetSet: Set<string>,
): void {
  pattern.lastIndex = 0;
  let match = pattern.exec(text);
  while (match !== null) {
    const rawSegment = stripUriQueryAndHash(match[1]);
    const normalized = validateSafeMediaBaseFileName(
      safeDecodeUriSegment(rawSegment),
    );
    if (normalized !== null) {
      targetSet.add(normalized.toLowerCase());
    }
    match = pattern.exec(text);
  }
}

/**
 * 从任意文本（如 Markdown 正文、版本快照、Skill 文档或测试历史）中提取内嵌本地媒体引用。
 *
 * @param text - 待扫描的文本内容
 * @param target - 汇总写入的目标引用集合（小写键）
 * @throws {never} 本函数不抛出异常
 */
export function extractEmbeddedMediaReferencesFromText(
  text: string,
  target: ReferencedPromptMediaSet,
): void {
  if (typeof text !== "string" || text.length === 0) {
    return;
  }

  collectEmbeddedMatches(text, EMBEDDED_IMAGE_REF_PATTERN, target.images);
  collectEmbeddedMatches(text, EMBEDDED_VIDEO_REF_PATTERN, target.videos);
}

/**
 * 当数据库中某行 JSON 损坏无法解析时，按保守子串匹配锁定所有出现在原文中的候选文件，
 * 宁可保守保留也绝不在元数据损坏时误删真实文件。
 *
 * @param rawText - 损坏行的原始字符串
 * @param kind - 媒体类型
 * @param candidates - 当前待判定候选集合
 * @param targetSet - 汇总写入的目标小写键集合
 * @throws {never} 本函数不抛出异常
 */
function protectCandidatesMentionedInRawText(
  rawText: string,
  kind: PromptMediaKind,
  candidates: PromptMediaFileSet | undefined,
  targetSet: Set<string>,
): void {
  if (!candidates || rawText.length === 0) {
    return;
  }

  let candidateList = candidates.images;
  if (kind === "videos") {
    candidateList = candidates.videos;
  }

  if (candidateList.length === 0) {
    return;
  }

  const lowerRaw = rawText.toLowerCase();
  for (const fileName of candidateList) {
    const lowerFile = fileName.toLowerCase();
    if (lowerRaw.includes(lowerFile)) {
      targetSet.add(lowerFile);
    }
  }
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

/**
 * 将单列 JSON 媒体数组解析并写入引用集合；遇到损坏 JSON 时触发保守子串保护。
 *
 * @param rawJson - 数据库列原始字符串
 * @param kind - 媒体类型
 * @param candidates - 可选候选集
 * @param targetSet - 目标小写集合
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
      targetSet.add(normalized.toLowerCase());
    }
  }
}

/**
 * 将指定表（`prompts` 或带扩展列的 `prompt_versions`）中的结构化 `images`/`videos` 列汇总到引用集合。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - 已白名单确认的表名
 * @param existingColumns - 该表实际存在的列名集合
 * @param candidates - 可选候选集（损坏 JSON 保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectStructuredMediaColumns(
  database: Database.Database,
  tableName: string,
  existingColumns: ReadonlySet<string>,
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
    selectSql = "SELECT images, videos";
    whereClauses.push("(images IS NOT NULL AND images != '' AND images != '[]')");
    whereClauses.push("(videos IS NOT NULL AND videos != '' AND videos != '[]')");
  } else if (hasImages) {
    selectSql = "SELECT images, NULL AS videos";
    whereClauses.push("(images IS NOT NULL AND images != '' AND images != '[]')");
  } else {
    selectSql = "SELECT NULL AS images, videos";
    whereClauses.push("(videos IS NOT NULL AND videos != '' AND videos != '[]')");
  }

  const rows = database
    .prepare(`${selectSql} FROM ${tableName} WHERE ${whereClauses.join(" OR ")}`)
    .all() as PromptMediaRow[];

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
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectEmbeddedTextColumnReferences(
  database: Database.Database,
  tableName: string,
  columns: readonly string[],
  existingColumns: ReadonlySet<string>,
  target: ReferencedPromptMediaSet,
): void {
  for (const column of columns) {
    if (!existingColumns.has(column)) {
      continue;
    }

    const markerClauses: string[] = [];
    for (const marker of EMBEDDED_MEDIA_SQL_MARKERS) {
      markerClauses.push(`INSTR(LOWER(${column}), '${marker}') > 0`);
    }

    const sql = `SELECT ${column} AS text_value FROM ${tableName} WHERE ${column} IS NOT NULL AND (${markerClauses.join(" OR ")})`;
    const rows = database.prepare(sql).all() as TextValueRow[];

    for (const row of rows) {
      if (typeof row.text_value === "string") {
        extractEmbeddedMediaReferencesFromText(row.text_value, target);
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
        target.images.add(normalized.toLowerCase());
      }
    }
  }
}

/**
 * 盘点指定设置表（`settings` 或 `user_settings`）中的外观背景图引用。
 *
 * @param database - SQLite 数据库实例
 * @param tableName - `settings` 或 `user_settings`
 * @param candidates - 可选候选集（损坏值保守保护）
 * @param target - 汇总写入的目标集合
 * @throws {Error} 底层 SQLite 查询失败时向上传播
 */
function collectSettingsTableBackgroundImages(
  database: Database.Database,
  tableName: typeof TABLE_SETTINGS | typeof TABLE_USER_SETTINGS,
  candidates: PromptMediaFileSet | undefined,
  target: ReferencedPromptMediaSet,
): void {
  const rows = database
    .prepare(`SELECT value FROM ${tableName} WHERE key = ?`)
    .all(BACKGROUND_IMAGE_SETTING_KEY) as SettingValueRow[];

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
        target.images.add(normalized.toLowerCase());
      }
    }
  }
}

/**
 * 盘点全库所有现存媒体引用集合（零误删核心防线）。
 *
 * 覆盖：
 * - `prompts`（全表记录，含私密/隐藏目录、所有可见域的 `images`/`videos` 与正文内嵌本地媒体链接）
 * - `prompt_versions`（可选 `images`/`videos` 扩展列及版本正文内嵌本地媒体链接）
 * - `generation_batches`（`request_json.referenceImages` 中指向本地 `assets/images` 的参考图）
 * - `settings` 与 `user_settings`（外观背景图 `backgroundImageFileName`）
 * - `skills`、`skill_versions` 与 `prompt_test_runs`（正文/图标/快照内嵌本地媒体链接）
 * - 调用方传入的 `extraProtected`（如未迁移历史磁盘设置文件）
 *
 * @param database - SQLite 数据库实例
 * @param options - 可选候选集与额外受保护文件名
 * @returns 全库仍被引用的图片与视频小写文件名集合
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
    if (spec.table === TABLE_PROMPTS || spec.table === TABLE_PROMPT_VERSIONS) {
      collectStructuredMediaColumns(
        database,
        spec.table,
        columns,
        options.candidates,
        referenced,
      );
    }

    collectEmbeddedTextColumnReferences(
      database,
      spec.table,
      spec.columns,
      columns,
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
      options.candidates,
      referenced,
    );
  }

  if (tables.has(TABLE_USER_SETTINGS)) {
    collectSettingsTableBackgroundImages(
      database,
      TABLE_USER_SETTINGS,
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
      referenced.images.add(image.toLowerCase());
    }
    for (const video of filterNormalizedMediaList(
      options.extraProtected.videos,
      "videos",
      emptyExcluded,
    )) {
      referenced.videos.add(video.toLowerCase());
    }
  }

  return referenced;
}

/**
 * 依据全库现存引用集合，从本次解绑候选中精准筛出确认零引用的可回收文件名。
 *
 * 当候选集合为空时直接走零查询快速路径返回空集合，不增加任何无媒体 Prompt 的删除/更新开销。
 *
 * @param database - SQLite 数据库实例（应在 DB 主事务提交后调用）
 * @param candidates - 本次被删除/编辑解绑的媒体候选集合
 * @param extraProtected - 可选外部受保护文件名集合（例如历史磁盘设置文件）
 * @returns 确认全库零引用且文件名安全的待回收媒体集合
 * @throws {Error} 底层 SQLite 查询异常时向上传播
 */
export function resolveReclaimablePromptMedia(
  database: Database.Database,
  candidates: PromptMediaFileSet,
  extraProtected?: Partial<PromptMediaFileSet>,
): PromptMediaFileSet {
  if (!hasPromptMediaCandidates(candidates)) {
    return createEmptyPromptMediaFileSet();
  }

  const referenced = collectReferencedPromptMedia(database, {
    candidates,
    extraProtected,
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
