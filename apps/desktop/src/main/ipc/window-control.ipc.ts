import { ipcMain, type BrowserWindow } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import { toggleWindowForShowApp } from "../shortcuts";
import type {
  AutoLaunchCallOptions,
  AutoLaunchSyncResult,
} from "../startup-launch";

type CloseAction = "ask" | "minimize" | "exit";

export interface WindowControlIpcOptions {
  emitVisibility: (isVisible: boolean) => void;
  getWindow: () => BrowserWindow | null;
  onAutoLaunch: (
    enabled: boolean,
    minimizeOnLaunch: boolean,
    preserveDisabled: boolean,
  ) => AutoLaunchSyncResult;
  onCloseAction: (action: CloseAction) => void;
  onCloseDialogCancel: () => void;
  onCloseDialogResult: (data: {
    action: "minimize" | "exit";
    remember: boolean;
  }) => void;
  onDebugMode: (enabled: boolean) => void;
  onMinimizeToTray: (enabled: boolean) => void;
  scheduleRelaunch: () => void;
}

export function registerWindowControlIPC(
  options: WindowControlIpcOptions,
): void {
  ipcMain.on("window:minimize", () => options.getWindow()?.minimize());
  ipcMain.on("window:maximize", () => {
    const window = options.getWindow();
    if (window?.isMaximized()) window.unmaximize();
    else window?.maximize();
  });
  ipcMain.on("window:close", () => options.getWindow()?.close());
  ipcMain.on("window:enterFullscreen", () =>
    options.getWindow()?.setFullScreen(true),
  );
  ipcMain.on("window:exitFullscreen", () =>
    options.getWindow()?.setFullScreen(false),
  );
  ipcMain.handle(
    "window:isFullscreen",
    () => options.getWindow()?.isFullScreen() ?? false,
  );
  ipcMain.handle(
    "window:isVisible",
    () => options.getWindow()?.isVisible() ?? false,
  );
  ipcMain.on("window:toggleVisibility", () => {
    const window = options.getWindow();
    if (window) toggleWindowForShowApp(window, options.emitVisibility);
  });
  ipcMain.on("window:toggleFullscreen", () => {
    const window = options.getWindow();
    if (window) window.setFullScreen(!window.isFullScreen());
  });

  ipcMain.handle(
    "app:setAutoLaunch",
    (
      _event,
      enabled: boolean,
      minimizeOnLaunch?: boolean,
      callOptions?: AutoLaunchCallOptions,
    ): AutoLaunchSyncResult => {
      if (typeof enabled !== "boolean") {
        console.error("app:setAutoLaunch requires enabled to be a boolean");
        return { applied: false, skippedReason: "invalid-input" };
      }
      if (
        minimizeOnLaunch !== undefined &&
        typeof minimizeOnLaunch !== "boolean"
      ) {
        console.error(
          "app:setAutoLaunch requires minimizeOnLaunch to be a boolean when provided",
        );
        return { applied: false, skippedReason: "invalid-input" };
      }
      let preserveDisabled = false;
      if (callOptions !== undefined) {
        if (
          callOptions === null ||
          typeof callOptions !== "object" ||
          Array.isArray(callOptions)
        ) {
          console.error(
            "app:setAutoLaunch requires options to be a plain object when provided",
          );
          return { applied: false, skippedReason: "invalid-input" };
        }
        if (
          callOptions.preserveDisabled !== undefined &&
          typeof callOptions.preserveDisabled !== "boolean"
        ) {
          console.error(
            "app:setAutoLaunch requires options.preserveDisabled to be a boolean when provided",
          );
          return { applied: false, skippedReason: "invalid-input" };
        }
        preserveDisabled = callOptions.preserveDisabled === true;
      }
      return options.onAutoLaunch(
        enabled,
        minimizeOnLaunch === true,
        preserveDisabled,
      );
    },
  );
  ipcMain.handle(IPC_CHANNELS.APP_RELAUNCH, () => {
    options.scheduleRelaunch();
    return { success: true };
  });
  ipcMain.on("app:setMinimizeToTray", (_event, enabled: boolean) =>
    options.onMinimizeToTray(enabled),
  );
  ipcMain.on("app:setCloseAction", (_event, action: CloseAction) => {
    if (action !== "ask" && action !== "minimize" && action !== "exit") {
      console.error(
        "app:setCloseAction requires action to be 'ask', 'minimize', or 'exit'",
      );
      return;
    }
    options.onCloseAction(action);
  });
  ipcMain.on("app:setDebugMode", (_event, enabled: boolean) =>
    options.onDebugMode(enabled),
  );
  ipcMain.on("window:toggleDevTools", () =>
    options.getWindow()?.webContents.toggleDevTools(),
  );
  ipcMain.on("window:closeDialogResult", (_event, data) => {
    if (!data || typeof data !== "object") {
      console.error("window:closeDialogResult requires a non-null data object");
      options.onCloseDialogCancel();
      return;
    }
    if (data.action !== "minimize" && data.action !== "exit") {
      console.error(
        "window:closeDialogResult requires action to be 'minimize' or 'exit'",
      );
      options.onCloseDialogCancel();
      return;
    }
    options.onCloseDialogResult({
      action: data.action,
      remember: data.remember === true,
    });
  });
  ipcMain.on("window:closeDialogCancel", options.onCloseDialogCancel);
}
