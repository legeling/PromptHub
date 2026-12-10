import { lazy, Suspense, useEffect, useState } from "react";
import { ColumnResizer } from "../ui/ColumnResizer";
import { PrivateFolderUnlockModal } from "../folder";
import {
  SIDEBAR_PANEL_WIDTH_DEFAULT,
  SIDEBAR_PANEL_WIDTH_MAX,
  SIDEBAR_PANEL_WIDTH_MIN,
} from "../../stores/ui.store";
import type { SidebarController } from "./sidebar-view-types";

// 仅在用户主动打开侧边栏管理弹窗时按需加载，避免首屏 AppWorkspaceShell 打包大容量图标与表单逻辑。
const FolderModal = lazy(() =>
  import("../folder/FolderModal").then((module) => ({
    default: module.FolderModal,
  })),
);

const TagManagerModal = lazy(() =>
  import("../prompt/TagManagerModal").then((module) => ({
    default: module.TagManagerModal,
  })),
);

/**
 * 渲染侧边栏按需弹出的标签管理、文件夹编辑、私密目录解锁弹窗及面板拖拽缩放条。
 *
 * @param props - 包含侧边栏控制器实例的属性对象
 * @returns 侧边栏浮层与缩放句柄节点
 * @throws {never} 本组件不主动抛出异常
 */
export function SidebarOverlays({
  controller,
}: {
  controller: SidebarController;
}) {
  return (
    <>
      <SidebarTagManagerDialog controller={controller} />
      <SidebarFolderDialog controller={controller} />
      <SidebarUnlockDialog controller={controller} />
      <SidebarPanelResizer controller={controller} />
    </>
  );
}

/**
 * 按需渲染标签管理弹窗：首次打开前不触发懒加载块下载；挂载后保留 `isOpen` 透传，
 * 确保关闭时完整播放 `Modal` 的 200ms 退场动画，同时保持首屏 `AppWorkspaceShell` 零回涨。
 *
 * @param props - 侧边栏控制器
 * @returns 首次打开后的标签管理弹窗或 null
 * @throws {never} 本组件不主动抛出异常
 */
function SidebarTagManagerDialog({
  controller,
}: {
  controller: SidebarController;
}) {
  const isOpen = controller.tagManagerScope !== null;
  const [hasOpened, setHasOpened] = useState(isOpen);
  const [lastScope, setLastScope] = useState<"prompt" | "skill">(
    controller.tagManagerScope ?? "prompt",
  );

  useEffect(() => {
    if (controller.tagManagerScope !== null) {
      setHasOpened(true);
      setLastScope(controller.tagManagerScope);
    }
  }, [controller.tagManagerScope]);

  if (!isOpen && !hasOpened) {
    return null;
  }

  const resourceType = controller.tagManagerScope ?? lastScope;

  return (
    <Suspense fallback={null}>
      <TagManagerModal
        isOpen={isOpen}
        onClose={() => {
          controller.setTagManagerScope(null);
        }}
        resourceType={resourceType}
      />
    </Suspense>
  );
}

/**
 * 按需渲染文件夹新建/编辑弹窗：首次打开前避免首屏加载全量图标面板，
 * 挂载后保持 `isOpen` 透传以保留干净的关闭切换生命周期。
 *
 * @param props - 侧边栏控制器
 * @returns 首次打开后的文件夹弹窗或 null
 * @throws {never} 本组件不主动抛出异常
 */
function SidebarFolderDialog({
  controller,
}: {
  controller: SidebarController;
}) {
  const isOpen = controller.isFolderModalOpen;
  const [hasOpened, setHasOpened] = useState(isOpen);

  useEffect(() => {
    if (isOpen) {
      setHasOpened(true);
    }
  }, [isOpen]);

  if (!isOpen && !hasOpened) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <FolderModal
        isOpen={isOpen}
        onClose={() => {
          controller.setIsFolderModalOpen(false);
          controller.setEditingFolder(null);
        }}
        folder={controller.editingFolder}
      />
    </Suspense>
  );
}

/**
 * 按需渲染私密文件夹密码解锁弹窗。
 *
 * @param props - 侧边栏控制器
 * @returns 打开状态下的解锁弹窗或 null
 * @throws {never} 本组件不主动抛出异常
 */
function SidebarUnlockDialog({
  controller,
}: {
  controller: SidebarController;
}) {
  if (!controller.isPasswordModalOpen || !controller.passwordFolder) {
    return null;
  }
  const passwordFolder = controller.passwordFolder;
  const close = () => {
    controller.setIsPasswordModalOpen(false);
    controller.setPasswordFolder(null);
  };
  const unlock = () => {
    controller.unlockFolder(passwordFolder.id);
    controller.openPromptFolder(passwordFolder.id);
    close();
  };
  return (
    <PrivateFolderUnlockModal
      isOpen
      folderName={passwordFolder.name}
      onClose={close}
      onSuccess={unlock}
    />
  );
}

function SidebarPanelResizer({
  controller,
}: {
  controller: SidebarController;
}) {
  if (controller.layout !== "panel" || controller.isCollapsed) {
    return null;
  }
  return (
    <div className="absolute inset-y-0 right-0 z-10 flex">
      <ColumnResizer
        currentWidth={controller.sidebarPanelWidth}
        min={SIDEBAR_PANEL_WIDTH_MIN}
        max={SIDEBAR_PANEL_WIDTH_MAX}
        defaultWidth={SIDEBAR_PANEL_WIDTH_DEFAULT}
        onResize={controller.setSidebarPanelWidth}
        ariaLabel={controller.t("sidebar.resizeAria", "Resize folder sidebar")}
      />
    </div>
  );
}
