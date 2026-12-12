import { isPromptUpdateConflict, type PromptUpdateCondition } from "@prompthub/shared/utils/prompt-update-condition";
import type { PromptTypeFilter } from "../services/prompt-filter";
import type { PreparedWorkspaceRefresh } from "../services/local-data-refresh";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type {
  Prompt,
  PromptSummary,
  CreatePromptDTO,
  CreatePromptRelationDTO,
  CreateOutputFormatItemDTO,
  OutputFormatItem,
  PromptRelation,
  UpdatePromptDTO,
  UpdatePromptRelationDTO,
} from "@prompthub/shared/types";
import * as db from "../services/database";
import { promptToSummary } from "../services/database";
import { scheduleAllSaveSync } from "../services/webdav-save-sync";
import {
  refreshCommunityShareRecordIfShared,
  refreshCommunityShareRecordsIfLoaded,
} from "../components/community-share/useCommunityShareState";
import {
  reconcileDescriptionRelations,
  MENTION_RELATION_NOTE,
} from "../components/prompt/prompt-description-relation-sync";
import {
  applyLocalPromptHierarchyMove,
  collectAffectedMoveSiblingIds,
  collectPromptSubtreeIds,
  hasPromptHierarchySummaryChanged,
  patchReorderedSiblingDetails,
} from "./prompt-hierarchy-move";

// Sort method
// 排序方式
export type SortBy =
  | "updatedAt"
  | "createdAt"
  | "title"
  | "usageCount"
  | "childCount";
export type SortOrder = "desc" | "asc";
// View mode
// 视图模式
export type ListViewMode = "card" | "list" | "gallery" | "kanban";
export type ViewMode = ListViewMode | "graph" | "generation" | "store";
export type GalleryImageSize = "small" | "medium" | "large";
export type KanbanColumns = 2 | 3 | 4;

function isSortBy(value: unknown): value is SortBy {
  return (
    value === "updatedAt" ||
    value === "createdAt" ||
    value === "title" ||
    value === "usageCount" ||
    value === "childCount"
  );
}

function isSortOrder(value: unknown): value is SortOrder {
  return value === "desc" || value === "asc";
}

function isViewMode(value: unknown): value is ViewMode {
  return (
    isListViewMode(value) ||
    value === "graph" ||
    value === "generation" ||
    value === "store"
  );
}

function isListViewMode(value: unknown): value is ListViewMode {
  return (
    value === "card" ||
    value === "list" ||
    value === "gallery" ||
    value === "kanban"
  );
}

const PROMPT_DETAIL_CACHE_LIMIT = 100;
const PROMPT_DETAIL_REQUEST_LIMIT = 100;
const DEFAULT_USAGE_COUNT = 0;

interface PromptDetailRequest {
  generation: number;
  promise: Promise<Prompt | null>;
}

/**
 * Read-side coordination lives outside the persisted Zustand state. These
 * values fence late responses without exposing transport details to callers.
 *
 * 读侧协调状态不进入持久化 Zustand 状态。它用来阻止迟到响应覆盖新结果，
 * 同时不把传输细节暴露给调用方。
 */
const promptReadRuntime = {
  fetchGeneration: 0,
  latestFetchGeneration: 0,
  detailGenerations: new Map<string, number>(),
  detailRequests: new Map<string, PromptDetailRequest>(),
  activeDetailRequests: 0,
  detailCacheOrder: [] as string[],
};

function nextFetchGeneration(): number {
  const generation = ++promptReadRuntime.fetchGeneration;
  promptReadRuntime.latestFetchGeneration = generation;
  return generation;
}

function currentDetailGeneration(id: string): number {
  return promptReadRuntime.detailGenerations.get(id) ?? 0;
}

function isCurrentDetailRequest(
  id: string,
  request: PromptDetailRequest,
): boolean {
  return (
    promptReadRuntime.detailRequests.get(id) === request &&
    currentDetailGeneration(id) === request.generation
  );
}

function invalidateDetailRead(id: string): void {
  const inFlight = promptReadRuntime.detailRequests.get(id);
  if (inFlight) {
    // Keep the old request registered until finally() runs. A new generation
    // may replace it, but the old response still needs this fence value.
    promptReadRuntime.detailGenerations.set(
      id,
      currentDetailGeneration(id) + 1,
    );
  } else {
    // Without a pending response, no generation tombstone is needed.
    promptReadRuntime.detailGenerations.delete(id);
  }
  promptReadRuntime.detailCacheOrder =
    promptReadRuntime.detailCacheOrder.filter((cacheId) => cacheId !== id);
}

