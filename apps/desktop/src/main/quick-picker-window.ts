import path from "path";
import {
  BrowserWindow,
  ipcMain,
  nativeTheme,
  screen,
  type BrowserWindowConstructorOptions,
  type Rectangle,
} from "electron";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type Database from "./database/sqlite";

export const QUICK_PICKER_WIDTH = 640;
export const QUICK_PICKER_HEIGHT = 420;
export const QUICK_PICKER_VERTICAL_RATIO = 0.22;
export const QUICK_PICKER_TOP_MIN_MARGIN = 24;
export const QUICK_PICKER_BLUR_GUARD_MS = 120;
export const QUICK_PICKER_BLUR_RECHECK_BUFFER_MS = 5;
export const QUICK_PICKER_LIGHT_BG = "#ffffff";
export const QUICK_PICKER_DARK_BG = "#14171f";
export const QUICK_PICKER_QUERY_KEY = "window";
export const QUICK_PICKER_QUERY_VALUE = "quick-picker";
const MACOS_ALWAYS_ON_TOP_LEVEL = "floating";
const THEME_SETTING_KEY = "themeMode";

export type QuickPickerThemeMode = "light" | "dark" | "system";

export interface QuickPickerWindowLike {
  isDestroyed: () => boolean;
  isVisible: () => boolean;
  isFocused?: () => boolean;
  setBounds: (bounds: Rectangle) => void;
  setBackgroundColor: (color: string) => void;
  setAlwaysOnTop: (flag: boolean, level?: "floating" | "normal") => void;
  setVisibleOnAllWorkspaces: (
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean },
  ) => void;
  show: () => void;
  focus: () => void;
  hide: () => void;
  destroy: () => void;
  loadURL: (url: string) => Promise<void>;
  loadFile: (
    filePath: string,
    options?: Electron.LoadFileOptions,
  ) => Promise<void>;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  webContents: {
    isDestroyed: () => boolean;
    send: (channel: string, ...args: unknown[]) => void;
  };
}

export interface QuickPickerWindowControllerOptions {
  isDev: boolean;
  devServerUrl: string;
  preloadPath: string;
  rendererHtmlPath: string;
  platform: NodeJS.Platform;
  isQuitting: () => boolean;
  getThemeMode?: () => QuickPickerThemeMode;
  shouldUseDarkColors?: () => boolean;
  now?: () => number;
  getCursorWorkArea?: () => Rectangle;
  createBrowserWindow?: (
    options: BrowserWindowConstructorOptions,
  ) => QuickPickerWindowLike;
}

export interface QuickPickerWindowController {
  show: () => Promise<void>;
  hide: () => void;
  toggle: () => Promise<void>;
  destroy: () => void;
  getWindow: () => QuickPickerWindowLike | null;
  isQuickPickerWindow: (candidate: unknown) => boolean;
}

/**
 * 计算悬浮窗在当前光标所在屏幕工作区中的居中偏上坐标（水平居中、距顶 22%）。
 *
 * 将结果钳位在工作区可见范围内，防止小分辨率屏幕或多屏负坐标偏移导致窗口越界。
 *
 * @param workArea - 目标显示器可用工作区矩形
 * @returns 悬浮窗定位与尺寸矩形
 * @throws {never} 本函数为纯坐标计算，不抛出异常
 */
export function computeQuickPickerBounds(workArea: Rectangle): Rectangle {
  const maxXOffset = Math.max(0, workArea.width - QUICK_PICKER_WIDTH);
  const rawX = Math.round(
    workArea.x + (workArea.width - QUICK_PICKER_WIDTH) / 2,
  );
  const clampedX = Math.min(
    workArea.x + maxXOffset,
    Math.max(workArea.x, rawX),
  );

  const maxYOffset = Math.max(0, workArea.height - QUICK_PICKER_HEIGHT);
  const preferredTopOffset = Math.max(
    QUICK_PICKER_TOP_MIN_MARGIN,
    Math.round(workArea.height * QUICK_PICKER_VERTICAL_RATIO),
  );
  const rawY = workArea.y + preferredTopOffset;
  const clampedY = Math.min(
    workArea.y + maxYOffset,
    Math.max(workArea.y, rawY),
  );

  return {
    x: clampedX,
    y: clampedY,
    width: QUICK_PICKER_WIDTH,
    height: QUICK_PICKER_HEIGHT,
  };
}

/**
 * 根据应用主题设置与系统深浅色状态解析浮窗防闪屏背景色。
 *
 * @param themeMode - 持久化的主题模式（`light` / `dark` / `system`）
 * @param systemPrefersDark - 操作系统当前是否为深色模式
 * @returns 十六进制不透明背景色字符串
 * @throws {never} 本函数不抛出异常
 */
