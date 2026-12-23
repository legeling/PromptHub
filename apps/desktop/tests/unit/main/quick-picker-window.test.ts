import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";

const { mockIpcHandle } = vi.hoisted(() => ({
  mockIpcHandle: vi.fn(),
}));

vi.mock("electron", () => ({
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: mockIpcHandle,
  },
  nativeTheme: {
    shouldUseDarkColors: false,
  },
  screen: {
    getCursorScreenPoint: vi.fn(() => ({ x: 500, y: 400 })),
    getDisplayNearestPoint: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    })),
  },
}));

import {
  QUICK_PICKER_BLUR_GUARD_MS,
  QUICK_PICKER_DARK_BG,
  QUICK_PICKER_HEIGHT,
  QUICK_PICKER_LIGHT_BG,
  QUICK_PICKER_WIDTH,
  computeQuickPickerBounds,
  createQuickPickerWindowController,
  hasOnlyQuickPickerWindows,
  registerQuickPickerIPC,
  resolveQuickPickerBackgroundColor,
  type QuickPickerWindowLike,
} from "../../../src/main/quick-picker-window";

interface MockPickerWindow extends QuickPickerWindowLike {
  emit: (event: string, ...args: unknown[]) => void;
  setVisibleState: (visible: boolean) => void;
  setFocusedState: (focused: boolean) => void;
  setDestroyedState: (destroyed: boolean) => void;
}

function createMockWindow(): MockPickerWindow {
  let visible = false;
  let focused = false;
  let destroyed = false;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const win: MockPickerWindow = {
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => visible),
    isFocused: vi.fn(() => focused),
    setBounds: vi.fn(),
    setBackgroundColor: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    show: vi.fn(() => {
      visible = true;
    }),
    focus: vi.fn(() => {
      focused = true;
    }),
    hide: vi.fn(() => {
      visible = false;
      focused = false;
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      visible = false;
      focused = false;
      const handlers = listeners.get("closed") ?? [];
      for (const handler of handlers) {
        handler();
      }
    }),
    loadURL: vi.fn().mockResolvedValue(undefined),
    loadFile: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    }),
    webContents: {
      isDestroyed: vi.fn(() => destroyed),
      send: vi.fn(),
    },
    emit: (event: string, ...args: unknown[]) => {
      if (event === "blur") {
        focused = false;
      } else if (event === "focus") {
        focused = true;
      }
      const handlers = listeners.get(event) ?? [];
      for (const handler of handlers) {
        handler(...args);
      }
    },
    setVisibleState: (next: boolean) => {
      visible = next;
    },
    setFocusedState: (next: boolean) => {
      focused = next;
    },
    setDestroyedState: (next: boolean) => {
      destroyed = next;
    },
  };

  return win;
}