function invalidatePromptReads(ids: readonly string[] = []): void {
  // A mutation fences every list fetch already in flight, even when it has no
  // prompt id yet (for example createPrompt).
  promptReadRuntime.fetchGeneration += 1;
  for (const id of new Set(ids)) invalidateDetailRead(id);
}

function invalidateAllDetailReads(): void {
  const ids = new Set([
    ...promptReadRuntime.detailRequests.keys(),
    ...promptReadRuntime.detailCacheOrder,
  ]);
  for (const id of ids) {
    if (promptReadRuntime.detailRequests.has(id)) {
      promptReadRuntime.detailGenerations.set(
        id,
        currentDetailGeneration(id) + 1,
      );
    } else {
      promptReadRuntime.detailGenerations.delete(id);
    }
  }
  promptReadRuntime.detailCacheOrder = [];
}

function removeCachedDetails(
  cache: Record<string, Prompt>,
  ids: readonly string[],
): Record<string, Prompt> {
  const nextCache = { ...cache };
  for (const id of ids) delete nextCache[id];
  for (const id of ids) {
    if (!promptReadRuntime.detailRequests.has(id)) {
      promptReadRuntime.detailGenerations.delete(id);
    }
  }
  promptReadRuntime.detailCacheOrder =
    promptReadRuntime.detailCacheOrder.filter((id) => !ids.includes(id));
  return nextCache;
}

function cacheDetail(
  cache: Record<string, Prompt>,
  id: string,
  detail: Prompt,
): Record<string, Prompt> {
  const presentIds = new Set(Object.keys(cache));
  const order = promptReadRuntime.detailCacheOrder.filter((cacheId) =>
    presentIds.has(cacheId),
  );
  for (const cacheId of presentIds) {
    if (!order.includes(cacheId)) order.push(cacheId);
  }

  const nextCache = { ...cache, [id]: detail };
  const nextOrder = order.filter((cacheId) => cacheId !== id);
  nextOrder.push(id);
  while (nextOrder.length > PROMPT_DETAIL_CACHE_LIMIT) {
    const evictedId = nextOrder.shift();
    if (evictedId) delete nextCache[evictedId];
  }
  promptReadRuntime.detailCacheOrder = nextOrder;
  return nextCache;
}

function touchCachedDetail(id: string, cache: Record<string, Prompt>): void {
  if (!cache[id]) return;
  const presentIds = new Set(Object.keys(cache));
  const order = promptReadRuntime.detailCacheOrder.filter((cacheId) =>
    presentIds.has(cacheId),
  );
  for (const cacheId of presentIds) {
    if (!order.includes(cacheId)) order.push(cacheId);
  }
  promptReadRuntime.detailCacheOrder = [
    ...order.filter((cacheId) => cacheId !== id),
    id,
  ];
}

interface PromptState {
  prompts: PromptSummary[];
  /**
   * On-demand cache of full Prompt objects, keyed by prompt id.
   * Populated by getPromptDetail(); invalidated on update / delete.
   *
   * 按需加载的完整 Prompt 缓存（按 id），由 getPromptDetail() 填充，
   * update / delete 时失效。
   */
  promptDetailCache: Record<string, Prompt>;
  relations: PromptRelation[];
  outputFormatItems: OutputFormatItem[];
  selectedId: string | null;
  selectedIds: string[];
  isBatchSelectionActive: boolean;
  lastSelectedId: string | null;
  /** Bumped on every explicit single-prompt selection click, including repeat clicks. */
  selectionRevision: number;
  isLoading: boolean;
  searchQuery: string;
  filterTags: string[];
  promptTypeFilter: PromptTypeFilter;
  // Sort and order
  // 排序和顺序
  sortBy: SortBy;
  sortOrder: SortOrder;
  // View mode
  // 视图模式
  viewMode: ViewMode;
  lastListViewMode: ListViewMode;
  /** Session-only fence against hydration replacing a newer navigation choice. */
  viewModeRevision: number;
  galleryImageSize: GalleryImageSize;
  kanbanColumns: KanbanColumns;

