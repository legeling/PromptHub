import type {
  PromptType,
  Folder,
  PromptRelation,
  PromptSummary,
} from "@prompthub/shared/types";
import {
  collectFolderSubtreeIds,
  collectHiddenInAllFolderIds,
  collectLockedPrivateFolderIds,
  collectPrivateFolderIds,
  filterPromptsHiddenInAllView,
  filterUnlockedPrompts,
  isAllPromptsDefaultView,
  isPromptHiddenInAllView,
} from "@prompthub/shared/utils/folder-visibility";
import type { SortBy, SortOrder } from "../stores/prompt.store";

export { collectHiddenInAllFolderIds };

export type PromptTypeFilter = "all" | PromptType;

const SCORE_TITLE_EXACT = 8000;
const SCORE_TITLE_PREFIX = 5000;
const SCORE_TITLE_CONTAINS = 3000;
const SCORE_MULTI_ALL_IN_TITLE = 2000;
const SCORE_MULTI_TITLE_DENSITY_MAX = 1000;
const SCORE_DESCRIPTION_CONTAINS = 600;
const SCORE_TAG_EXACT = 450;
const SCORE_MULTI_DESC_DENSITY_MAX = 400;
const SCORE_MULTI_TAG_EXACT_DENSITY_MAX = 300;
const SCORE_TAG_CONTAINS = 250;
const SCORE_MULTI_TAG_CONTAINS_DENSITY_MAX = 150;
const SCORE_MULTI_TITLE_PREFIX_BONUS = 100;
const SCORE_LOCAL_ALL_KEYWORDS = 50;
const SCORE_FULLTEXT_MATCH = 10;
const SCORE_TITLE_ASCII_SUBSEQUENCE = 5;
const MAX_SUBSEQUENCE_TITLE_LENGTH = 120;
const ASCII_ALNUM_SUBSEQUENCE_PATTERN = /^[a-z0-9]{3,}$/;

interface FilterVisiblePromptsOptions {
  prompts: PromptSummary[];
  selectedFolderId: string | null;
  folders: Folder[];
  unlockedFolderIds: Set<string>;
  includeHiddenFolders?: boolean;
  searchQuery?: string;
  filterTags?: string[];
  promptTypeFilter: PromptTypeFilter;
  fullTextMatchedIds?: ReadonlySet<string>;
}

export interface PromptStats {
  totalCount: number;
  favoriteCount: number;
  textCount: number;
  imageCount: number;
  videoCount: number;
  uniqueTags: string[];
}

export function collectDescendantFolderIds(
  folders: Folder[],
  rootIds: Iterable<string>,
): Set<string> {
  return collectFolderSubtreeIds(folders, rootIds);
}

export function collectPrivateFolderScopeIds(folders: Folder[]): Set<string> {
  return collectPrivateFolderIds(folders);
}

