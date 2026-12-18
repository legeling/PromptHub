import type { PromptTypeFilter } from "../../services/prompt-filter";
import { useEffect, useMemo } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  Folder,
  OutputFormatItem,
  Prompt,
  PromptRelation,
  PromptSummary,
} from "@prompthub/shared/types";
import type { TFunction } from "i18next";
import { FolderIcon } from "lucide-react";
import {
  collectHiddenInAllFolderIds,
  filterUnlockedPrompts,
  isPromptHiddenInAllView,
  isPromptLockedByPrivatePolicy,
} from "@prompthub/shared/utils/folder-visibility";
import { usePromptDetail } from "../../hooks/usePromptDetail";
import { usePromptFullTextSearchState } from "../../hooks/usePromptFullTextSearchIds";
import {
  filterRelationsForVisiblePrompts,
  filterVisiblePrompts,
  sortVisiblePrompts,
} from "../../services/prompt-filter";
import type { SortBy, SortOrder } from "../../stores/prompt.store";
import { getHighlightTerms } from "./PromptVirtualizedList";
import { renderFolderIcon } from "./folderIconHelper";
import { getPromptHierarchyMeta } from "../prompt/prompt-drag-utils";
import { getFlattenedTree } from "./tree/utilities";

function usePromptWorkspaceLanguage(language: string | undefined) {
  return useMemo(() => getPromptWorkspaceLanguage(language), [language]);
}

function getPromptWorkspaceLanguage(language: string | undefined) {
  const normalized = (language || "").toLowerCase();
  return {
    preferEnglish: !normalized.startsWith("zh"),
    uiLangTag: getLanguageTag(normalized),
  };
}

function getLanguageTag(language: string) {
  if (!language) return "LANG";
  if (language.startsWith("zh")) return "ZH";
  if (language.startsWith("ja")) return "JA";
  if (language.startsWith("en")) return "EN";
  return language.split("-")[0].toUpperCase();
}

interface PromptVisibilityParams {
  isBatchSelectionActive: boolean;
  filterTags: string[];
  folders: Folder[];
  includeHiddenFolders?: boolean;
  lastSelectedId: string | null;
  promptTypeFilter: PromptTypeFilter;
  prompts: PromptSummary[];
  searchQuery: string;
  selectedFolderId: string | null;
  selectedId: string | null;
  selectedIds: string[];
  setCollapsedPromptIds: Dispatch<SetStateAction<Set<string>>>;
  sortBy: SortBy;
  sortOrder: SortOrder;
  selectPrompt: (id: string | null) => void;
  setSelectedIds?: (ids: string[]) => void;
  exitBatchSelection?: () => void;
  unlockedFolderIds: Set<string>;
}

