import { useCallback, useMemo } from "react";
import type { PromptSummary } from "@prompthub/shared/types";
import { isPromptLockedByPrivatePolicy } from "@prompthub/shared/utils/folder-visibility";
import {
  filterGraphVisiblePrompts,
  filterRelationsForVisiblePrompts,
} from "../../services/prompt-filter";
import { useFolderStore } from "../../stores/folder.store";
import { PromptViewContainers } from "../prompt/PromptViewContainers";
import { usePromptWorkspaceContext } from "./PromptWorkspaceContext";

function useGraphPromptSelection(graphVisiblePromptIds: ReadonlySet<string>) {
  const { state, stores } = usePromptWorkspaceContext();
  return useCallback(
    (promptId: string) => {
      if (!graphVisiblePromptIds.has(promptId)) {
        return;
      }

      const targetPrompt = stores.promptData.prompts.find(
        (item) => item.id === promptId,
      );
      if (
        !targetPrompt ||
        isPromptLockedByPrivatePolicy(
          targetPrompt,
          stores.folderData.folders,
          stores.folderData.unlockedFolderIds,
        )
      ) {
        return;
      }

      stores.promptActions.selectPrompt(promptId);
      // 列表投影不含内容，打开详情弹窗前按需加载完整详情；返回前复核最新锁状态，避免异步期间切离重锁后误弹私密正文。
      void stores.promptActions
        .getPromptDetail(promptId)
        .then((prompt) => {
          if (!prompt) {
            return;
          }
          const latestFolderState = useFolderStore.getState();
          if (
            isPromptLockedByPrivatePolicy(
              prompt,
              latestFolderState.folders,
              latestFolderState.unlockedFolderIds,
            )
          ) {
            return;
          }
          state.dialogs.setDetailPrompt(prompt);
          state.dialogs.setIsDetailModalOpen(true);
        })
        .catch((loadError: unknown) => {
          console.error("Failed to load prompt detail from graph:", loadError);
        });
    },
    [
      graphVisiblePromptIds,
      state.dialogs,
      stores.folderData.folders,
      stores.folderData.unlockedFolderIds,
      stores.promptActions,
      stores.promptData.prompts,
    ],
  );
}

export function PromptWorkspaceViewRoutes() {
  const { actions, derived, state, stores } = usePromptWorkspaceContext();
  const graphVisiblePrompts = useMemo(
    () =>
      filterGraphVisiblePrompts({
        prompts: stores.promptData.prompts,
        folders: stores.folderData.folders,
        unlockedFolderIds: stores.folderData.unlockedFolderIds,
        includeHiddenFolders: stores.preferences.showHiddenFoldersInAll,
      }),
    [
      stores.folderData.folders,
      stores.folderData.unlockedFolderIds,
      stores.preferences.showHiddenFoldersInAll,
      stores.promptData.prompts,
    ],
  );
  const graphVisiblePromptIds = useMemo(
    () => new Set(graphVisiblePrompts.map((prompt) => prompt.id)),
    [graphVisiblePrompts],
  );
  const graphVisibleRelations = useMemo(
    () =>
      filterRelationsForVisiblePrompts(
        stores.promptData.relations,
        graphVisiblePromptIds,
      ),
    [graphVisiblePromptIds, stores.promptData.relations],
  );
  const onGraphSelectPrompt = useGraphPromptSelection(graphVisiblePromptIds);
  const graphSelectedId =
    derived.effectiveSelectedId &&
    graphVisiblePromptIds.has(derived.effectiveSelectedId)
      ? derived.effectiveSelectedId
      : null;

  return (
    <PromptViewContainers
      viewMode={stores.promptData.viewMode}
      prompts={graphVisiblePrompts}
      relations={graphVisibleRelations}
      selectedId={graphSelectedId}
      onGraphSelectPrompt={onGraphSelectPrompt}
      sortedPrompts={derived.sortedPrompts}
      visiblePrompts={derived.visiblePrompts}
      batchPruningAllowedIdSet={derived.batchPruningAllowedIdSet}
      highlightTerms={derived.highlightTerms}
      searchQuery={stores.promptData.searchQuery}
      fullTextMatchedIds={derived.fullTextMatchedIds}
      cardActions={getPromptCardActions(actions, stores, state)}
      tableActions={getPromptTableActions(actions, state)}
    />
  );
}

/**
 * 组装列表/画廊/看板视图卡片动作回调。
 *
 * 列表视图仅持有轻量 `PromptSummary`，打开编辑弹窗前必须通过 `getPromptDetail`
 * 按需加载完整记录，避免把缺少正文的投影直接传入 `EditPromptModal` 引发空正文回归。
 *
 * @param actions - 工作区业务动作集合
 * @param stores - 工作区 store 绑定
 * @param state - 工作区本地状态与弹窗控制
 * @returns 视图容器所需的卡片动作集合
 * @throws {never} 异步加载失败由内部错误日志兜底，不中断渲染
 */
function getPromptCardActions(
  actions: ReturnType<typeof usePromptWorkspaceContext>["actions"],
  stores: ReturnType<typeof usePromptWorkspaceContext>["stores"],
  state: ReturnType<typeof usePromptWorkspaceContext>["state"],
) {
  const handleEditPrompt = (prompt: PromptSummary): void => {
    void stores.promptActions
      .getPromptDetail(prompt.id)
      .then((detail) => {
        if (detail) {
          state.dialogs.setEditingPrompt(detail);
        }
      })
      .catch((loadError: unknown) => {
        console.error("Failed to load prompt detail for edit:", loadError);
      });
  };

  return {
    onSelect: stores.promptActions.selectPrompt,
    onToggleFavorite: stores.promptActions.toggleFavorite,
    onCopy: actions.handleCopyPrompt,
    onEdit: handleEditPrompt,
    onDelete: actions.handleDeletePrompt,
    onAiTest: actions.handleAiTestFromTable,
    onVersionHistory: actions.handleVersionHistory,
    onViewDetail: actions.handleViewDetail,
    onContextMenu: actions.handleContextMenu,
  };
}

function getPromptTableActions(
  actions: ReturnType<typeof usePromptWorkspaceContext>["actions"],
  state: ReturnType<typeof usePromptWorkspaceContext>["state"],
) {
  return {
    aiResults: state.ai.aiResponseCache,
    collapsedPromptIds: state.detail.collapsedPromptIds,
    onCollapsedPromptIdsChange: state.detail.setCollapsedPromptIds,
    onBatchFavorite: actions.handleBatchFavorite,
    onBatchMove: actions.handleBatchMove,
    onBatchDelete: actions.handleBatchDelete,
    onBatchTags: actions.openQuickTagForIds,
    onMovePrompt: actions.handleMovePromptInTree,
  };
}
