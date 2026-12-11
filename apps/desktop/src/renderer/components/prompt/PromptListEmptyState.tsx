import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { EyeOffIcon, InboxIcon, SearchXIcon } from "lucide-react";
import {
  collectPrivateFolderIds,
  countHiddenPromptsInAllView,
} from "@prompthub/shared/utils/folder-visibility";
import { usePromptStore } from "../../stores/prompt.store";
import { useFolderStore } from "../../stores/folder.store";
import { useUIStore } from "../../stores/ui.store";
import { Button } from "../ui";

/**
 * Shared empty state for the prompt list views (card / table / gallery / kanban).
 * 提示词列表（卡片 / 表格 / 画廊 / 看板）共享空态。
 *
 * v0.6.3 #74-style guidance: when the list is empty because of active
 * filters (search keyword, tag filters, folder selection) the state explains
 * the cause and offers a one-click "clear all filters"; when all prompts are
 * hidden by `hideInAll` folders, it offers a one-click temporary reveal action
 * (strictly excluding private folder counts); when the library is genuinely
 * empty it offers the create action through the existing `shortcut:newPrompt`
 * event path (same as the toolbar button).
 * 有筛选时给出归因与一键清除；全部被隐藏文件夹收起时给出临时显示入口；空库时给出新建引导。
 */
export function PromptListEmptyState() {
  const { t } = useTranslation();
  const prompts = usePromptStore((state) => state.prompts);
  const searchQuery = usePromptStore((state) => state.searchQuery);
  const filterTags = usePromptStore((state) => state.filterTags);
  const promptTypeFilter = usePromptStore((state) => state.promptTypeFilter);
  const setPromptTypeFilter = usePromptStore((state) => state.setPromptTypeFilter);
  const setSearchQuery = usePromptStore((state) => state.setSearchQuery);
  const clearFilterTags = usePromptStore((state) => state.clearFilterTags);
  const folders = useFolderStore((state) => state.folders);
  const selectedFolderId = useFolderStore((state) => state.selectedFolderId);
  const selectFolder = useFolderStore((state) => state.selectFolder);
  const showHiddenFoldersInAll = useUIStore(
    (state) => state.showHiddenFoldersInAll,
  );
  const setShowHiddenFoldersInAll = useUIStore(
    (state) => state.setShowHiddenFoldersInAll,
  );

  const hasActiveFilters =
    Boolean(searchQuery) ||
    filterTags.length > 0 ||
    promptTypeFilter !== "all" ||
    selectedFolderId !== null;

  const hiddenCount = useMemo(() => {
    if (hasActiveFilters || showHiddenFoldersInAll) {
      return 0;
    }
    const privateFolderIds = collectPrivateFolderIds(folders);
    return countHiddenPromptsInAllView(prompts, folders, privateFolderIds);
  }, [folders, hasActiveFilters, prompts, showHiddenFoldersInAll]);

  const clearAllFilters = () => {
    setSearchQuery("");
    clearFilterTags();
    setPromptTypeFilter("all");
    selectFolder(null);
  };

  const openCreateModal = () => {
    window.dispatchEvent(new CustomEvent("shortcut:newPrompt"));
  };

  if (hasActiveFilters) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
        <SearchXIcon aria-hidden="true" className="w-10 h-10 text-muted-foreground/40" />
        <p className="text-sm text-muted-foreground">
          {t("prompt.emptyFilteredTitle")}
        </p>
        <Button variant="primary" size="sm" onClick={clearAllFilters}>
          {t("prompt.emptyFilteredClear")}
        </Button>
      </div>
    );
  }

  if (hiddenCount > 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
        <EyeOffIcon aria-hidden="true" className="w-10 h-10 text-muted-foreground/40" />
        <p className="text-sm text-muted-foreground">
          {t("prompt.emptyHiddenOnlyTitle", {
            count: hiddenCount,
            defaultValue:
              "No visible prompts here. {{count}} prompt(s) are in hidden folders.",
          })}
        </p>
        <Button
          variant="primary"
          size="sm"
          onClick={() => setShowHiddenFoldersInAll(true)}
        >
          {t("prompt.emptyHiddenOnlyShowAction", "Temporarily show hidden folders")}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
      <InboxIcon aria-hidden="true" className="w-10 h-10 text-muted-foreground/40" />
      <p className="text-sm text-muted-foreground">
        {t("prompt.emptyLibraryTitle")}
      </p>
      <Button variant="primary" size="sm" onClick={openCreateModal}>
        {t("prompt.emptyLibraryCreate")}
      </Button>
    </div>
  );
}