function usePromptWorkspaceVisibility(params: PromptVisibilityParams) {
  const {
    filteredPrompts,
    fullTextMatchedIds,
    isFullTextSearchPending,
    nonSearchScopePromptIdSet,
  } = useFilteredPrompts(params);
  const hasSearchQuery = params.searchQuery.trim().length > 0;
  const sortedPrompts = useMemo(() => {
    if (hasSearchQuery) {
      return filteredPrompts;
    }

    return sortVisiblePrompts(filteredPrompts, params.sortBy, params.sortOrder);
  }, [filteredPrompts, hasSearchQuery, params.sortBy, params.sortOrder]);
  const visiblePromptIdSet = useMemo(
    () => new Set(sortedPrompts.map((prompt) => prompt.id)),
    [sortedPrompts],
  );
  const batchPruningAllowedIdSet = useMemo(() => {
    if (isFullTextSearchPending && nonSearchScopePromptIdSet) {
      return nonSearchScopePromptIdSet;
    }

    return visiblePromptIdSet;
  }, [
    isFullTextSearchPending,
    nonSearchScopePromptIdSet,
    visiblePromptIdSet,
  ]);
  const visibleHierarchyMeta = useMemo(
    () => getPromptHierarchyMeta(sortedPrompts),
    [sortedPrompts],
  );
  const isSelectedHiddenByFolderRule = useMemo(() => {
    if (!params.selectedId || visiblePromptIdSet.has(params.selectedId)) {
      return false;
    }
    const targetPrompt = params.prompts.find(
      (prompt) => prompt.id === params.selectedId,
    );
    if (!targetPrompt) {
      return false;
    }
    if (
      isPromptLockedByPrivatePolicy(
        targetPrompt,
        params.folders,
        params.unlockedFolderIds,
      )
    ) {
      return true;
    }
    const hiddenFolderIds = collectHiddenInAllFolderIds(params.folders);
    return isPromptHiddenInAllView(targetPrompt, hiddenFolderIds, {
      selectedFolderId: params.selectedFolderId,
      includeHiddenFolders: params.includeHiddenFolders,
    });
  }, [
    params.folders,
    params.includeHiddenFolders,
    params.prompts,
    params.selectedFolderId,
    params.selectedId,
    params.unlockedFolderIds,
    visiblePromptIdSet,
  ]);
  const visibleSelectedIds = useMemo(
    () => params.selectedIds.filter((id) => visiblePromptIdSet.has(id)),
    [params.selectedIds, visiblePromptIdSet],
  );
  const isEffectiveBatchSelection =
    params.isBatchSelectionActive && visibleSelectedIds.length > 0;
  // 激活搜索且非有效批选态时，若当前 selectedId 已脱出搜索结果集（如搜索 0 结果或改词/改标题不再命中），
  // 仅收口派生 effectiveSelectedId，避免详情区残留旧 Prompt，同时不清空 store.selectedId 以保护未保存草稿与退搜恢复。
  const isSelectedExcludedByActiveSearch = useMemo(() => {
    if (!hasSearchQuery || !params.selectedId || isEffectiveBatchSelection) {
      return false;
    }

    return !visiblePromptIdSet.has(params.selectedId);
  }, [
    hasSearchQuery,
    isEffectiveBatchSelection,
    params.selectedId,
    visiblePromptIdSet,
  ]);
  const effectiveSelectedId = useMemo(() => {
    if (isSelectedHiddenByFolderRule || isSelectedExcludedByActiveSearch) {
      return null;
    }

    return params.selectedId;
  }, [
    isSelectedExcludedByActiveSearch,
    isSelectedHiddenByFolderRule,
    params.selectedId,
  ]);
  useVisibleBatchSelectionPruning(
    params.isBatchSelectionActive,
    params.selectedIds,
    batchPruningAllowedIdSet,
    params.setSelectedIds,
    params.exitBatchSelection,
  );
  useHiddenSelectedPromptCleanup(
    isSelectedHiddenByFolderRule,
    params.isBatchSelectionActive,
    visibleSelectedIds.length,
    params.selectPrompt,
  );
  usePromptSelectionRestore(
    params.isBatchSelectionActive,
    hasSearchQuery,
    effectiveSelectedId,
    params.lastSelectedId,
    sortedPrompts,
    params.selectPrompt,
  );
  useCollapsedPromptCleanup(visiblePromptIdSet, params.setCollapsedPromptIds);
  return {
    batchPruningAllowedIdSet,
    effectiveSelectedId,
    fullTextMatchedIds,
    sortedPrompts,
    visiblePrompts: sortedPrompts,
    visiblePromptIdSet,
    visibleSelectedIds,
    visibleHierarchyMeta,
  };
}

/**
 * 批量多选模式下，当可见列表缩小（如恢复隐藏文件夹）时自动裁剪 `selectedIds`，
 * 防止工具栏计数错位或批量操作误作用于已隐藏条目。
 *
 * @throws {never} 本 Hook 不主动抛出异常
 */
function useVisibleBatchSelectionPruning(
  isBatchSelectionActive: boolean,
  selectedIds: string[],
  visiblePromptIdSet: Set<string>,
  setSelectedIds?: (ids: string[]) => void,
  exitBatchSelection?: () => void,
) {
  useEffect(() => {
    if (!isBatchSelectionActive || selectedIds.length === 0) {
      return;
    }
    const kept = selectedIds.filter((id) => visiblePromptIdSet.has(id));
    if (kept.length === selectedIds.length) {
      return;
    }
    if (kept.length === 0) {
      if (exitBatchSelection) {
        exitBatchSelection();
        return;
      }
      if (setSelectedIds) {
        setSelectedIds([]);
      }
      return;
    }
    if (setSelectedIds) {
      setSelectedIds(kept);
    }
  }, [
    exitBatchSelection,
    isBatchSelectionActive,
    selectedIds,
    setSelectedIds,
    visiblePromptIdSet,
  ]);
}

