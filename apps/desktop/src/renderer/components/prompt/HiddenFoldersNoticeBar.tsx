import { useMemo } from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  collectPrivateFolderIds,
  countHiddenPromptsInAllView,
} from "@prompthub/shared/utils/folder-visibility";
import { useFolderStore } from "../../stores/folder.store";
import { usePromptStore } from "../../stores/prompt.store";
import { useUIStore } from "../../stores/ui.store";

/**
 * 「全部提示词」默认视图中的轻量隐藏文件夹计数提示条。
 *
 * 仅当处于默认「全部提示词」视图（`selectedFolderId === null`）且存在受 `hideInAll` 规则影响的非私密提示词时展示，
 * 统计时强制排除私密文件夹作用域，避免泄露私密目录内条目数量。
 *
 * @returns 紧凑单行提示与切换按钮，或无需提示时返回 `null`
 * @throws {never} 本组件不主动抛出异常
 */
export function HiddenFoldersNoticeBar() {
  const { t } = useTranslation();
  const prompts = usePromptStore((state) => state.prompts);
  const folders = useFolderStore((state) => state.folders);
  const selectedFolderId = useFolderStore((state) => state.selectedFolderId);
  const showHiddenFoldersInAll = useUIStore(
    (state) => state.showHiddenFoldersInAll,
  );
  const toggleShowHiddenFoldersInAll = useUIStore(
    (state) => state.toggleShowHiddenFoldersInAll,
  );

  const hiddenCount = useMemo(() => {
    if (selectedFolderId !== null) {
      return 0;
    }
    const privateFolderIds = collectPrivateFolderIds(folders);
    return countHiddenPromptsInAllView(prompts, folders, privateFolderIds);
  }, [folders, prompts, selectedFolderId]);

  if (selectedFolderId !== null || hiddenCount <= 0) {
    return null;
  }

  let message = t("prompt.hiddenFoldersNotice", {
    count: hiddenCount,
    defaultValue: "{{count}} hidden (hidden folders)",
  });
  let actionLabel = t("prompt.showHiddenFoldersAction", "Show temporarily");
  let iconElement = (
    <EyeOffIcon
      aria-hidden="true"
      className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
    />
  );

  if (showHiddenFoldersInAll) {
    message = t("prompt.showingHiddenFoldersNotice", {
      count: hiddenCount,
      defaultValue: "Showing {{count}} from hidden folders",
    });
    actionLabel = t("prompt.restoreHiddenFoldersAction", "Hide again");
    iconElement = (
      <EyeIcon
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-primary"
      />
    );
  }

  return (
    <div
      data-testid="hidden-folders-notice-bar"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {iconElement}
        <span className="truncate">{message}</span>
      </div>
      <button
        type="button"
        aria-pressed={showHiddenFoldersInAll}
        onClick={toggleShowHiddenFoldersInAll}
        className="shrink-0 rounded-md px-2 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        {actionLabel}
      </button>
    </div>
  );
}
