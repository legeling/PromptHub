const SQL_LIKE_ESCAPE_CHAR = "\\";
const SQL_LIKE_WILDCARD_PATTERN = /[\\%_]/g;
const WHITESPACE_SPLIT_PATTERN = /\s+/;
const NULL_BYTE_CHAR = "\0";

/**
 * Prompt 全文关键词检索覆盖的文本列清单。
 *
 * 桌面端轻量 ID 检索与自托管 Web 列表查询共用此列清单，
 * 确保多语言正文、系统提示词、备注与标签在各端保持一致召回口径。
 */
export const PROMPT_KEYWORD_SEARCH_COLUMNS = [
  "title",
  "description",
  "system_prompt",
  "system_prompt_en",
  "user_prompt",
  "user_prompt_en",
  "notes",
  "tags",
] as const;

export interface PromptKeywordSqlFilter {
  whereSql: string;
  params: string[];
}

/**
 * 检查输入文本是否包含 SQLite 绑定文本会截断的空字节。
 *
 * @param value - 待检查字符串
 * @returns 若包含空字节则返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function containsNullByte(value: string): boolean {
  return value.includes(NULL_BYTE_CHAR);
}

/**
 * 转义 SQL `LIKE` 子句中的通配符与转义字符（`%`、`_`、`\`）。
 *
 * 必须配合 `ESCAPE '\'` 使用，确保用户输入中的字面通配符不会放大匹配范围。
 *
 * @param value - 原始检索词片段
 * @returns 已转义的字面量模式片段
 * @throws {never} 本函数不主动抛出异常
 */
export function escapeSqlLikePattern(value: string): string {
  return value.replace(
    SQL_LIKE_WILDCARD_PATTERN,
    `${SQL_LIKE_ESCAPE_CHAR}$&`,
  );
}

/**
 * 将用户搜索关键词按空白拆分为去重后的小写词元数组。
 *
 * 采用空白分词并去重小写词元，既支持中英混排多词 AND 匹配，
 * 也能避免重复词元产生多余的 SQL 绑定参数。
 *
 * @param keyword - 原始用户输入关键词
 * @returns 去重后的小写词元数组；空串或纯空白返回空数组
 * @throws {never} 本函数不主动抛出异常
 */
export function tokenizePromptSearchKeyword(keyword: string): string[] {
  const trimmed = keyword.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const rawTerms = trimmed.split(WHITESPACE_SPLIT_PATTERN);
  const uniqueTerms = new Set<string>();
  for (const rawTerm of rawTerms) {
    const normalized = rawTerm.toLowerCase();
    if (normalized.length > 0) {
      uniqueTerms.add(normalized);
    }
  }

  return Array.from(uniqueTerms);
}

/**
 * 为 Prompt 关键词检索构建参数化 SQL `WHERE` 片段。
 *
 * 不依赖 FTS5 `unicode61` 分词器，而是对每个词元生成跨列 `LIKE ... ESCAPE '\'`
 * 子句并以 `AND` 连接，确保中日韩任意子串、符号（如 `--ar`）与多词跨字段检索均可稳定命中。
 *
 * @param keyword - 原始用户输入关键词
 * @returns 可直接拼入 `WHERE` 的条件片段与绑定参数；无有效词元时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function buildPromptKeywordFilterSql(
  keyword: string,
): PromptKeywordSqlFilter | null {
  const terms = tokenizePromptSearchKeyword(keyword);
  if (terms.length === 0) {
    return null;
  }

  const perTermSql = PROMPT_KEYWORD_SEARCH_COLUMNS.map(
    (column) =>
      `LOWER(COALESCE(${column}, '')) LIKE ? ESCAPE '${SQL_LIKE_ESCAPE_CHAR}'`,
  ).join(" OR ");

  const termClauses: string[] = [];
  const params: string[] = [];

  for (const term of terms) {
    const pattern = `%${escapeSqlLikePattern(term)}%`;
    termClauses.push(`(${perTermSql})`);
    for (let index = 0; index < PROMPT_KEYWORD_SEARCH_COLUMNS.length; index += 1) {
      params.push(pattern);
    }
  }

  return {
    whereSql: `(${termClauses.join(" AND ")})`,
    params,
  };
}