export function resolveQuickPickerBackgroundColor(
  themeMode: QuickPickerThemeMode,
  systemPrefersDark: boolean,
): string {
  if (themeMode === "dark") {
    return QUICK_PICKER_DARK_BG;
  }

  if (themeMode === "light") {
    return QUICK_PICKER_LIGHT_BG;
  }

  if (systemPrefersDark) {
    return QUICK_PICKER_DARK_BG;
  }

  return QUICK_PICKER_LIGHT_BG;
}

/**
 * 从 SQLite `settings` 表读取持久化的主题模式，缺失或解析异常时安全回退 `"system"`。
 *
 * @param db - 当前 SQLite 数据库实例（启动早期可能为 `null`）
 * @returns 规范化主题模式
 * @throws {never} 读取失败时回退 `"system"`，不阻断浮窗呼出
 */
export function readQuickPickerThemeMode(
  db: Database.Database | null,
): QuickPickerThemeMode {
  if (!db) {
    return "system";
  }

  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(THEME_SETTING_KEY) as { value: string } | undefined;
    if (!row) {
      return "system";
    }

    const parsed: unknown = JSON.parse(row.value);
    if (parsed === "light" || parsed === "dark" || parsed === "system") {
      return parsed;
    }

    return "system";
  } catch {
    return "system";
  }
}

/**
 * 判断当前存活窗口列表中是否仅剩 Quick Picker 浮窗（不含主窗或其他业务窗）。
 *
 * 供非 macOS 平台在主窗关闭后识别并回收隐藏复用的浮窗，防止残留后台孤儿进程。
 *
 * @param windows - 当前所有 `BrowserWindow` 列表
 * @param isQuickPicker - 判定窗口是否为 Quick Picker 的谓词
 * @returns 若所有存活窗口均为 Quick Picker 则返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function hasOnlyQuickPickerWindows(
  windows: readonly unknown[],
  isQuickPicker: (candidate: unknown) => boolean,
): boolean {
  if (windows.length === 0) {
    return false;
  }

  for (const candidate of windows) {
    if (!isQuickPicker(candidate)) {
      return false;
    }
  }

  return true;
}

/**
 * 安全向浮窗渲染进程发送生命周期事件（已销毁时静默跳过）。
 *
 * @param win - 目标浮窗实例
 * @param channel - IPC 通道名
 * @throws {never} 窗口销毁期间忽略发送异常
 */
function safeSendToQuickPicker(
  win: QuickPickerWindowLike,
  channel: string,
): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) {
    return;
  }

  try {
    win.webContents.send(channel);
  } catch {
    // 窗口正在退出或销毁时静默跳过通知
  }
}

/**
 * 创建 Quick Picker 独立无框置顶浮窗控制器。
 *
 * 特性：
 * - 首次呼出懒创建，后续关闭转 `hide()` 复用实例以达到 <30ms 二次呼出；
 * - 并发呼出复用同一创建 Promise，避免连按热键产生重复浮窗；
 * - 每次呼出重算光标所在屏居中偏上 22% 坐标与亮/暗背景色；
 * - macOS 开启全屏空间可见与悬浮层级；
 * - 失焦自动隐身携带 120ms 刚呼出防抖，防止热键切换焦点抖动导致闪退。
 *
 * @param options - 浮窗构造与运行时依赖
 * @returns Quick Picker 生命周期控制器
 * @throws {never} 工厂函数本身不抛出异常
 */
