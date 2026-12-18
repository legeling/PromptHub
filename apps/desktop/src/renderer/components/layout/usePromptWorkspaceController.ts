import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { usePromptStore } from "../../stores/prompt.store";
import { useToast } from "../ui/Toast";
import { usePromptAiWorkbench } from "./usePromptAiWorkbench";
import { usePromptDetailInlineEditor } from "./usePromptDetailInlineEditor";
import { usePromptWorkspaceDerived } from "./usePromptWorkspaceDerived";
import { usePromptWorkspaceInteractionBindings } from "./usePromptWorkspaceInteractionBindings";
import { usePromptWorkspaceState } from "./usePromptWorkspaceState";
import { usePromptWorkspaceStoreBindings } from "./usePromptWorkspaceStoreBindings";

function usePromptWorkspaceBase() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const stores = usePromptWorkspaceStoreBindings();
  const state = usePromptWorkspaceState(stores.preferences.renderMarkdown);
  const ai = usePromptAiWorkbench(state.ai.inlineAiTestImages);
  return { ai, i18n, showToast, state, stores, t };
}

function usePromptWorkspacePresentation(
  base: ReturnType<typeof usePromptWorkspaceBase>,
) {
  const { promptData } = base.stores;
  const derived = usePromptWorkspaceDerived({
    ...promptData,
    ...base.stores.folderData,
    includeHiddenFolders: base.stores.preferences.showHiddenFoldersInAll,
    language: base.i18n.language,
    setCollapsedPromptIds: base.state.detail.setCollapsedPromptIds,
    setShowEnglish: base.state.detail.setShowEnglish,
    selectPrompt: base.stores.promptActions.selectPrompt,
    setSelectedIds: base.stores.promptActions.setSelectedIds,
    exitBatchSelection: base.stores.promptActions.exitBatchSelection,
    t: base.t,
  });
  useFolderSelectionReset(
    base.stores.folderData.selectedFolderId,
    promptData.searchQuery.trim().length > 0,
    derived.visiblePromptIdSet,
    base.stores.promptActions.selectPrompt,
  );
  const inlineEditor = usePromptDetailInlineEditor(
    derived.selectedPrompt,
    base.state.detail.showEnglish,
  );
  useTagDropReset(promptData.selectedId, base.state.detail.setIsTagDropActive);
  return { derived, inlineEditor };
}

/**
 * 安全读取 store 中最新同步更新的 `selectedId`。
 *
 * 兼容部分单测仅 mock `usePromptStore(selector)` 而未挂载 `getState` 的场景。
 *
 * @returns 当前最新单选 Prompt ID；若 `getState` 不可用则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function readLatestSelectedPromptId(): string | null {
  if (typeof usePromptStore.getState !== "function") {
    return null;
  }

  return usePromptStore.getState().selectedId;
}

/**
 * 切换文件夹时清空旧选中项；首次挂载不清空，避免覆盖 `usePromptSelectionRestore` 刚恢复的 `lastSelectedId`；
 * 若当前处于搜索态且同轮顶栏已定位到目标目录内的有效结果，则保留该新选中项，避免解锁私密目录或切换目录搜索时被反手清空详情区。
 *
 * @param folderId - 当前选中的目录 ID
 * @param hasSearchQuery - 当前是否处于非空搜索态
 * @param visiblePromptIdSet - 当前目录与搜索条件下可见的 Prompt ID 集合
 * @param selectPrompt - 单选切换回调
 * @throws {never} 本 Hook 不主动抛出异常
 */
function useFolderSelectionReset(
  folderId: string | null,
  hasSearchQuery: boolean,
  visiblePromptIdSet: ReadonlySet<string>,
  selectPrompt: (id: string | null) => void,
) {
  const previousFolderIdRef = useRef<string | null>(folderId);
  const latestSearchVisibilityRef = useRef({
    hasSearchQuery,
    visiblePromptIdSet,
  });
  latestSearchVisibilityRef.current = {
    hasSearchQuery,
    visiblePromptIdSet,
  };

  useEffect(() => {
    if (previousFolderIdRef.current === folderId) {
      return;
    }

    previousFolderIdRef.current = folderId;

    const latest = latestSearchVisibilityRef.current;
    if (latest.hasSearchQuery) {
      const latestSelectedId = readLatestSelectedPromptId();
      if (latestSelectedId && latest.visiblePromptIdSet.has(latestSelectedId)) {
        return;
      }
    }

    selectPrompt(null);
  }, [folderId, selectPrompt]);
}

function useTagDropReset(
  selectedId: string | null,
  setIsTagDropActive: (active: boolean) => void,
) {
  useEffect(() => setIsTagDropActive(false), [selectedId, setIsTagDropActive]);
}

function usePromptWorkspaceActions(
  base: ReturnType<typeof usePromptWorkspaceBase>,
  presentation: ReturnType<typeof usePromptWorkspacePresentation>,
) {
  return usePromptWorkspaceInteractionBindings({
    ai: base.ai,
    derived: presentation.derived,
    showToast: base.showToast,
    state: base.state,
    stores: base.stores,
    t: base.t,
  });
}

export function usePromptWorkspaceController() {
  const base = usePromptWorkspaceBase();
  const presentation = usePromptWorkspacePresentation(base);
  const actions = usePromptWorkspaceActions(base, presentation);
  return { ...base, ...presentation, actions };
}