  // Actions
  // 操作
  fetchPrompts: () => Promise<void>;
  prepareWorkspaceRefresh: () => Promise<PreparedWorkspaceRefresh>;
  getPromptDetail: (id: string) => Promise<Prompt | null>;
  createPrompt: (data: CreatePromptDTO) => Promise<Prompt>;
  updatePrompt: (id: string, data: UpdatePromptDTO, expected?: PromptUpdateCondition) => Promise<void>;
  fetchRelations: () => Promise<void>;
  createRelation: (data: CreatePromptRelationDTO) => Promise<PromptRelation>;
  updateRelation: (id: string, data: UpdatePromptRelationDTO) => Promise<void>;
  deleteRelation: (id: string) => Promise<void>;
  fetchOutputFormatItems: () => Promise<void>;
  createOutputFormatItem: (
    data: CreateOutputFormatItemDTO,
  ) => Promise<OutputFormatItem>;
  deleteOutputFormatItem: (id: string) => Promise<void>;
  reorderOutputFormatItem: (
    sourcePromptId: string,
    itemId: string,
    newSortOrder: number,
  ) => Promise<void>;
  movePrompts: (ids: string[], folderId: string) => Promise<void>;
  movePrompt: (
    promptId: string,
    newParentId: string | null,
    newOrder: number,
  ) => Promise<void>;
  deletePrompt: (id: string) => Promise<void>;
  selectPrompt: (id: string | null) => void;
  setSelectedIds: (ids: string[]) => void;
  toggleBatchSelection: (id: string) => void;
  enterBatchSelection: () => void;
  exitBatchSelection: () => void;
  setSearchQuery: (query: string) => void;
  toggleFilterTag: (tag: string) => void;
  setFilterTags: (tags: string[]) => void;
  clearFilterTags: () => void;
  setPromptTypeFilter: (filter: PromptTypeFilter) => void;
  toggleFavorite: (id: string) => Promise<void>;
  togglePinned: (id: string) => Promise<void>;
  // Sort and view
  // 排序和视图
  setSort: (sortBy: SortBy, sortOrder: SortOrder) => void;
  setSortBy: (sortBy: SortBy) => void;
  setSortOrder: (sortOrder: SortOrder) => void;
  setViewMode: (viewMode: ViewMode) => void;
  returnToListView: () => void;
  setGalleryImageSize: (size: GalleryImageSize) => void;
  setKanbanColumns: (columns: KanbanColumns) => void;
  incrementUsageCount: (id: string) => Promise<void>;
}

