import { SettingsIcon } from "lucide-react";
import { SidebarFeedbackButton } from "./SidebarFeedbackButton";
import type { SidebarController } from "./sidebar-view-types";

interface SidebarRailProps {
  controller: Pick<
    SidebarController,
    | "railNavItems"
    | "confirmLeaveDirtySkillEditor"
    | "onNavigate"
    | "t"
    | "currentPage"
    | "railWidthClass"
    | "layout"
    | "isCollapsed"
    | "webRuntime"
    | "isMac"
    | "isFullscreen"
  >;
}

function SidebarRailItems({ controller }: SidebarRailProps) {
  return (
    <div
      data-testid="sidebar-rail-nav"
      className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overflow-x-hidden scrollbar-hide"
    >
      {controller.railNavItems.map((item) => {
        let buttonToneClass =
          "text-sidebar-foreground/60 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground";
        let iconToneClass = "bg-transparent";
        let ariaCurrent: "page" | undefined;
        if (item.active) {
          buttonToneClass = "bg-primary text-white shadow-sm";
          iconToneClass = "bg-white/10";
          ariaCurrent = "page";
        }
        return (
          <button
            type="button"
            key={item.key}
            onClick={item.onClick}
            aria-label={item.label}
            aria-current={ariaCurrent}
            title={item.label}
            className={`flex shrink-0 flex-col items-center justify-center gap-1 rounded-2xl px-2 py-2 text-[11px] font-medium transition-colors titlebar-no-drag ${buttonToneClass}`}
          >
            <span
              aria-hidden="true"
              className={`flex h-9 w-9 items-center justify-center rounded-2xl ${iconToneClass}`}
            >
              {item.icon}
            </span>
            <span className="leading-none text-center text-[10px]">
              {item.label}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function SidebarRailSettings({ controller }: SidebarRailProps) {
  const openSettings = async () => {
    if (await controller.confirmLeaveDirtySkillEditor()) {
      controller.onNavigate("settings");
    }
  };
  let settingsToneClass =
    "text-sidebar-foreground/60 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground";
  let settingsCurrent: "page" | undefined;
  if (controller.currentPage === "settings") {
    settingsToneClass = "bg-sidebar-accent text-sidebar-foreground";
    settingsCurrent = "page";
  }
  return (
    <div data-testid="sidebar-rail-footer" className="mt-auto shrink-0 pt-2">
      <div className="flex flex-col items-center justify-center gap-1.5 titlebar-no-drag">
        <SidebarFeedbackButton
          t={controller.t}
          webRuntime={controller.webRuntime}
        />
        <button
          type="button"
          aria-label={controller.t("header.settings")}
          aria-current={settingsCurrent}
          title={controller.t("header.settings")}
          onClick={openSettings}
          className={`flex h-11 w-11 items-center justify-center rounded-2xl transition-colors ${settingsToneClass}`}
        >
          <SettingsIcon className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/**
 * 桌面端左侧一级导航窄栏：中间模块列表支持独立纵向滚动，
 * 底部反馈与设置入口保持固定空间，确保矮视口与大字号下不被裁切。
 */
export function SidebarRail({ controller }: SidebarRailProps) {
  const showMacTitlebarSpacer =
    !controller.webRuntime && controller.isMac && !controller.isFullscreen;
  let borderClass = "";
  if (controller.layout === "combined" && !controller.isCollapsed) {
    borderClass = "border-r border-sidebar-border/60";
  }
  return (
    <div
      className={`flex h-full min-h-0 ${controller.railWidthClass} shrink-0 flex-col overflow-hidden bg-sidebar-accent/25 ${borderClass}`}
    >
      {showMacTitlebarSpacer && (
        <div className="h-14 titlebar-drag shrink-0" />
      )}
      <div className="flex min-h-0 flex-1 flex-col px-2 py-2">
        <SidebarRailItems controller={controller} />
        <SidebarRailSettings controller={controller} />
      </div>
    </div>
  );
}
