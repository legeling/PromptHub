import type { PromptType, Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import {
  collectFolderSubtreeIds,
  collectHiddenInAllFolderIds,
  collectPrivateFolderIds,
  isAllPromptsDefaultView,
  isPromptHiddenInAllView,
} from "@prompthub/shared/utils/folder-visibility";
import type { SortBy, SortOrder } from "../stores/prompt.store";

export { collectHiddenInAllFolderIds };

export type PromptTypeFilter = "all" | PromptType;

interface FilterVisiblePromptsOptions {
  prompts: PromptSummary[];
  selectedFolderId: string | null;
  folders: Folder[];
  unlockedFolderIds: Set<string>;
  includeHiddenFolders?: boolean;
  searchQuery?: string;
  filterTags?: string[];
  promptTypeFilter: PromptTypeFilter;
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

export function filterVisiblePrompts({
  prompts,
  selectedFolderId,
  folders,
  unlockedFolderIds,
  includeHiddenFolders = false,
  searchQuery = "",
  filterTags = [],
  promptTypeFilter,
}: FilterVisiblePromptsOptions): PromptSummary[] {
  let result = prompts;

  if (selectedFolderId && selectedFolderId !== "favorites") {
    const visibleFolderIds = collectDescendantFolderIds(folders, [selectedFolderId]);
    const lockedFolderIds = collectDescendantFolderIds(
      folders,
      folders
        .filter((folder) => folder.isPrivate && !unlockedFolderIds.has(folder.id))
        .map((folder) => folder.id),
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
      .map((prompt) => {
        let score = 0;
        const titleLower = prompt.title.toLowerCase();
        const descLower = (prompt.description || "").toLowerCase();

        if (titleLower === queryLower) score += 100;
        else if (titleLower.includes(queryLower)) score += 50;
        else if (
          queryCompact.length >= 2 &&
          isSubsequence(queryCompact, titleLower.replace(/\s+/g, ""))
        ) {
          score += 30;
        }

        if (descLower.includes(queryLower)) score += 20;

        const searchableText = [
          prompt.title,
          prompt.description || "",
        ]
          .join(" ")
          .toLowerCase();

        if (keywords.every((keyword) => searchableText.includes(keyword))) {
          score += 10;
        }

        return { prompt, score };
      })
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
