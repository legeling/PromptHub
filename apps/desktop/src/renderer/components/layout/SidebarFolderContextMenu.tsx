import { useCallback, useEffect, useRef } from "react";
import { EyeIcon, EyeOffIcon, PencilIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Folder } from "@prompthub/shared/types";
import { collectPrivateFolderIds } from "@prompthub/shared/utils/folder-visibility";
import { useFolderStore } from "../../stores/folder.store";
import { ContextMenu, type ContextMenuItem } from "../ui/ContextMenu";
import { useToast } from "../ui/Toast";

export interface FolderContextMenuState {
  x: number;
  y: number;
  folder: Folder;
}

function useSafeToast() {
  try {
    return useToast();
  } catch {
    return null;
  }
}

/**
 * 封装文件夹「在全部提示词中隐藏」开关的异步切换逻辑：
 * - 按文件夹 ID 防止双击/连点重入；
 * - 持久化成功后再弹出对应状态 Toast，失败时提示本地化错误且不假成功；
 * - 卸载后静默结束，避免游离 Toast。
 *
 * @returns 切换指定文件夹 `hideInAll` 状态的异步函数
 * @throws {never} 错误在内部捕获并转为 Toast 提示
 */
export function useFolderHideInAllToggle(): (folder: Folder) => Promise<void> {
  const { t } = useTranslation();
  const toast = useSafeToast();
  const isMountedRef = useRef(true);
  const pendingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  return useCallback(
    async (folder: Folder) => {
      if (pendingIdsRef.current.has(folder.id)) {
        return;
      }

      const nextHideInAll = !Boolean(folder.hideInAll);
      pendingIdsRef.current.add(folder.id);
      try {
        await useFolderStore
          .getState()
          .updateFolder(folder.id, { hideInAll: nextHideInAll });
        if (!isMountedRef.current || !toast) {
          return;
        }
        if (nextHideInAll) {
          toast.showToast(
            t("folder.hiddenInAllToast", {
              name: folder.name,
              defaultValue: "Hidden \"{{name}}\" from All Prompts",
            }),
            "success",
          );
          return;
        }
        toast.showToast(
          t("folder.shownInAllToast", {
            name: folder.name,
            defaultValue: "Showing \"{{name}}\" in All Prompts",
          }),
          "success",
        );
      } catch {
        if (!isMountedRef.current || !toast) {
          return;
        }
        toast.showToast(
          t(
            "folder.updateHideInAllFailed",
            "Failed to update folder visibility. Please try again.",
          ),
          "error",
        );
      } finally {
        pendingIdsRef.current.delete(folder.id);
      }
    },
    [t, toast],
  );
}

interface SidebarFolderContextMenuProps {
  menu: FolderContextMenuState | null;
  folders: Folder[];
  onClose: () => void;
  onEditFolder: (folder: Folder) => void;
  onToggleHideInAll: (folder: Folder) => Promise<void>;
}

/**
 * 侧边栏文件夹节点右键菜单：支持切换「在全部中隐藏/显示」与编辑文件夹。
 * 私密文件夹及其后代因已独立隐藏，菜单项展示明确禁用说明以避免概念混淆。
 *
 * @param props - 菜单坐标、目标文件夹、文件夹列表与操作回调
 * @returns 右键菜单浮层或 null
 * @throws {never} 本组件不主动抛出异常
 */
export function SidebarFolderContextMenu({
  menu,
  folders,
  onClose,
  onEditFolder,
  onToggleHideInAll,
}: SidebarFolderContextMenuProps) {
  const { t } = useTranslation();

  if (!menu) {
    return null;
  }

  const latestFolder =
    folders.find((item) => item.id === menu.folder.id) ?? menu.folder;
  const privateFolderIds = collectPrivateFolderIds(folders);
  const isInPrivateScope = privateFolderIds.has(latestFolder.id);

  let visibilityItem: ContextMenuItem;
  if (isInPrivateScope) {
    visibilityItem = {
      label: t(
        "folder.hideInAllPrivateDisabled",
        "Private folders are already hidden in All Prompts",
      ),
      icon: <EyeOffIcon className="w-4 h-4" />,
      disabled: true,
    };
  } else if (latestFolder.hideInAll === true) {
    visibilityItem = {
      label: t("folder.showInAllAction", "Show in All Prompts"),
      icon: <EyeIcon className="w-4 h-4" />,
      onClick: () => {
        void onToggleHideInAll(latestFolder);
      },
    };
  } else {
    visibilityItem = {
      label: t("folder.hideInAllAction", "Hide in All Prompts"),
      icon: <EyeOffIcon className="w-4 h-4" />,
      onClick: () => {
        void onToggleHideInAll(latestFolder);
      },
    };
  }

  const items: ContextMenuItem[] = [
    visibilityItem,
    {
      label: t("folder.edit", "Edit Folder"),
      icon: <PencilIcon className="w-4 h-4" />,
      onClick: () => {
        onEditFolder(latestFolder);
      },
    },
  ];

  return <ContextMenu x={menu.x} y={menu.y} items={items} onClose={onClose} />;
}