describe("quick-picker-window", () => {
  beforeEach(() => {
    mockIpcHandle.mockReset();
  });

  it("computes horizontally centered bounds at 22% vertical offset and clamps small or negative displays", () => {
    expect(
      computeQuickPickerBounds({ x: 0, y: 0, width: 1440, height: 900 }),
    ).toEqual({
      x: 400,
      y: 198,
      width: QUICK_PICKER_WIDTH,
      height: QUICK_PICKER_HEIGHT,
    });

    expect(
      computeQuickPickerBounds({ x: -1920, y: 0, width: 1920, height: 1080 }),
    ).toEqual({
      x: -1280,
      y: 238,
      width: QUICK_PICKER_WIDTH,
      height: QUICK_PICKER_HEIGHT,
    });

    expect(
      computeQuickPickerBounds({ x: 10, y: 20, width: 600, height: 400 }),
    ).toEqual({
      x: 10,
      y: 20,
      width: QUICK_PICKER_WIDTH,
      height: QUICK_PICKER_HEIGHT,
    });
  });

  it("resolves anti-flash background colors for light, dark, and system theme modes", () => {
    expect(resolveQuickPickerBackgroundColor("dark", false)).toBe(
      QUICK_PICKER_DARK_BG,
    );
    expect(resolveQuickPickerBackgroundColor("light", true)).toBe(
      QUICK_PICKER_LIGHT_BG,
    );
    expect(resolveQuickPickerBackgroundColor("system", true)).toBe(
      QUICK_PICKER_DARK_BG,
    );
    expect(resolveQuickPickerBackgroundColor("system", false)).toBe(
      QUICK_PICKER_LIGHT_BG,
    );
  });

  it("lazily creates a single reusable frameless window, applies macOS fullscreen workspace flags, and guards blur within 120ms", async () => {
    let currentTime = 1000;
    let quitting = false;
    const createdWindows: MockPickerWindow[] = [];

    const controller = createQuickPickerWindowController({
      isDev: false,
      devServerUrl: "http://127.0.0.1:5173",
      preloadPath: "/preload/index.js",
      rendererHtmlPath: "/renderer/index.html",
      platform: "darwin",
      isQuitting: () => quitting,
      getThemeMode: () => "dark",
      shouldUseDarkColors: () => false,
      now: () => currentTime,
      getCursorWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      createBrowserWindow: () => {
        const win = createMockWindow();
        createdWindows.push(win);
        return win;
      },
    });

    expect(controller.getWindow()).toBeNull();

    // 并发呼出复用同一创建流程，不产生重复浮窗
    await Promise.all([controller.show(), controller.show()]);
    expect(createdWindows).toHaveLength(1);

    const picker = createdWindows[0];
    expect(picker.loadFile).toHaveBeenCalledWith("/renderer/index.html", {
      query: { window: "quick-picker" },
    });
    expect(picker.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
    });
    expect(picker.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
    expect(picker.setBackgroundColor).toHaveBeenCalledWith(
      QUICK_PICKER_DARK_BG,
    );
    expect(picker.webContents.send).toHaveBeenCalledWith(
      IPC_CHANNELS.QUICK_PICKER_SHOWN,
    );

    // 刚呼出 120ms 内失焦不隐藏
    currentTime = 1000 + QUICK_PICKER_BLUR_GUARD_MS - 10;
    picker.emit("blur");
    expect(picker.hide).not.toHaveBeenCalled();

    // 超过 120ms 后失焦自动隐身
    currentTime = 1000 + QUICK_PICKER_BLUR_GUARD_MS + 10;
    picker.emit("blur");
    expect(picker.hide).toHaveBeenCalledTimes(1);
    expect(picker.webContents.send).toHaveBeenCalledWith(
      IPC_CHANNELS.QUICK_PICKER_HIDDEN,
    );

    // 再次呼出复用实例，不新建窗口
    await controller.toggle();
    expect(createdWindows).toHaveLength(1);
    expect(picker.isVisible()).toBe(true);

    // 非退出关闭拦截转 hide()
    const closeEvent = { preventDefault: vi.fn() };
    picker.emit("close", closeEvent);
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(picker.isVisible()).toBe(false);

    // 仅剩浮窗判定
    expect(
      hasOnlyQuickPickerWindows([picker], (candidate) =>
        controller.isQuickPickerWindow(candidate),
      ),
    ).toBe(true);
    expect(
      hasOnlyQuickPickerWindows([picker, { other: true }], (candidate) =>
        controller.isQuickPickerWindow(candidate),
      ),
    ).toBe(false);

    // 退出前销毁
    quitting = true;
    controller.destroy();
    expect(picker.destroy).toHaveBeenCalledTimes(1);
    expect(controller.getWindow()).toBeNull();
  });

  it("registers Quick Picker IPC handlers and forwards openInMain safely", async () => {
    const mockController = {
      show: vi.fn().mockResolvedValue(undefined),
      hide: vi.fn(),
      toggle: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn(),
      getWindow: vi.fn(() => null),
      isQuickPickerWindow: vi.fn(() => false),
    };
    const onOpenInMain = vi.fn();

    registerQuickPickerIPC(mockController, onOpenInMain);

    const toggleHandler = mockIpcHandle.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.QUICK_PICKER_TOGGLE,
    )?.[1];
    expect(toggleHandler).toBeTypeOf("function");
    await toggleHandler(undefined);
    expect(mockController.toggle).toHaveBeenCalledTimes(1);

    const openHandler = mockIpcHandle.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.QUICK_PICKER_OPEN_IN_MAIN,
    )?.[1];
    expect(openHandler).toBeTypeOf("function");

    await openHandler(undefined, "  prompt-42  ");
    expect(mockController.hide).toHaveBeenCalledTimes(1);
    expect(onOpenInMain).toHaveBeenCalledWith("prompt-42");

    await openHandler(undefined, "   ");
    expect(onOpenInMain).toHaveBeenLastCalledWith(undefined);
  });

  it("hides after the 120ms blur guard expires if focus remains lost at 50ms, and stays open if focus returns", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 1000;
      const win = createMockWindow();
      const controller = createQuickPickerWindowController({
        isDev: false,
        devServerUrl: "http://127.0.0.1:5173",
        preloadPath: "/preload/index.js",
        rendererHtmlPath: "/renderer/index.html",
        platform: "darwin",
        isQuitting: () => false,
        now: () => currentTime,
        getCursorWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
        createBrowserWindow: () => win,
      });

      await controller.show();
      expect(win.isVisible()).toBe(true);

      // 50ms 处持续失焦：当时在保护窗内不立刻隐藏，但到期复查仍未聚焦时自动隐藏
      currentTime = 1050;
      win.emit("blur");
      expect(win.isVisible()).toBe(true);

      vi.advanceTimersByTime(80);
      expect(win.isVisible()).toBe(false);
      expect(win.hide).toHaveBeenCalledTimes(1);

      // 重新呼出后 50ms 瞬时失焦但 80ms 恢复聚焦：到期复查已聚焦，保持可见
      currentTime = 2000;
      await controller.show();
      expect(win.isVisible()).toBe(true);

      currentTime = 2050;
      win.emit("blur");
      currentTime = 2080;
      win.emit("focus");

      vi.advanceTimersByTime(150);
      expect(win.isVisible()).toBe(true);
      expect(win.hide).toHaveBeenCalledTimes(1);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("destroys the pending window and never calls show() if destroy() runs while initial load is in flight", async () => {
    let resolveLoad!: () => void;
    const win = createMockWindow();
    win.loadFile = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const controller = createQuickPickerWindowController({
      isDev: false,
      devServerUrl: "http://127.0.0.1:5173",
      preloadPath: "/preload/index.js",
      rendererHtmlPath: "/renderer/index.html",
      platform: "darwin",
      isQuitting: () => false,
      getCursorWorkArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      createBrowserWindow: () => win,
    });

    const pendingShow = controller.show();
    await Promise.resolve();

    // 加载尚未结束时应用退出销毁控制器
    controller.destroy();
    resolveLoad();
    await pendingShow;

    expect(win.show).not.toHaveBeenCalled();
    expect(win.isDestroyed()).toBe(true);
    expect(controller.getWindow()).toBeNull();
  });
});