/**
 * 在默认「全部提示词」视图下，当当前单选的提示词因文件夹 `hideInAll` 规则变为不可见时，
 * 同步清空选中态，避免右侧详情区残留已隐藏条目。
 *
 * @throws {never} 本 Hook 不主动抛出异常
 */
function useHiddenSelectedPromptCleanup(
  isSelectedHiddenByFolderRule: boolean,
  isBatchSelectionActive: boolean,
  visibleSelectedCount: number,
  selectPrompt: (id: string | null) => void,
) {
  useEffect(() => {
    if (!isSelectedHiddenByFolderRule) {
      return;
    }
    if (isBatchSelectionActive && visibleSelectedCount > 0) {
      return;
    }
    selectPrompt(null);
  }, [
    isBatchSelectionActive,
    isSelectedHiddenByFolderRule,
    selectPrompt,
    visibleSelectedCount,
  ]);
}

function useFilteredPrompts(params: PromptVisibilityParams) {
  const { matchedIds: fullTextMatchedIds, isPending: isFullTextSearchPending } =
    usePromptFullTextSearchState(params.searchQuery, params.prompts);

  const filteredPrompts = useMemo(
    () =>
      filterVisiblePrompts({
        prompts: params.prompts,
        selectedFolderId: params.selectedFolderId,
        folders: params.folders,
        unlockedFolderIds: params.unlockedFolderIds,
        includeHiddenFolders: params.includeHiddenFolders,
        searchQuery: params.searchQuery,
        filterTags: params.filterTags,
        promptTypeFilter: params.promptTypeFilter,
        fullTextMatchedIds,
      }),
    [
      fullTextMatchedIds,
      params.filterTags,
      params.folders,
      params.includeHiddenFolders,
      params.promptTypeFilter,
      params.prompts,
      params.searchQuery,
      params.selectedFolderId,
      params.unlockedFolderIds,
    ],
  );

  // 全文检索尚在防抖或异步等待期间，按当前目录、私密锁、隐藏规则、类型与标签计算
  // 未受残缺搜索影响的可见范围，使真实删除、私密重锁与隐藏生效仍立即裁剪，
  // 同时避免正文命中条目在全文返回前被永久移出批选或误退批选态。
  const nonSearchScopePromptIdSet = useMemo(() => {
    if (!isFullTextSearchPending) {
      return null;
    }

    const scopePrompts = filterVisiblePrompts({
      prompts: params.prompts,
      selectedFolderId: params.selectedFolderId,
      folders: params.folders,
      unlockedFolderIds: params.unlockedFolderIds,
      includeHiddenFolders: params.includeHiddenFolders,
      searchQuery: "",
      filterTags: params.filterTags,
      promptTypeFilter: params.promptTypeFilter,
    });

    return new Set(scopePrompts.map((prompt) => prompt.id));
  }, [
    isFullTextSearchPending,
    params.filterTags,
    params.folders,
    params.includeHiddenFolders,
    params.promptTypeFilter,
    params.prompts,
    params.selectedFolderId,
    params.unlockedFolderIds,
  ]);

  return {
    filteredPrompts,
    fullTextMatchedIds,
    isFullTextSearchPending,
    nonSearchScopePromptIdSet,
  };
}

/**
 * 在非搜索、非批选且当前无选中项时，若当前可见列表仍包含 `lastSelectedId`，则自动恢复上次选中项。
 *
 * 激活搜索时交由顶栏搜索导航统一管理选中，避免与搜索结果首位定位产生竞争。
 *
 * @param isBatchSelectionActive - 当前是否处于批量多选模式
 * @param hasSearchQuery - 当前是否处于非空搜索激活态
 * @param selectedId - 派生后的当前有效选中 ID
 * @param lastSelectedId - 上次单选记忆的 Prompt ID
 * @param prompts - 当前可见 Prompt 列表
 * @param selectPrompt - 单选切换回调
 * @throws {never} 本 Hook 不主动抛出异常
 */
