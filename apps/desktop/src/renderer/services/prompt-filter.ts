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

const SCORE_TITLE_EXACT = 4000;
const SCORE_TITLE_CONTAINS = 2000;
const SCORE_TITLE_SUBSEQUENCE = 800;
const SCORE_DESCRIPTION_CONTAINS = 300;
const SCORE_TAG_EXACT = 150;
const SCORE_TAG_CONTAINS = 100;
const SCORE_LOCAL_ALL_KEYWORDS = 40;
const SCORE_FULLTEXT_MATCH = 10;
const MIN_SUBSEQUENCE_QUERY_LENGTH = 2;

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

/**
 * 计算单条 Prompt 摘要与搜索词的相关性得分。
 *
 * 权重严格保证分层主导顺序：标题精确 > 标题包含 > 标题子序列 > 描述 > 标签 >
 * 本地多词跨字段命中 > 仅全文正文/备注命中，避免正文长文本命中把标题精确命中顶下去。
 *
 * @param prompt - 列表轻量摘要条目
 * @param queryLower - 去首尾空白后的小写完整查询词
 * @param queryCompact - 去除全部空白后的小写查询词（用于子序列匹配）
 * @param keywords - 空白拆分后的小写词元数组
 * @param fullTextMatchedIds - 底层 SQLite/Web 全文检索返回的命中 ID 集合
 * @returns 相关性得分；0 表示未命中
 * @throws {never} 本函数不主动抛出异常
 */
function scorePromptSearchMatch(
  prompt: PromptSummary,
  queryLower: string,
  queryCompact: string,
  keywords: string[],
  fullTextMatchedIds?: ReadonlySet<string>,
): number {
  let score = 0;
  const titleLower = prompt.title.toLowerCase();
  const descLower = (prompt.description || "").toLowerCase();

  if (titleLower === queryLower) {
    score += SCORE_TITLE_EXACT;
  } else if (titleLower.includes(queryLower)) {
    score += SCORE_TITLE_CONTAINS;
  } else if (
    queryCompact.length >= MIN_SUBSEQUENCE_QUERY_LENGTH &&
    isSubsequence(queryCompact, titleLower.replace(/\s+/g, ""))
  ) {
    score += SCORE_TITLE_SUBSEQUENCE;
  }

  if (descLower.includes(queryLower)) {
    score += SCORE_DESCRIPTION_CONTAINS;
  }

  let hasExactTagMatch = false;
  let hasPartialTagMatch = false;
  const lowerTags: string[] = [];

  for (const tag of prompt.tags) {
    const tagLower = tag.toLowerCase();
    lowerTags.push(tagLower);

    if (tagLower === queryLower) {
      hasExactTagMatch = true;
    } else if (tagLower.includes(queryLower)) {
      hasPartialTagMatch = true;
    }
  }

  if (hasExactTagMatch) {
    score += SCORE_TAG_EXACT;
  } else if (hasPartialTagMatch) {
    score += SCORE_TAG_CONTAINS;
  }

  const searchableText = [
    titleLower,
    descLower,
    ...lowerTags,
  ].join(" ");

  if (keywords.every((keyword) => searchableText.includes(keyword))) {
    score += SCORE_LOCAL_ALL_KEYWORDS;
  }

  if (fullTextMatchedIds && fullTextMatchedIds.has(prompt.id)) {
    score += SCORE_FULLTEXT_MATCH;
  }

  return score;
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
    const queryLower = trimmedQuery.toLowerCase();
    const queryCompact = queryLower.replace(/\s+/g, "");
    const keywords = queryLower.split(/\s+/).filter((keyword) => keyword.length > 0);

    result = result
      .map((prompt) => ({
        prompt,
        score: scorePromptSearchMatch(
          prompt,
          queryLower,
          queryCompact,
          keywords,
          fullTextMatchedIds,
        ),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.prompt);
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