export function isSubsequence(needle: string, haystack: string) {
  if (!needle) return true;
  if (needle.length > haystack.length) return false;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

interface PreparedPromptSearchQuery {
  normalizedQuery: string;
  keywords: string[];
  allowAsciiSubsequence: boolean;
}

/**
 * 预处理搜索输入：折叠空白、提取去重小写词元，并判定是否允许纯 ASCII 字母数字有界子序列兜底。
 *
 * 默认关闭中日韩（CJK）字符跳字子序列匹配，避免中文短词误命中无关长标题。
 *
 * @param trimmedQuery - 已去首尾空白的非空搜索词
 * @returns 预处理后的查询上下文
 * @throws {never} 本函数不主动抛出异常
 */
function preparePromptSearchQuery(
  trimmedQuery: string,
): PreparedPromptSearchQuery {
  const rawTerms = trimmedQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  const keywords = Array.from(new Set(rawTerms));
  const normalizedQuery =
    keywords.length === 1 ? keywords[0] : rawTerms.join(" ");
  const allowAsciiSubsequence =
    keywords.length === 1 &&
    ASCII_ALNUM_SUBSEQUENCE_PATTERN.test(normalizedQuery);

  return {
    normalizedQuery,
    keywords,
    allowAsciiSubsequence,
  };
}

/**
 * 计算单关键词模式下 Prompt 摘要的相关性得分。
 *
 * 严格遵循：标题精确 > 标题前缀 > 标题包含 > 描述包含 > 标签精确 > 标签包含 >
 * 正文全文命中 > 纯 ASCII 有界子序列兜底。
 *
 * @param titleLower - 小写标题
 * @param descLower - 小写描述
 * @param lowerTags - 小写标签数组
 * @param query - 预处理后的单关键词查询上下文
 * @param matchedFullText - 是否命中底层全文检索
 * @returns 相关性得分；0 表示未命中
 * @throws {never} 本函数不主动抛出异常
 */
function scoreSingleKeywordMatch(
  titleLower: string,
  descLower: string,
  lowerTags: string[],
  query: PreparedPromptSearchQuery,
  matchedFullText: boolean,
): number {
  let score = 0;
  const term = query.normalizedQuery;

  if (titleLower === term) {
    score += SCORE_TITLE_EXACT;
  } else if (titleLower.startsWith(term)) {
    score += SCORE_TITLE_PREFIX;
  } else if (titleLower.includes(term)) {
    score += SCORE_TITLE_CONTAINS;
  }

  if (descLower.includes(term)) {
    score += SCORE_DESCRIPTION_CONTAINS;
  }

  let hasExactTagMatch = false;
  let hasPartialTagMatch = false;
  for (const tagLower of lowerTags) {
    if (tagLower === term) {
      hasExactTagMatch = true;
      break;
    }
    if (tagLower.includes(term)) {
      hasPartialTagMatch = true;
    }
  }

  if (hasExactTagMatch) {
    score += SCORE_TAG_EXACT;
  } else if (hasPartialTagMatch) {
    score += SCORE_TAG_CONTAINS;
  }

  if (matchedFullText) {
    score += SCORE_FULLTEXT_MATCH;
  }

  if (score === 0 && query.allowAsciiSubsequence) {
    const compactTitle = titleLower.replace(/\s+/g, "");
    if (
      compactTitle.length <= MAX_SUBSEQUENCE_TITLE_LENGTH &&
      isSubsequence(term, compactTitle)
    ) {
      return SCORE_TITLE_ASCII_SUBSEQUENCE;
    }
  }

  return score;
}

/**
 * 计算多关键词模式下 Prompt 摘要的严格 AND 资格与密度分级得分。
 *
 * 仅当本地（标题/描述/标签）覆盖全部词元，或命中底层已完成全列多词 AND 的 `fullTextMatchedIds` 时入选；
 * 入选后按整语标题匹配、全词命中标题与各字段命中密度严格分层排序。
 *
 * @param titleLower - 小写标题
 * @param descLower - 小写描述
 * @param lowerTags - 小写标签数组
 * @param query - 预处理后的多关键词查询上下文
 * @param matchedFullText - 是否命中底层全文检索
 * @returns 相关性得分；0 表示不满足严格 AND 条件
 * @throws {never} 本函数不主动抛出异常
 */
function scoreMultiKeywordMatch(
  titleLower: string,
  descLower: string,
  lowerTags: string[],
  query: PreparedPromptSearchQuery,
  matchedFullText: boolean,
): number {
  let localMatchedCount = 0;
  let titleMatchCount = 0;
  let descMatchCount = 0;
  let exactTagMatchCount = 0;
  let partialOnlyTagMatchCount = 0;

  for (const keyword of query.keywords) {
    const inTitle = titleLower.includes(keyword);
    const inDesc = descLower.includes(keyword);
    let inExactTag = false;
    let inPartialTag = false;

    for (const tagLower of lowerTags) {
      if (tagLower === keyword) {
        inExactTag = true;
        break;
      }
      if (tagLower.includes(keyword)) {
        inPartialTag = true;
      }
    }

    if (inTitle) titleMatchCount += 1;
    if (inDesc) descMatchCount += 1;
    if (inExactTag) {
      exactTagMatchCount += 1;
    } else if (inPartialTag) {
      partialOnlyTagMatchCount += 1;
    }

    if (inTitle || inDesc || inExactTag || inPartialTag) {
      localMatchedCount += 1;
    }
  }

  const allKeywordsMatchedLocally = localMatchedCount === query.keywords.length;
  if (!allKeywordsMatchedLocally && !matchedFullText) {
    return 0;
  }

  let score = 0;
  if (titleLower === query.normalizedQuery) {
    score += SCORE_TITLE_EXACT;
  } else if (titleLower.startsWith(query.normalizedQuery)) {
    score += SCORE_TITLE_PREFIX;
  } else if (titleLower.includes(query.normalizedQuery)) {
    score += SCORE_TITLE_CONTAINS;
  }

  const totalKeywords = query.keywords.length;
  if (titleMatchCount === totalKeywords) {
    score += SCORE_MULTI_ALL_IN_TITLE;
  }

  score += Math.round(
    (titleMatchCount / totalKeywords) * SCORE_MULTI_TITLE_DENSITY_MAX,
  );
  if (titleLower.startsWith(query.keywords[0])) {
    score += SCORE_MULTI_TITLE_PREFIX_BONUS;
  }
  score += Math.round(
    (descMatchCount / totalKeywords) * SCORE_MULTI_DESC_DENSITY_MAX,
  );
  score += Math.round(
    (exactTagMatchCount / totalKeywords) * SCORE_MULTI_TAG_EXACT_DENSITY_MAX +
      (partialOnlyTagMatchCount / totalKeywords) *
        SCORE_MULTI_TAG_CONTAINS_DENSITY_MAX,
  );

  if (allKeywordsMatchedLocally) {
    score += SCORE_LOCAL_ALL_KEYWORDS;
  }
  if (matchedFullText) {
    score += SCORE_FULLTEXT_MATCH;
  }

  return score;
}

/**
 * 计算单条 Prompt 摘要与搜索词的相关性得分。
 *
 * 单关键词模式保证严格分层顺序（标题精确 > 标题前缀 > 标题包含 > 描述 > 标签精确 >
 * 标签包含 > 全文正文/备注 > 纯 ASCII 有界子序列兜底）；多关键词模式强制严格 AND 并按
 * 标题/描述/标签命中密度分级排序。
 *
 * @param prompt - 列表轻量摘要条目
 * @param query - 预处理后的搜索查询上下文
 * @param fullTextMatchedIds - 底层 SQLite/Web 全文检索返回的命中 ID 集合
 * @returns 相关性得分；0 表示未命中
 * @throws {never} 本函数不主动抛出异常
 */
function scorePromptSearchMatch(
  prompt: PromptSummary,
  query: PreparedPromptSearchQuery,
  fullTextMatchedIds?: ReadonlySet<string>,
): number {
  const titleLower = prompt.title.toLowerCase();
  const descLower = (prompt.description || "").toLowerCase();
  const lowerTags =
    prompt.tags.length > 0
      ? prompt.tags.map((tag) => tag.toLowerCase())
      : [];
  const matchedFullText = Boolean(fullTextMatchedIds?.has(prompt.id));

  if (query.keywords.length > 1) {
    return scoreMultiKeywordMatch(
      titleLower,
      descLower,
      lowerTags,
      query,
      matchedFullText,
    );
  }

  return scoreSingleKeywordMatch(
    titleLower,
    descLower,
    lowerTags,
    query,
    matchedFullText,
  );
}

export function filterVisiblePrompts({
  prompts,
  selectedFolderId,
  folders,
  unlockedFolderIds,
  includeHiddenFolders = false,
  searchQuery = "",
  filterTags = [],
  promptTypeFilter,
  fullTextMatchedIds,
}: FilterVisiblePromptsOptions): PromptSummary[] {
  let result = prompts;

  if (selectedFolderId && selectedFolderId !== "favorites") {
    const visibleFolderIds = collectDescendantFolderIds(folders, [selectedFolderId]);
    const lockedFolderIds = collectLockedPrivateFolderIds(
      folders,
      unlockedFolderIds,
    );
    result = result.filter(
      (prompt) =>
        prompt.folderId &&
        visibleFolderIds.has(prompt.folderId) &&
        !lockedFolderIds.has(prompt.folderId),
    );
  } else {
    const privateFolderIds = collectPrivateFolderScopeIds(folders);
    if (privateFolderIds.size > 0) {
      result = result.filter(
        (prompt) =>
          !prompt.folderId || !privateFolderIds.has(prompt.folderId),
      );
    }

    const visibilityOptions = {
      selectedFolderId,
      includeHiddenFolders,
    };
    if (isAllPromptsDefaultView(visibilityOptions)) {
      const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
      if (hiddenFolderIds.size > 0) {
        result = result.filter((prompt) => {
          return !isPromptHiddenInAllView(
            prompt,
            hiddenFolderIds,
            visibilityOptions,
          );
        });
      }
    }

    if (selectedFolderId === "favorites") {
      result = result.filter((prompt) => prompt.isFavorite);
    }
  }

  const trimmedQuery = searchQuery.trim();
  if (trimmedQuery) {
    const preparedQuery = preparePromptSearchQuery(trimmedQuery);
    const scored: Array<{ prompt: PromptSummary; score: number }> = [];

    for (const prompt of result) {
      const score = scorePromptSearchMatch(
        prompt,
        preparedQuery,
        fullTextMatchedIds,
      );
      if (score > 0) {
        scored.push({ prompt, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    result = scored.map((item) => item.prompt);
  }

  if (filterTags.length > 0) {
    result = result.filter((prompt) =>
      filterTags.every((tag) => prompt.tags.includes(tag)),
    );
  }

  if (promptTypeFilter !== "all") {
    result = result.filter(
      (prompt) => (prompt.promptType || "text") === promptTypeFilter,
    );
  }

  return result;
}

export function sortVisiblePrompts(
  prompts: PromptSummary[],
  sortBy: SortBy,
  sortOrder: SortOrder,
): PromptSummary[] {
  const sorted = [...prompts];
  const childCountById =
    sortBy === "childCount" ? getDirectChildCountById(prompts) : new Map();
  sorted.sort((a, b) => {
    let comparison = 0;
    switch (sortBy) {
      case "updatedAt":
        comparison =
          new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
        break;
      case "createdAt":
        comparison =
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        break;
      case "title":
        comparison = a.title.localeCompare(b.title);
        break;
      case "usageCount":
        comparison = (a.usageCount || 0) - (b.usageCount || 0);
        break;
      case "childCount":
        comparison =
          (childCountById.get(a.id) ?? 0) - (childCountById.get(b.id) ?? 0);
        break;
      default:
        comparison = 0;
    }

    const sortComparison = sortOrder === "asc" ? comparison : -comparison;
    if (sortBy === "childCount" && sortComparison !== 0) {
      return sortComparison;
    }

    const pinComparison = comparePinned(a, b);
    if (pinComparison !== 0) return pinComparison;

    return sortComparison;
  });

  return sorted;
}

function comparePinned(a: PromptSummary, b: PromptSummary): number {
  if (a.isPinned && !b.isPinned) return -1;
  if (!a.isPinned && b.isPinned) return 1;
  return 0;
}

function getDirectChildCountById(prompts: PromptSummary[]): Map<string, number> {
  const promptIds = new Set(prompts.map((prompt) => prompt.id));
  const childCountById = new Map<string, number>();

  for (const prompt of prompts) {
    const parentId = prompt.parentId;
    if (!parentId || parentId === prompt.id || !promptIds.has(parentId)) {
      continue;
    }

    childCountById.set(parentId, (childCountById.get(parentId) ?? 0) + 1);
  }

  return childCountById;
}

export function buildPromptStats(prompts: PromptSummary[]): PromptStats {
  const tagSet = new Set<string>();
  let favoriteCount = 0;
  let textCount = 0;
  let imageCount = 0;
  let videoCount = 0;

  for (const prompt of prompts) {
    if (prompt.isFavorite) favoriteCount++;
    if (!prompt.promptType || prompt.promptType === "text") {
      textCount++;
    } else if (prompt.promptType === "image") {
      imageCount++;
    } else if (prompt.promptType === "video") {
      videoCount++;
    }

    for (const tag of prompt.tags) {
      tagSet.add(tag);
    }
  }

  return {
    totalCount: prompts.length,
    favoriteCount,
    textCount,
    imageCount,
    videoCount,
    uniqueTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
  };
}

export interface FilterGraphVisiblePromptsOptions {
  prompts: readonly PromptSummary[];
  folders: readonly Folder[];
  unlockedFolderIds: ReadonlySet<string>;
  includeHiddenFolders?: boolean;
}

/**
 * 计算关系图谱中允许展示的 Prompt 列表。
 *
 * 严格遵循与主列表一致的双重可见性隔离：
 * 1. 按 `collectLockedPrivateFolderIds`（与 `isFolderLockedByPrivatePolicy` 等价）排除所有上锁私密目录及嵌套子目录；
 * 2. 按「全部提示词」视图口径应用 `hideInAll` 过滤（支持 `includeHiddenFolders` 临时显示开关）。
 *
 * @param options - 图谱可见性过滤参数
 * @returns 可在关系图谱中绘制与访问的 Prompt 列表
 * @throws {never} 本函数为纯过滤计算，不抛出异常
 */
export function filterGraphVisiblePrompts({
  prompts,
  folders,
  unlockedFolderIds,
  includeHiddenFolders = false,
}: FilterGraphVisiblePromptsOptions): PromptSummary[] {
  const unlockedPrompts = filterUnlockedPrompts(
    prompts,
    folders,
    unlockedFolderIds,
  );
  return filterPromptsHiddenInAllView(unlockedPrompts, folders, {
    selectedFolderId: null,
    includeHiddenFolders,
  });
}

/**
 * 按可见 Prompt ID 集合裁剪关系边，确保任一端不可见的关系边绝不透出到图谱或详情面板。
 *
 * @param relations - 原始关系边列表
 * @param visiblePromptIds - 当前允许展示的 Prompt ID 集合
 * @returns 两端均处于可见集合内的关系边数组
 * @throws {never} 本函数为纯过滤计算，不抛出异常
 */
export function filterRelationsForVisiblePrompts(
  relations: readonly PromptRelation[],
  visiblePromptIds: ReadonlySet<string>,
): PromptRelation[] {
  if (relations.length === 0 || visiblePromptIds.size === 0) {
    return [];
  }

  return relations.filter(
    (relation) =>
      visiblePromptIds.has(relation.sourcePromptId) &&
      visiblePromptIds.has(relation.targetPromptId),
  );
}

export interface FilterSidebarTagSourcePromptsOptions {
  prompts: readonly PromptSummary[];
  folders: readonly Folder[];
  selectedFolderId: string | null;
  unlockedFolderIds: ReadonlySet<string>;
  includeHiddenFolders?: boolean;
}

/**
 * 计算侧栏标签云提取标签时允许读取的 Prompt 集合。
 *
 * - 始终排除处于上锁私密目录及嵌套子目录内的 Prompt，防止未解锁私密目录专属标签泄露；
 * - 仅当开启临时显示隐藏目录、处于「收藏」视图或显式进入 `hideInAll` 隐藏目录子树时才纳入非私密隐藏目录标签，
 *   避免在默认「全部」或普通目录视图下透出无关隐藏目录专属标签。
 *
 * @param options - 侧栏当前目录、解锁态与隐藏目录开关上下文
 * @returns 可用于聚合侧栏标签云的 Prompt 列表
 * @throws {never} 本函数为纯过滤计算，不抛出异常
 */
export function filterSidebarTagSourcePrompts({
  prompts,
  folders,
  selectedFolderId,
  unlockedFolderIds,
  includeHiddenFolders = false,
}: FilterSidebarTagSourcePromptsOptions): PromptSummary[] {
  const unlockedPrompts = filterUnlockedPrompts(
    prompts,
    folders,
    unlockedFolderIds,
  );
  if (includeHiddenFolders || selectedFolderId === "favorites") {
    return unlockedPrompts;
  }

  const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
  if (hiddenFolderIds.size === 0) {
    return unlockedPrompts;
  }

  if (selectedFolderId && hiddenFolderIds.has(selectedFolderId)) {
    return unlockedPrompts;
  }

  return unlockedPrompts.filter((prompt) => {
    if (!prompt.folderId) {
      return true;
    }
    return !hiddenFolderIds.has(prompt.folderId);
  });
}