export function createQuickPickerWindowController(
  options: QuickPickerWindowControllerOptions,
): QuickPickerWindowController {
  let pickerWindow: QuickPickerWindowLike | null = null;
  let pendingWindow: QuickPickerWindowLike | null = null;
  let createPromise: Promise<QuickPickerWindowLike | null> | null = null;
  let blurRecheckTimer: ReturnType<typeof setTimeout> | null = null;
  let lastShownAt = 0;
  let hasFocus = false;
  let isDisposed = false;

  const getNow = options.now ?? (() => Date.now());
  const getThemeMode = options.getThemeMode ?? (() => "system");
  const getSystemDark =
    options.shouldUseDarkColors ?? (() => nativeTheme.shouldUseDarkColors);
  const getCursorWorkArea =
    options.getCursorWorkArea ??
    (() => {
      const point = screen.getCursorScreenPoint();
      return screen.getDisplayNearestPoint(point).workArea;
    });
  const instantiateWindow =
    options.createBrowserWindow ??
    ((windowOptions: BrowserWindowConstructorOptions) => {
      return new BrowserWindow(
        windowOptions,
      ) as unknown as QuickPickerWindowLike;
    });

  const clearBlurRecheckTimer = (): void => {
    if (blurRecheckTimer !== null) {
      clearTimeout(blurRecheckTimer);
      blurRecheckTimer = null;
    }
  };

  const isWindowFocused = (win: QuickPickerWindowLike): boolean => {
    if (typeof win.isFocused === "function") {
      return win.isFocused();
    }
    return hasFocus;
  };

  const resolveCurrentBackground = (): string => {
    return resolveQuickPickerBackgroundColor(getThemeMode(), getSystemDark());
  };

  const hide = (): void => {
    clearBlurRecheckTimer();
    hasFocus = false;

    if (!pickerWindow || pickerWindow.isDestroyed()) {
      return;
    }

    if (!pickerWindow.isVisible()) {
      return;
    }

    safeSendToQuickPicker(pickerWindow, IPC_CHANNELS.QUICK_PICKER_HIDDEN);
    pickerWindow.hide();
  };

  const ensureWindow = async (): Promise<QuickPickerWindowLike | null> => {
    if (isDisposed || options.isQuitting()) {
      return null;
    }

    if (pickerWindow && !pickerWindow.isDestroyed()) {
      return pickerWindow;
    }

    if (createPromise) {
      return createPromise;
    }

    createPromise = (async () => {
      const bounds = computeQuickPickerBounds(getCursorWorkArea());
      const backgroundColor = resolveCurrentBackground();

      const win = instantiateWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        frame: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        backgroundColor,
        webPreferences: {
          preload: options.preloadPath,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      });

      pendingWindow = win;

      if (isDisposed || options.isQuitting()) {
        pendingWindow = null;
        if (!win.isDestroyed()) {
          win.destroy();
        }
        return null;
      }

      if (options.platform === "darwin") {
        win.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
        });
        win.setAlwaysOnTop(true, MACOS_ALWAYS_ON_TOP_LEVEL);
      }

      win.on("focus", () => {
        hasFocus = true;
        clearBlurRecheckTimer();
      });

      // 失焦自动隐身：刚呼出 120ms 内若收到 blur，安排保护窗到期复查，持续失焦则自动隐身
      win.on("blur", () => {
        hasFocus = false;
        if (win.isDestroyed() || !win.isVisible()) {
          return;
        }
        const elapsed = getNow() - lastShownAt;
        if (elapsed < QUICK_PICKER_BLUR_GUARD_MS) {
          clearBlurRecheckTimer();
          const delayMs =
            Math.max(QUICK_PICKER_BLUR_GUARD_MS - elapsed, 0) +
            QUICK_PICKER_BLUR_RECHECK_BUFFER_MS;
          blurRecheckTimer = setTimeout(() => {
            blurRecheckTimer = null;
            if (
              isDisposed ||
              options.isQuitting() ||
              pickerWindow !== win ||
              win.isDestroyed() ||
              !win.isVisible()
            ) {
              return;
            }
            if (!isWindowFocused(win)) {
              hide();
            }
          }, delayMs);
          return;
        }
        hide();
      });

      // 非应用退出时拦截关闭并转为 hide()，复用已有渲染实例
      win.on("close", (rawEvent: unknown) => {
        if (isDisposed || options.isQuitting()) {
          return;
        }
        const closeEvent = rawEvent as { preventDefault?: () => void };
        if (typeof closeEvent?.preventDefault === "function") {
          closeEvent.preventDefault();
        }
        hide();
      });

      win.on("closed", () => {
        clearBlurRecheckTimer();
        hasFocus = false;
        if (pickerWindow === win) {
          pickerWindow = null;
        }
        if (pendingWindow === win) {
          pendingWindow = null;
        }
      });

      try {
        if (options.isDev) {
          const rendererUrl = new URL(options.devServerUrl);
          rendererUrl.searchParams.set(
            QUICK_PICKER_QUERY_KEY,
            QUICK_PICKER_QUERY_VALUE,
          );
          await win.loadURL(rendererUrl.toString());
        } else {
          await win.loadFile(options.rendererHtmlPath, {
            query: {
              [QUICK_PICKER_QUERY_KEY]: QUICK_PICKER_QUERY_VALUE,
            },
          });
        }
      } catch (error) {
        if (pendingWindow === win) {
          pendingWindow = null;
        }
        if (!win.isDestroyed()) {
          win.destroy();
        }
        if (isDisposed || options.isQuitting()) {
          return null;
        }
        throw error;
      }

      if (pendingWindow === win) {
        pendingWindow = null;
      }

      if (isDisposed || options.isQuitting() || win.isDestroyed()) {
        if (!win.isDestroyed()) {
          win.destroy();
        }
        return null;
      }

      pickerWindow = win;
      return win;
    })();

    try {
      return await createPromise;
    } finally {
      createPromise = null;
    }
  };

  const show = async (): Promise<void> => {
    if (isDisposed || options.isQuitting()) {
      return;
    }

    const win = await ensureWindow();
    if (!win || isDisposed || options.isQuitting() || win.isDestroyed()) {
      if (win && !win.isDestroyed()) {
        win.destroy();
      }
      return;
    }

    clearBlurRecheckTimer();
    const bounds = computeQuickPickerBounds(getCursorWorkArea());
    win.setBackgroundColor(resolveCurrentBackground());
    win.setBounds(bounds);

    if (options.platform === "darwin") {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
      });
      win.setAlwaysOnTop(true, MACOS_ALWAYS_ON_TOP_LEVEL);
    }

    lastShownAt = getNow();
    hasFocus = true;
    win.show();
    win.focus();
    safeSendToQuickPicker(win, IPC_CHANNELS.QUICK_PICKER_SHOWN);
  };

  const toggle = async (): Promise<void> => {
    if (isDisposed || options.isQuitting()) {
      return;
    }

    if (pickerWindow && !pickerWindow.isDestroyed() && pickerWindow.isVisible()) {
      hide();
      return;
    }

    await show();
  };

  const destroy = (): void => {
    isDisposed = true;
    hasFocus = false;
    clearBlurRecheckTimer();

    const targets = [pickerWindow, pendingWindow];
    pickerWindow = null;
    pendingWindow = null;
    for (const target of targets) {
      if (target && !target.isDestroyed()) {
        target.destroy();
      }
    }
  };

  const getWindow = (): QuickPickerWindowLike | null => {
    if (!pickerWindow || pickerWindow.isDestroyed()) {
      return null;
    }
    return pickerWindow;
  };

  const isQuickPickerWindow = (candidate: unknown): boolean => {
    if (pickerWindow && !pickerWindow.isDestroyed() && candidate === pickerWindow) {
      return true;
    }
    if (pendingWindow && !pendingWindow.isDestroyed() && candidate === pendingWindow) {
      return true;
    }
    return false;
  };

  return {
    show,
    hide,
    toggle,
    destroy,
    getWindow,
    isQuickPickerWindow,
  };
}