function usePromptSelectionRestore(
  isBatchSelectionActive: boolean,
  hasSearchQuery: boolean,
  selectedId: string | null,
  lastSelectedId: string | null,
  prompts: PromptSummary[],
  selectPrompt: (id: string | null) => void,
) {
  useEffect(() => {
    if (
      isBatchSelectionActive ||
      hasSearchQuery ||
      selectedId ||
      !lastSelectedId
    ) {
      return;
    }

    if (prompts.some((prompt) => prompt.id === lastSelectedId)) {
      selectPrompt(lastSelectedId);
    }
  }, [
    hasSearchQuery,
    isBatchSelectionActive,
    lastSelectedId,
    prompts,
    selectPrompt,
    selectedId,
  ]);
}

function useCollapsedPromptCleanup(
  visiblePromptIdSet: Set<string>,
  setCollapsedPromptIds: Dispatch<SetStateAction<Set<string>>>,
) {
  useEffect(() => {
    setCollapsedPromptIds((currentIds) => {
      const nextIds = new Set(
        Array.from(currentIds).filter((id) => visiblePromptIdSet.has(id)),
      );
      return nextIds.size === currentIds.size ? currentIds : nextIds;
    });
  }, [setCollapsedPromptIds, visiblePromptIdSet]);
}

function useSelectedPromptData(
  prompts: PromptSummary[],
  selectedId: string | null,
  relations: PromptRelation[],
  outputFormatItems: OutputFormatItem[],
) {
  const promptById = useMemo(
    () => new Map(prompts.map((prompt) => [prompt.id, prompt])),
    [prompts],
  );
  // Full content of the selected prompt is loaded on demand so the list
  // projection stays light; the detail pane / edit modal need userPrompt &
  // variables. The detail cache makes repeat opens instant.
  // 选中 prompt 的完整内容按需加载，详情/编辑面板需要 userPrompt 与 variables。
  const { prompt: selectedPrompt } = usePromptDetail(selectedId);
  const selectedPromptRelations = useMemo(
    () => getSelectedRelations(relations, selectedId ?? undefined),
    [relations, selectedId],
  );
  const selectedParentPrompt = useMemo(
    () =>
      selectedPrompt?.parentId
        ? (promptById.get(selectedPrompt.parentId) ?? null)
        : null,
    [promptById, selectedPrompt?.parentId],
  );
  const selectedChildPrompts = useMemo(
    () => getPromptChildren(prompts, selectedId ?? undefined),
    [prompts, selectedId],
  );
  const selectedOutputFormatCount = selectedPrompt
    ? outputFormatItems.filter(
        (item) => item.sourcePromptId === selectedPrompt.id,
      ).length
    : 0;
  return {
    selectedPrompt,
    promptById,
    selectedPromptRelations,
    selectedParentPrompt,
    selectedChildPrompts,
    selectedRelationshipCount:
      selectedPromptRelations.length +
      (selectedParentPrompt ? 1 : 0) +
      selectedChildPrompts.length,
    selectedOutputFormatCount,
  };
}

function getSelectedRelations(
  relations: PromptRelation[],
  promptId: string | undefined,
) {
  return promptId
    ? relations.filter(
        (relation) =>
          relation.sourcePromptId === promptId ||
          relation.targetPromptId === promptId,
      )
    : [];
}

function getPromptChildren(prompts: PromptSummary[], promptId: string | undefined) {
  if (!promptId) return [];
  return prompts
    .filter((prompt) => prompt.parentId === promptId)
    .sort(
      (left, right) =>
        (left.order ?? 0) - (right.order ?? 0) ||
        left.title.localeCompare(right.title),
    );
}

function useSelectedPromptLanguage(
  selectedPrompt: Prompt | undefined,
  preferEnglish: boolean,
  setShowEnglish: Dispatch<SetStateAction<boolean>>,
) {
  useEffect(() => {
    const canShowEnglish = Boolean(
      selectedPrompt?.systemPromptEn || selectedPrompt?.userPromptEn,
    );
    setShowEnglish((current) =>
      canShowEnglish
        ? current === preferEnglish
          ? current
          : preferEnglish
        : false,
    );
  }, [
    preferEnglish,
    selectedPrompt?.id,
    selectedPrompt?.systemPromptEn,
    selectedPrompt?.userPromptEn,
    setShowEnglish,
  ]);
}