export const usePromptStore = create<PromptState>()(
  persist(
    (set, get) => ({
      prompts: [],
      promptDetailCache: {},
      relations: [],
      outputFormatItems: [],
      selectedId: null,
      selectedIds: [],
      isBatchSelectionActive: false,
      lastSelectedId: null,
      selectionRevision: 0,
      isLoading: false,
      searchQuery: "",
      filterTags: [],
      promptTypeFilter: "all",
      sortBy: "updatedAt" as SortBy,
      sortOrder: "desc" as SortOrder,
      viewMode: "card" as ViewMode,
      lastListViewMode: "card",
      viewModeRevision: 0,
      galleryImageSize: "medium" as GalleryImageSize,
      kanbanColumns: 3 as KanbanColumns,

      prepareWorkspaceRefresh: async () => {
        const generation = promptReadRuntime.fetchGeneration;
        const previousPrompts = get().prompts;
        const selectedId = get().selectedId;
        const [prompts, relations, outputFormatItems, detail] = await Promise.all([
          db.getAllPromptSummaries(),
          db.listPromptRelations(),
          db.listOutputFormatItems(),
          selectedId ? db.getPromptById(selectedId) : Promise.resolve(null),
        ]);
        const ids = new Set(prompts.map((prompt) => prompt.id));
        return {
          isCurrent: () =>
            generation === promptReadRuntime.fetchGeneration &&
            get().prompts === previousPrompts &&
            get().selectedId === selectedId,
          commit: () => {
            invalidatePromptReads();
            invalidateAllDetailReads();
            const state = get();
            const removed = !!state.selectedId && !ids.has(state.selectedId);
            const selectedIds = state.selectedIds.filter((id) => ids.has(id));
            set({
              prompts,
              relations,
              outputFormatItems,
              isLoading: false,
              promptDetailCache:
                detail && ids.has(detail.id) ? { [detail.id]: detail } : {},
              selectedIds,
              isBatchSelectionActive:
                state.isBatchSelectionActive &&
                (selectedIds.length > 0 || state.selectedIds.length === 0),
              selectedId: removed ? null : state.selectedId,
              lastSelectedId:
                state.lastSelectedId && ids.has(state.lastSelectedId)
                  ? state.lastSelectedId
                  : null,
            });
            return removed;
          },
        };
      },

      fetchPrompts: async () => {
        const generation = nextFetchGeneration();
        set({ isLoading: true });
        try {
          const [prompts, relations, outputFormatItems] = await Promise.all([
            db.getAllPromptSummaries(),
            db.listPromptRelations(),
            db.listOutputFormatItems(),
          ]);
          // A mutation or a newer fetch may have started while this request
          // was in flight. Its result is no longer a valid list projection.
          if (generation !== promptReadRuntime.fetchGeneration) return;

          invalidateAllDetailReads();
          const promptIds = new Set(prompts.map((prompt) => prompt.id));
          set((state) => {
            const selectedIds = state.selectedIds.filter((id) =>
              promptIds.has(id),
            );
            return {
              prompts,
              relations,
              outputFormatItems,
              promptDetailCache: {},
              selectedIds,
              isBatchSelectionActive:
                state.isBatchSelectionActive &&
                (selectedIds.length > 0 || state.selectedIds.length === 0),
              selectedId:
                state.selectedId && promptIds.has(state.selectedId)
                  ? state.selectedId
                  : null,
              lastSelectedId:
                state.lastSelectedId && promptIds.has(state.lastSelectedId)
                  ? state.lastSelectedId
                  : null,
            };
          });
          refreshCommunityShareRecordsIfLoaded();
        } catch (error) {
          console.error("Failed to fetch prompts:", error);
          throw error;
        } finally {
          // isLoading represents the latest request. An older, fenced
          // request must not keep the UI loading after the latest settles.
          if (generation === promptReadRuntime.latestFetchGeneration) {
            set({ isLoading: false });
          }
        }
      },

      getPromptDetail: async (id) => {
        const cached = get().promptDetailCache[id];
        if (cached) {
          touchCachedDetail(id, get().promptDetailCache);
          return cached;
        }

        const generation = currentDetailGeneration(id);
        const inFlight = promptReadRuntime.detailRequests.get(id);
        if (inFlight?.generation === generation) return inFlight.promise;
        if (
          promptReadRuntime.activeDetailRequests >= PROMPT_DETAIL_REQUEST_LIMIT
        ) {
          throw new Error(
            `Prompt detail request limit exceeded: maximum ${PROMPT_DETAIL_REQUEST_LIMIT} requests may be in flight`,
          );
        }

        const request: PromptDetailRequest = {
          generation,
          promise: Promise.resolve(null),
        };
        promptReadRuntime.activeDetailRequests += 1;
        request.promise = db
          .getPromptById(id)
          .then((detail) => {
            if (!detail) return null;
            if (!isCurrentDetailRequest(id, request)) {
              // The caller may still be awaiting the old request. Return the
              // current cache when available, never the fenced old detail.
              return get().promptDetailCache[id] ?? null;
            }

            set((state) => {
              if (!isCurrentDetailRequest(id, request)) return state;
              return {
                promptDetailCache: cacheDetail(
                  state.promptDetailCache,
                  id,
                  detail,
                ),
              };
            });
            return detail;
          })
          .finally(() => {
            promptReadRuntime.activeDetailRequests -= 1;
            if (promptReadRuntime.detailRequests.get(id) === request) {
              promptReadRuntime.detailRequests.delete(id);
              promptReadRuntime.detailGenerations.delete(id);
            }
          });
        promptReadRuntime.detailRequests.set(id, request);
        return request.promise;
      },

      createPrompt: async (data) => {
        invalidatePromptReads();
        const prompt = await db.createPrompt({
          ...data,
          variables: data.variables || [],
          tags: data.tags || [],
          isFavorite: false,
          isPinned: false,
          usageCount: 0,
          currentVersion: 1,
        });
        invalidatePromptReads();
        set((state) => ({
          prompts: [promptToSummary(prompt), ...state.prompts],
        }));
        scheduleAllSaveSync("prompt:create");
        return prompt;
      },

      updatePrompt: async (id, data, expected) => {
        invalidatePromptReads([id]);
        set((state) => ({
          promptDetailCache: removeCachedDetails(state.promptDetailCache, [id]),
        }));
        const updated = await db.updatePrompt(id, data, expected).catch(async (error: unknown) => {
          if (isPromptUpdateConflict(error)) {
            // Refresh the open record even when the competing writer was another window.
            await get().getPromptDetail(id).catch(() => null);
          }
          throw error;
        });
        invalidatePromptReads([id]);
        set((state) => ({
          prompts: state.prompts.map((p) =>
            p.id === id ? { ...p, ...promptToSummary(updated) } : p,
          ),
          // Keep the detail cache fresh so the detail pane never shows stale
          // content after an edit (edit modal / inline editor / AI test).
          // 保持详情缓存最新，避免编辑后详情面板展示脏数据。
          promptDetailCache: {
            ...cacheDetail(state.promptDetailCache, id, updated),
          },
        }));

        // Derive related_to relations from [[id]] mentions in the description,
        // so @-mentions made anywhere (inline edit, edit modal) stay in sync.
        if (data.description !== undefined) {
          const { prompts, relations } = get();
          const { toCreate, toDelete } = reconcileDescriptionRelations(
            id,
            data.description,
            prompts,
            relations,
          );
          if (toCreate.length > 0 || toDelete.length > 0) {
            try {
              await Promise.all([
                ...toCreate.map((targetPromptId) =>
                  get().createRelation({
                    sourcePromptId: id,
                    targetPromptId,
                    kind: "related_to",
                    note: MENTION_RELATION_NOTE,
                  }),
                ),
                ...toDelete.map((relationId) =>
                  get().deleteRelation(relationId),
                ),
              ]);
            } catch (error) {
              console.error("Failed to sync description relations:", error);
            }
          }
        }

        if (
          data.usageCount === undefined &&
          data.isFavorite === undefined &&
          data.isPinned === undefined
        ) {
          scheduleAllSaveSync("prompt:update");
          refreshCommunityShareRecordIfShared("prompt", id);
        }
      },

      fetchRelations: async () => {
        const relations = await db.listPromptRelations();
        set({ relations });
      },

      createRelation: async (data) => {
        invalidatePromptReads();
        const relation = await db.createPromptRelation(data);
        invalidatePromptReads();
        set((state) => ({
          relations: [
            relation,
            ...state.relations.filter((item) => item.id !== relation.id),
          ],
        }));
        scheduleAllSaveSync("prompt:relation:create");
        return relation;
      },

      updateRelation: async (id, data) => {
        invalidatePromptReads();
        const relation = await db.updatePromptRelation(id, data);
        if (!relation) return;
        invalidatePromptReads();
        set((state) => ({
          relations: state.relations.map((item) =>
            item.id === id ? relation : item,
          ),
        }));
        scheduleAllSaveSync("prompt:relation:update");
      },

      deleteRelation: async (id) => {
        invalidatePromptReads();
        const deleted = await db.deletePromptRelation(id);
        if (!deleted) return;
        invalidatePromptReads();
        set((state) => ({
          relations: state.relations.filter((item) => item.id !== id),
        }));
        scheduleAllSaveSync("prompt:relation:delete");
      },

      fetchOutputFormatItems: async () => {
        const items = await db.listOutputFormatItems();
        set({ outputFormatItems: items });
      },

      createOutputFormatItem: async (data) => {
        invalidatePromptReads();
        const item = await db.createOutputFormatItem(data);
        invalidatePromptReads();
        set((state) => ({
          outputFormatItems: [
            item,
            ...state.outputFormatItems.filter(
              (existing) => existing.id !== item.id,
            ),
          ],
        }));
        scheduleAllSaveSync("prompt:output-format:create");
        return item;
      },

      deleteOutputFormatItem: async (id) => {
        invalidatePromptReads();
        const deleted = await db.deleteOutputFormatItem(id);
        if (!deleted) return;
        invalidatePromptReads();
        set((state) => ({
          outputFormatItems: state.outputFormatItems.filter(
            (item) => item.id !== id,
          ),
        }));
        scheduleAllSaveSync("prompt:output-format:delete");
      },

      reorderOutputFormatItem: async (sourcePromptId, itemId, newSortOrder) => {
        invalidatePromptReads();
        await db.reorderOutputFormatItem(sourcePromptId, itemId, newSortOrder);
        invalidatePromptReads();
        await get().fetchOutputFormatItems();
        scheduleAllSaveSync("prompt:output-format:reorder");
      },

      movePrompts: async (ids, folderId) => {
        invalidatePromptReads(ids);
        set((state) => ({
          promptDetailCache: removeCachedDetails(state.promptDetailCache, ids),
        }));
        await db.movePrompts(ids, folderId);
        invalidatePromptReads(ids);
        set((state) => ({
          prompts: state.prompts.map((p) =>
            ids.includes(p.id)
              ? { ...p, folderId, updatedAt: new Date().toISOString() }
              : p,
          ),
        }));
        scheduleAllSaveSync("prompt:move");
      },

      movePrompt: async (promptId, newParentId, newOrder) => {
        const initialPrompts = get().prompts;
        let affectedSubtreeIds = [promptId];
        if (newParentId !== null) {
          affectedSubtreeIds = collectPromptSubtreeIds(initialPrompts, promptId);
        }

        const preMoveProjection = applyLocalPromptHierarchyMove(
          initialPrompts,
          promptId,
          newParentId,
          newOrder,
          "",
        );
        let preMoveSiblingIds: string[];
        if (preMoveProjection.canApplyLocally) {
          preMoveSiblingIds = Array.from(
            preMoveProjection.reorderedSiblingOrders.keys(),
          );
        } else {
          preMoveSiblingIds = collectAffectedMoveSiblingIds(
            initialPrompts,
            promptId,
            newParentId,
          );
        }
        const preMoveReadIds = [...affectedSubtreeIds, ...preMoveSiblingIds];

        // 写前对移动子树及受影响兄弟节点设置详情读取代际围栏，阻止在途旧 sort_order 回填。
        invalidatePromptReads(preMoveReadIds);
        set((state) => ({
          promptDetailCache: removeCachedDetails(
            state.promptDetailCache,
            affectedSubtreeIds,
          ),
        }));

        await db.movePrompt(promptId, newParentId, newOrder);

        const postMovePrompts = get().prompts;
        const localResult = applyLocalPromptHierarchyMove(
          postMovePrompts,
          promptId,
          newParentId,
          newOrder,
          new Date().toISOString(),
        );

        let postMoveSiblingIds: string[];
        if (localResult.canApplyLocally) {
          postMoveSiblingIds = Array.from(
            localResult.reorderedSiblingOrders.keys(),
          );
        } else {
          postMoveSiblingIds = collectAffectedMoveSiblingIds(
            postMovePrompts,
            promptId,
            newParentId,
          );
        }
        const postMoveReadIds = [
          ...affectedSubtreeIds,
          ...preMoveSiblingIds,
          ...postMoveSiblingIds,
        ];

        // 写后递增列表与受影响节点详情代际，隔离写入前/中发起的迟到列表与兄弟详情响应。
        invalidatePromptReads(postMoveReadIds);

        if (localResult.canApplyLocally) {
          set((state) => {
            const prunedCache = removeCachedDetails(
              state.promptDetailCache,
              localResult.invalidatedDetailIds,
            );
            const nextCache = patchReorderedSiblingDetails(
              prunedCache,
              localResult.reorderedSiblingOrders,
            );
            return {
              prompts: localResult.prompts,
              promptDetailCache: nextCache,
            };
          });
        } else {
          // 节点尚未在本地列表加载时，仅按代际重拉摘要，接管 latestFetchGeneration 并确保最终解除 isLoading。
          const generation = nextFetchGeneration();
          try {
            const prompts = await db.getAllPromptSummaries();
            if (generation === promptReadRuntime.fetchGeneration) {
              const summaryById = new Map<string, PromptSummary>();
              for (const summary of prompts) {
                summaryById.set(summary.id, summary);
              }
              const fetchedSiblingIds = collectAffectedMoveSiblingIds(
                prompts,
                promptId,
                newParentId,
              );
              const readFenceIds = new Set<string>([
                ...postMoveReadIds,
                ...fetchedSiblingIds,
              ]);
              const evictCacheIds = new Set<string>(affectedSubtreeIds);
              const currentCache = get().promptDetailCache;
              for (const [cacheId, cachedDetail] of Object.entries(
                currentCache,
              )) {
                const freshSummary = summaryById.get(cacheId);
                if (
                  freshSummary &&
                  hasPromptHierarchySummaryChanged(cachedDetail, freshSummary)
                ) {
                  readFenceIds.add(cacheId);
                  evictCacheIds.add(cacheId);
                }
              }
              for (const id of readFenceIds) {
                invalidateDetailRead(id);
              }
              set((state) => {
                const nextCache: Record<string, Prompt> = {};
                for (const [cacheId, cachedDetail] of Object.entries(
                  state.promptDetailCache,
                )) {
                  if (
                    summaryById.has(cacheId) &&
                    !evictCacheIds.has(cacheId)
                  ) {
                    nextCache[cacheId] = cachedDetail;
                  }
                }
                return {
                  prompts,
                  promptDetailCache: nextCache,
                };
              });
            }
          } finally {
            if (generation === promptReadRuntime.latestFetchGeneration) {
              set({ isLoading: false });
            }
          }
        }

        scheduleAllSaveSync("prompt:move");
      },

      deletePrompt: async (id) => {
        invalidatePromptReads([id]);
        set((state) => ({
          promptDetailCache: removeCachedDetails(state.promptDetailCache, [id]),
        }));
        await db.deletePrompt(id);
        invalidatePromptReads([id]);
        set((state) => {
          const nextCache = { ...state.promptDetailCache };
          delete nextCache[id];
          const selectedIds = state.selectedIds.filter(
            (selectedId) => selectedId !== id,
          );
          return {
            prompts: state.prompts.filter((p) => p.id !== id),
            promptDetailCache: nextCache,
            relations: state.relations.filter(
              (relation) =>
                relation.sourcePromptId !== id &&
                relation.targetPromptId !== id,
            ),
            outputFormatItems: state.outputFormatItems.filter(
              (item) =>
                item.sourcePromptId !== id && item.targetPromptId !== id,
            ),
            selectedId: state.selectedId === id ? null : state.selectedId,
            selectedIds,
            isBatchSelectionActive:
              state.isBatchSelectionActive &&
              (selectedIds.length > 0 || state.selectedIds.length === 0),
            lastSelectedId:
              state.lastSelectedId === id ? null : state.lastSelectedId,
          };
        });
        scheduleAllSaveSync("prompt:delete");
      },

      selectPrompt: (id) =>
        set((state) => ({
          selectedId: id,
          selectedIds: id ? [id] : [],
          isBatchSelectionActive: false,
          lastSelectedId: id ?? state.lastSelectedId,
          selectionRevision: id
            ? state.selectionRevision + 1
            : state.selectionRevision,
        })),

      setSelectedIds: (ids) =>
        set((state) => {
          const nextSelectedId =
            ids.length === 1
              ? ids[0]
              : ids.includes(state.selectedId || "")
                ? state.selectedId
                : null;
          const nextLastSelectedId =
            ids.length === 1
              ? ids[0]
              : ids.includes(state.lastSelectedId || "")
                ? state.lastSelectedId
                : state.lastSelectedId;
          return {
            selectedIds: ids,
            isBatchSelectionActive:
              state.isBatchSelectionActive || ids.length > 0,
            // If only one is selected, update selectedId for compatibility
            // 如果只选中一个，更新 selectedId 以保持兼容性
            selectedId: nextSelectedId,
            lastSelectedId: nextLastSelectedId,
            selectionRevision:
              ids.length === 1
                ? state.selectionRevision + 1
                : state.selectionRevision,
          };
        }),

      enterBatchSelection: () =>
        set({ selectedIds: [], isBatchSelectionActive: true }),
      exitBatchSelection: () =>
        set({ selectedIds: [], isBatchSelectionActive: false }),

      toggleBatchSelection: (id) => {
        const state = get();
        const selectedIds = state.isBatchSelectionActive
          ? state.selectedIds
          : [];
        state.setSelectedIds(
          selectedIds.includes(id)
            ? selectedIds.filter((selectedId) => selectedId !== id)
            : [...selectedIds, id],
        );
      },

      setSearchQuery: (query) => set({ searchQuery: query }),

      toggleFilterTag: (tag) =>
        set((state) => ({
          filterTags: state.filterTags.includes(tag)
            ? state.filterTags.filter((t) => t !== tag)
            : [...state.filterTags, tag],
        })),

      // v0.6.3 tag manager "view prompts" jump: replace the filter wholesale.
      // 标签管理直达：整体替换筛选。
      setFilterTags: (tags) => set({ filterTags: tags }),

      clearFilterTags: () => set({ filterTags: [] }),

      setPromptTypeFilter: (filter) => set({ promptTypeFilter: filter }),

      toggleFavorite: async (id) => {
        const prompt = get().prompts.find((p) => p.id === id);
        if (prompt) {
          invalidatePromptReads([id]);
          set((state) => ({
            promptDetailCache: removeCachedDetails(state.promptDetailCache, [
              id,
            ]),
          }));
          const updated = await db.updatePrompt(id, {
            isFavorite: !prompt.isFavorite,
          });
          invalidatePromptReads([id]);
          set((state) => ({
            prompts: state.prompts.map((p) =>
              p.id === id ? { ...p, ...promptToSummary(updated) } : p,
            ),
            promptDetailCache: cacheDetail(
              state.promptDetailCache,
              id,
              updated,
            ),
          }));
        }
      },

      togglePinned: async (id) => {
        const prompt = get().prompts.find((p) => p.id === id);
        if (prompt) {
          invalidatePromptReads([id]);
          set((state) => ({
            promptDetailCache: removeCachedDetails(state.promptDetailCache, [
              id,
            ]),
          }));
          const updated = await db.updatePrompt(id, {
            isPinned: !prompt.isPinned,
          });
          invalidatePromptReads([id]);
          set((state) => ({
            prompts: state.prompts.map((p) =>
              p.id === id ? { ...p, ...promptToSummary(updated) } : p,
            ),
            promptDetailCache: cacheDetail(
              state.promptDetailCache,
              id,
              updated,
            ),
          }));
        }
      },

      // Sort and view
      // 排序和视图
      setSort: (sortBy, sortOrder) => set({ sortBy, sortOrder }),
      setSortBy: (sortBy) => set({ sortBy }),
      setSortOrder: (sortOrder) => set({ sortOrder }),
      setViewMode: (viewMode) =>
        set((state) => ({
          viewMode,
          ...(viewMode !== state.viewMode
            ? { selectedIds: [], isBatchSelectionActive: false }
            : {}),
          lastListViewMode: isListViewMode(viewMode)
            ? viewMode
            : state.lastListViewMode,
          viewModeRevision: state.viewModeRevision + 1,
        })),
      returnToListView: () => {
        const state = get();
        if (isListViewMode(state.viewMode)) return;
        set({
          viewMode: state.lastListViewMode,
          viewModeRevision: state.viewModeRevision + 1,
        });
      },
      setGalleryImageSize: (size) => set({ galleryImageSize: size }),
      setKanbanColumns: (columns) => set({ kanbanColumns: columns }),

      incrementUsageCount: async (id) => {
        const prompt = get().prompts.find((item) => item.id === id);
        if (!prompt) {
          return;
        }

        // 走专用 incrementUsage 通道仅递增 usage_count，绝不触碰 updated_at 导致排序乱跳；
        // 返回后仅单调合并 usageCount，避免逆序响应倒退或迟到响应覆盖并发编辑的新正文。
        const updated = await db.incrementPromptUsage(id);
        const reportedUsageCount = updated.usageCount ?? DEFAULT_USAGE_COUNT;

        set((state) => {
          const nextPrompts = state.prompts.map((item) => {
            if (item.id !== id) {
              return item;
            }

            const currentUsageCount = item.usageCount ?? DEFAULT_USAGE_COUNT;
            const mergedUsageCount = Math.max(
              currentUsageCount,
              reportedUsageCount,
            );

            return {
              ...item,
              usageCount: mergedUsageCount,
            };
          });

          const cachedDetail = state.promptDetailCache[id];
          if (!cachedDetail) {
            return {
              prompts: nextPrompts,
            };
          }

          const cachedUsageCount =
            cachedDetail.usageCount ?? DEFAULT_USAGE_COUNT;
          const mergedCachedUsageCount = Math.max(
            cachedUsageCount,
            reportedUsageCount,
          );

          return {
            prompts: nextPrompts,
            promptDetailCache: cacheDetail(state.promptDetailCache, id, {
              ...cachedDetail,
              usageCount: mergedCachedUsageCount,
            }),
          };
        });
      },
    }),
    {
      name: "prompt-store",
      storage: createJSONStorage(() => ({
        getItem: (name) => localStorage.getItem(name),
        removeItem: (name) => localStorage.removeItem(name),
        setItem: (name, value) => {
          try {
            localStorage.setItem(name, value);
          } catch (error) {
            console.error("Failed to persist Prompt view preferences:", error);
          }
        },
      })),
      onRehydrateStorage: () => (_state, error) => {
        if (error)
          console.error("Failed to restore Prompt view preferences:", error);
      },
      partialize: (state) => ({
        sortBy: state.sortBy,
        sortOrder: state.sortOrder,
        viewMode: state.viewMode,
        lastListViewMode: state.lastListViewMode,
        galleryImageSize: state.galleryImageSize,
        kanbanColumns: state.kanbanColumns,
        promptTypeFilter: state.promptTypeFilter,
        lastSelectedId: state.lastSelectedId,
      }),
      merge: (persisted, current) => {
        // Zustand supplies unknown persisted state; layout and sort fields are validated below.
        const persistedState = persisted as Partial<PromptState> | undefined;
        let nextSortBy = current.sortBy;
        if (isSortBy(persistedState?.sortBy)) {
          nextSortBy = persistedState.sortBy;
        }
        let nextSortOrder = current.sortOrder;
        if (isSortOrder(persistedState?.sortOrder)) {
          nextSortOrder = persistedState.sortOrder;
        }
        const lastListViewMode = isListViewMode(persistedState?.viewMode)
          ? persistedState.viewMode
          : isListViewMode(persistedState?.lastListViewMode)
            ? persistedState.lastListViewMode
            : "card";
        return {
          ...current,
          ...persistedState,
          sortBy: nextSortBy,
          sortOrder: nextSortOrder,
          viewMode:
            current.viewModeRevision > 0
              ? current.viewMode
              : isViewMode(persistedState?.viewMode)
                ? persistedState.viewMode
                : lastListViewMode,
          lastListViewMode:
            current.viewModeRevision > 0
              ? current.lastListViewMode
              : lastListViewMode,
          viewModeRevision: current.viewModeRevision,
        };
      },
    },
  ),
);
