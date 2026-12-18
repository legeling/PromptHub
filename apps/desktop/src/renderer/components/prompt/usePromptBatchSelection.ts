import { useCallback, useEffect, useMemo } from "react";
import { usePromptStore } from "../../stores/prompt.store";
import {
  invertPromptSelection,
  selectAllPromptIds,
} from "./prompt-batch-selection-utils";

interface UsePromptBatchSelectionParams {
  allIdSet: ReadonlySet<string>;
  pruningIdSet?: ReadonlySet<string>;
  scopeIds: readonly string[];
}

interface PromptBatchSelection {
  active: boolean;
  selectedIds: ReadonlySet<string>;
  selectedIdList: string[];
  allScopeSelected: boolean;
  toggle: (id: string) => void;
  toggleSelectAllScope: () => void;
  selectAllScope: () => void;
  invertScopeSelection: () => void;
  clear: () => void;
}

/** All Prompt layouts share transient mode and selection; scope controls only all/invert. */
export function usePromptBatchSelection({
  allIdSet,
  pruningIdSet,
  scopeIds,
}: UsePromptBatchSelectionParams): PromptBatchSelection {
  const active = usePromptStore((state) => state.isBatchSelectionActive);
  const ids = usePromptStore((state) => state.selectedIds);
  const setIds = usePromptStore((state) => state.setSelectedIds);
  const clear = usePromptStore((state) => state.exitBatchSelection);
  const toggle = usePromptStore((state) => state.toggleBatchSelection);
  const effectivePruningIdSet = pruningIdSet ?? allIdSet;
  const selectedIdList = useMemo(() => {
    if (!active) {
      return [];
    }
    return ids.filter((id) => allIdSet.has(id));
  }, [active, allIdSet, ids]);
  const selectedIds = useMemo(() => new Set(selectedIdList), [selectedIdList]);
  const retainedSelectedIdList = useMemo(() => {
    if (!active) {
      return [];
    }
    return ids.filter((id) => effectivePruningIdSet.has(id));
  }, [active, effectivePruningIdSet, ids]);
  const retainedSelectedIds = useMemo(
    () => new Set(retainedSelectedIdList),
    [retainedSelectedIdList],
  );
  useEffect(() => {
    if (!active) {
      return;
    }
    const kept = ids.filter((id) => effectivePruningIdSet.has(id));
    if (kept.length === ids.length) {
      return;
    }
    if (kept.length === 0) {
      clear();
    } else {
      setIds(kept);
    }
  }, [active, ids, effectivePruningIdSet, clear, setIds]);
  const scopeSet = useMemo(() => new Set(scopeIds), [scopeIds]);
  const allScopeSelected =
    scopeIds.length > 0 && scopeIds.every((id) => selectedIds.has(id));
  const toggleSelectAllScope = useCallback(() => {
    if (allScopeSelected) {
      setIds(retainedSelectedIdList.filter((id) => !scopeSet.has(id)));
      return;
    }

    setIds(Array.from(selectAllPromptIds(retainedSelectedIds, scopeIds)));
  }, [
    allScopeSelected,
    retainedSelectedIdList,
    retainedSelectedIds,
    scopeIds,
    scopeSet,
    setIds,
  ]);
  return {
    active,
    selectedIds,
    selectedIdList,
    allScopeSelected,
    toggle,
    clear,
    toggleSelectAllScope,
    selectAllScope: () =>
      setIds(Array.from(selectAllPromptIds(retainedSelectedIds, scopeIds))),
    invertScopeSelection: () =>
      setIds(Array.from(invertPromptSelection(retainedSelectedIds, scopeIds))),
  };
}