function useFolderPresentation(folders: Folder[], t: TFunction) {
  const flattenedFolders = useMemo(
    () =>
      getFlattenedTree(folders, new Set(folders.map((folder) => folder.id))),
    [folders],
  );
  const folderNameById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder.name])),
    [folders],
  );
  const folderPathById = useMemo(
    () => getFolderPaths(folders, folderNameById),
    [folderNameById, folders],
  );
  const detailFolderOptions = useMemo(
    () => buildFolderOptions(flattenedFolders, folderPathById, t),
    [flattenedFolders, folderPathById, t],
  );
  return { flattenedFolders, folderPathById, detailFolderOptions };
}

function getFolderPaths(
  folders: Folder[],
  folderNameById: Map<string, string>,
) {
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  return new Map(
    folders.flatMap((folder) => {
      const path = getFolderParentPath(
        folder.parentId ?? null,
        folderById,
        folderNameById,
      );
      return path ? [[folder.id, path] as const] : [];
    }),
  );
}

function getFolderParentPath(
  parentId: string | null,
  folderById: Map<string, Folder>,
  folderNameById: Map<string, string>,
) {
  const ancestors: string[] = [];
  for (let currentId = parentId; currentId; ) {
    const name = folderNameById.get(currentId);
    if (!name) break;
    ancestors.unshift(name);
    currentId = folderById.get(currentId)?.parentId ?? null;
  }
  return ancestors.join(" / ");
}

function buildFolderOptions(
  folders: ReturnType<typeof getFlattenedTree>,
  paths: Map<string, string>,
  t: TFunction,
) {
  return [
    {
      value: "",
      label: (
        <span className="flex min-w-0 items-center gap-2">
          <FolderIcon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate">{t("prompt.noFolder")}</span>
        </span>
      ),
      labelText: t("prompt.noFolder"),
    },
    ...folders.map((folder) =>
      createFolderOption(folder, paths.get(folder.id)),
    ),
  ];
}

function createFolderOption(
  folder: ReturnType<typeof getFlattenedTree>[number],
  parentPath: string | undefined,
) {
  const label = parentPath ? `${parentPath} / ${folder.name}` : folder.name;
  return {
    value: folder.id,
    label: (
      <span className="flex min-w-0 items-center gap-2">
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          {renderFolderIcon(folder.icon)}
        </span>
        <span className="truncate">{label}</span>
      </span>
    ),
    labelText: label,
  };
}

export function usePromptWorkspaceDerived(
  params: PromptVisibilityParams & {
    language: string | undefined;
    outputFormatItems: OutputFormatItem[];
    relations: PromptRelation[];
    setShowEnglish: Dispatch<SetStateAction<boolean>>;
    t: TFunction;
  },
) {
  const language = usePromptWorkspaceLanguage(params.language);
  const visibility = usePromptWorkspaceVisibility(params);
  const unlockedPrompts = useMemo(
    () =>
      filterUnlockedPrompts(
        params.prompts,
        params.folders,
        params.unlockedFolderIds,
      ),
    [params.folders, params.prompts, params.unlockedFolderIds],
  );
  const unlockedPromptIds = useMemo(
    () => new Set(unlockedPrompts.map((prompt) => prompt.id)),
    [unlockedPrompts],
  );
  const unlockedRelations = useMemo(
    () => filterRelationsForVisiblePrompts(params.relations, unlockedPromptIds),
    [params.relations, unlockedPromptIds],
  );
  const selection = useSelectedPromptData(
    unlockedPrompts,
    visibility.effectiveSelectedId,
    unlockedRelations,
    params.outputFormatItems,
  );
  useSelectedPromptLanguage(
    selection.selectedPrompt,
    language.preferEnglish,
    params.setShowEnglish,
  );
  const folders = useFolderPresentation(params.folders, params.t);
  const highlightTerms = useMemo(
    () => getHighlightTerms(params.searchQuery),
    [params.searchQuery],
  );
  const selectedPromptIdSet = useMemo(
    () => new Set(visibility.visibleSelectedIds),
    [visibility.visibleSelectedIds],
  );
  return {
    ...language,
    ...visibility,
    ...selection,
    ...folders,
    highlightTerms,
    selectedPromptIdSet,
  };
}
