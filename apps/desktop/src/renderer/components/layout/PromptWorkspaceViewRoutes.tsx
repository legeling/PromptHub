import { useCallback } from "react";
import type { PromptSummary } from "@prompthub/shared/types";
import { PromptViewContainers } from "../prompt/PromptViewContainers";
import { usePromptWorkspaceContext } from "./PromptWorkspaceContext";

function useGraphPromptSelection() {
  const { derived, state, stores } = usePromptWorkspaceContext();
  return useCallback(
    (promptId: string) => {
      stores.promptActions.selectPrompt(promptId);
      // The list projection does not carry content; fetch the full detail
      // before opening the detail modal.
      // 列表投影不含内容，打开详情弹窗前按需加载完整详情。
      void stores.promptActions
        .getPromptDetail(promptId)
        .then((prompt) => {
          if (prompt) {
            state.dialogs.setDetailPrompt(prompt);
            state.dialogs.setIsDetailModalOpen(true);
          }
        });
    },
    [state.dialogs, stores.promptActions],
  );
}

export function PromptWorkspaceViewRoutes() {
  const { actions, derived, state, stores } = usePromptWorkspaceContext();
  const onGraphSelectPrompt = useGraphPromptSelection();
  return (
    <PromptViewContainers
      viewMode={stores.promptData.viewMode}
      prompts={stores.promptData.prompts}
      relations={stores.promptData.relations}
      selectedId={stores.promptData.selectedId}
      onGraphSelectPrompt={onGraphSelectPrompt}
      sortedPrompts={derived.sortedPrompts}
      visiblePrompts={derived.visiblePrompts}
      highlightTerms={derived.highlightTerms}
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