/**
 * 注册 Quick Picker 主进程 IPC 通道（切换、隐藏与在主窗打开定位）。
 *
 * @param controller - Quick Picker 浮窗控制器
 * @param onOpenInMain - 在主窗打开并定位目标 Prompt 的回调
 * @throws {never} 本函数仅注册 IPC 处理器，不抛出异常
 */
export function registerQuickPickerIPC(
  controller: QuickPickerWindowController,
  onOpenInMain: (promptId?: string) => Promise<void> | void,
): void {
  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_TOGGLE, async () => {
    await controller.toggle();
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_HIDE, () => {
    controller.hide();
    return true;
  });

  ipcMain.handle(
    IPC_CHANNELS.QUICK_PICKER_OPEN_IN_MAIN,
    async (_event, rawPromptId?: unknown) => {
      controller.hide();
      let promptId: string | undefined;
      if (typeof rawPromptId === "string") {
        const trimmed = rawPromptId.trim();
        if (trimmed.length > 0) {
          promptId = trimmed;
        }
      }
      await onOpenInMain(promptId);
      return true;
    },
  );
}

/**
 * 若当前存活窗口仅剩可复用的 Quick Picker 浮窗，则在非 macOS 平台上安全销毁之。
 *
 * @param controller - Quick Picker 浮窗控制器
 * @param platform - 运行平台标识
 * @throws {never} 本函数不抛出异常
 */
export function destroyQuickPickerIfSoleWindow(
  controller: QuickPickerWindowController,
  platform: NodeJS.Platform,
): void {
  if (platform === "darwin") {
    return;
  }

  if (
    hasOnlyQuickPickerWindows(BrowserWindow.getAllWindows(), (candidate) =>
      controller.isQuickPickerWindow(candidate),
    )
  ) {
    controller.destroy();
  }
}

/**
 * 基于主进程当前目录与运行环境构造默认 Quick Picker 浮窗控制器，保持 `main/index.ts` 精简。
 *
 * @param params - 主进程入口目录、开发模式、退出态与数据库读取器
 * @returns Quick Picker 浮窗控制器实例
 * @throws {never} 本函数仅构造控制器，不抛出异常
 */
export function createDefaultQuickPickerController(params: {
  baseDir: string;
  isDev: boolean;
  isQuitting: () => boolean;
  getDatabase: () => Database.Database | null;
}): QuickPickerWindowController {
  return createQuickPickerWindowController({
    isDev: params.isDev,
    devServerUrl: process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173",
    preloadPath: path.join(params.baseDir, "../preload/index.js"),
    rendererHtmlPath: path.join(params.baseDir, "../renderer/index.html"),
    platform: process.platform,
    isQuitting: params.isQuitting,
    getThemeMode: () => readQuickPickerThemeMode(params.getDatabase()),
  });
}
