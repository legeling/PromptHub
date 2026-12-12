import { describe, expect, it, vi } from "vitest";

const { ipcHandleMock, ipcOnMock } = vi.hoisted(() => ({
  ipcHandleMock: vi.fn(),
  ipcOnMock: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: ipcHandleMock,
    on: ipcOnMock,
  },
}));

import {
  DEFAULT_MINIMIZE_ON_LAUNCH,
  type CloseAction,
} from "@prompthub/shared/types";
import { registerWindowControlIPC } from "../../../src/main/ipc/window-control.ipc";
import {
  buildLoginItemSettings,
  createStartupLaunchController,
  HIDDEN_LAUNCH_ARG,
  readOsLoginLaunchSignals,
  shouldHideWindowOnStartup,
  shouldKeepTrayAlive,
  syncLoginItemSettings,
} from "../../../src/main/startup-launch";

describe("startup login-item sync (issue #44)", () => {
  const winExec = "C:\\Program Files\\PromptHub\\PromptHub.exe";
  const macExec = "/Applications/PromptHub.app/Contents/MacOS/PromptHub";

  it("builds explicit path and --hidden args on Windows when enabled and minimized", () => {
    expect(
      buildLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: true,
        platform: "win32",
        execPath: winExec,
      }),
    ).toEqual({
      openAtLogin: true,
      path: winExec,
      args: [HIDDEN_LAUNCH_ARG],
    });
  });

  it("clears --hidden args on Windows when minimizeOnLaunch is disabled or auto-launch is off", () => {
    expect(
      buildLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: false,
        platform: "win32",
        execPath: winExec,
      }),
    ).toEqual({
      openAtLogin: true,
      path: winExec,
      args: [],
    });

    expect(
      buildLoginItemSettings({
        enabled: false,
        minimizeOnLaunch: true,
        platform: "win32",
        execPath: winExec,
      }),
    ).toEqual({
      openAtLogin: false,
      path: winExec,
      args: [],
    });
  });

  it("preserves macOS openAsHidden semantics alongside args", () => {
    expect(
      buildLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: true,
        platform: "darwin",
        execPath: macExec,
      }),
    ).toEqual({
      openAtLogin: true,
      openAsHidden: true,
      args: [HIDDEN_LAUNCH_ARG],
    });

    expect(
      buildLoginItemSettings({
        enabled: false,
        minimizeOnLaunch: true,
        platform: "darwin",
        execPath: macExec,
      }),
    ).toEqual({
      openAtLogin: false,
      openAsHidden: false,
      args: [],
    });
  });

  it("skips OS login-item writes in unpackaged dev mode and E2E mode", () => {
    const setLoginItemSettings = vi.fn();
    expect(
      syncLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: true,
        isPackaged: false,
        isE2E: false,
        platform: "win32",
        execPath: winExec,
        setLoginItemSettings,
      }),
    ).toEqual({
      applied: false,
      skippedReason: "non-packaged-or-e2e",
    });

    expect(
      syncLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: true,
        isPackaged: true,
        isE2E: true,
        platform: "win32",
        execPath: winExec,
        setLoginItemSettings,
      }),
    ).toEqual({
      applied: false,
      skippedReason: "non-packaged-or-e2e",
    });
    expect(setLoginItemSettings).not.toHaveBeenCalled();
  });

  it("applies packaged login-item settings and returns a structured receipt on error", () => {
    const okSpy = vi.fn();
    const okResult = syncLoginItemSettings({
      enabled: true,
      minimizeOnLaunch: true,
      isPackaged: true,
      isE2E: false,
      platform: "win32",
      execPath: winExec,
      setLoginItemSettings: okSpy,
    });
    expect(okResult).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
        enabled: true,
      },
    });
    expect(okSpy).toHaveBeenCalledTimes(1);

    const logger = { error: vi.fn(), warn: vi.fn() };
    const failResult = syncLoginItemSettings({
      enabled: true,
      minimizeOnLaunch: true,
      isPackaged: true,
      isE2E: false,
      platform: "win32",
      execPath: winExec,
      setLoginItemSettings: () => {
        throw new Error("registry access denied");
      },
      logger,
    });
    expect(failResult.applied).toBe(false);
    expect(failResult.error).toBe("registry access denied");
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("skips OS login-item writes in packaged startup smoke mode for both cold reconcile and IPC", () => {
    const setLoginItemSettings = vi.fn();
    const controller = createStartupLaunchController({
      argv: ["PromptHub.exe"],
      createTray: vi.fn(),
      destroyTray: vi.fn(),
      execPath: winExec,
      getCloseAction: () => "ask",
      getLoginItemSettings: () => ({}),
      getMinimizeToTray: () => false,
      isE2E: false,
      isPackaged: true,
      isPackagedSmoke: true,
      isWindowHidden: () => false,
      platform: "win32",
      setLoginItemSettings,
    });

    expect(controller.reconcileAutoLaunchOnStartup(false, true)).toEqual({
      applied: false,
      skippedReason: "packaged-smoke",
    });
    expect(controller.syncAutoLaunch(true, true)).toEqual({
      applied: false,
      skippedReason: "packaged-smoke",
    });
    expect(setLoginItemSettings).not.toHaveBeenCalled();
  });

  it("respects Task Manager disabled Windows login item using Electron 33.4.11 openAtLogin semantics", () => {
    const setLoginItemSettings = vi.fn();
    // Electron 33.4.11 strips switch flags like --hidden from launchItems[].args,
    // leaving args: [], while snapshot.openAtLogin reflects exact command-line match.
    const sameCmdDisabled = syncLoginItemSettings({
      enabled: true,
      minimizeOnLaunch: true,
      isPackaged: true,
      isE2E: false,
      source: "background-reconcile",
      platform: "win32",
      execPath: winExec,
      getLoginItemSettings: () => ({
        openAtLogin: true,
        executableWillLaunchAtLogin: false,
        launchItems: [
          {
            name: "PromptHub",
            path: winExec.toLowerCase(),
            args: [],
            scope: "user",
            enabled: false,
          },
        ],
      }),
      setLoginItemSettings,
    });
    expect(sameCmdDisabled).toEqual({
      applied: false,
      skippedReason: "already-synced",
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
        enabled: false,
      },
    });
    expect(setLoginItemSettings).not.toHaveBeenCalled();

    // Command line does not match (legacy entry missing --hidden), disabled in Task Manager
    // -> update args while preserving enabled: false.
    const missingHiddenDisabled = syncLoginItemSettings({
      enabled: true,
      minimizeOnLaunch: true,
      isPackaged: true,
      isE2E: false,
      source: "background-reconcile",
      platform: "win32",
      execPath: winExec,
      getLoginItemSettings: () => ({
        openAtLogin: false,
        executableWillLaunchAtLogin: false,
        launchItems: [
          {
            name: "PromptHub",
            path: winExec,
            args: [],
            scope: "user",
            enabled: false,
          },
        ],
      }),
      setLoginItemSettings,
    });
    expect(missingHiddenDisabled).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
        enabled: false,
      },
    });
    expect(setLoginItemSettings).toHaveBeenCalledTimes(1);
    expect(setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: winExec,
      args: [HIDDEN_LAUNCH_ARG],
      enabled: false,
    });
  });

  it("handles Electron 33.4.11 args=[] for already-synced skip and stale --hidden removal", () => {
    const setLoginItemSettings = vi.fn();
    // Enabled with --hidden already synced: launchItems[].args is [], openAtLogin is true -> skip write.
    expect(
      syncLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: true,
        isPackaged: true,
        isE2E: false,
        source: "background-reconcile",
        platform: "win32",
        execPath: winExec,
        getLoginItemSettings: (query) => {
          expect(query).toEqual({ path: winExec, args: [HIDDEN_LAUNCH_ARG] });
          return {
            openAtLogin: true,
            executableWillLaunchAtLogin: true,
            launchItems: [
              {
                name: "PromptHub",
                path: winExec,
                args: [],
                scope: "user",
                enabled: true,
              },
            ],
          };
        },
        setLoginItemSettings,
      }),
    ).toEqual({
      applied: false,
      skippedReason: "already-synced",
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
      },
    });
    expect(setLoginItemSettings).not.toHaveBeenCalled();

    // Target wants args: [] (no --hidden), but registry still has --hidden -> openAtLogin is false
    // even though launchItems[].args is []. Must rewrite with args: [] instead of falsely skipping.
    expect(
      syncLoginItemSettings({
        enabled: true,
        minimizeOnLaunch: false,
        isPackaged: true,
        isE2E: false,
        source: "background-reconcile",
        platform: "win32",
        execPath: winExec,
        getLoginItemSettings: (query) => {
          expect(query).toEqual({ path: winExec, args: [] });
          return {
            openAtLogin: false,
            executableWillLaunchAtLogin: true,
            launchItems: [
              {
                name: "PromptHub",
                path: winExec,
                args: [],
                scope: "user",
                enabled: true,
              },
            ],
          };
        },
        setLoginItemSettings,
      }),
    ).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [],
      },
    });
    expect(setLoginItemSettings).toHaveBeenCalledTimes(1);
    expect(setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: winExec,
      args: [],
    });

    // Disabled in DB and not registered in OS -> skip.
    setLoginItemSettings.mockClear();
    expect(
      syncLoginItemSettings({
        enabled: false,
        minimizeOnLaunch: true,
        isPackaged: true,
        isE2E: false,
        source: "background-reconcile",
        platform: "win32",
        execPath: winExec,
        getLoginItemSettings: () => ({
          openAtLogin: false,
          executableWillLaunchAtLogin: false,
          launchItems: [],
        }),
        setLoginItemSettings,
      }),
    ).toEqual({
      applied: false,
      skippedReason: "already-synced",
      settings: {
        openAtLogin: false,
        path: winExec,
        args: [],
      },
    });
    expect(setLoginItemSettings).not.toHaveBeenCalled();
  });

  it("preserves enabled:false when toggling minimizeOnLaunch in both directions and re-enables only on explicit launchAtStartup toggle", () => {
    const setLoginItemSettings = vi.fn();
    let storedArgs: string[] = [HIDDEN_LAUNCH_ARG];
    let storedEnabled = false;

    const controller = createStartupLaunchController({
      argv: ["PromptHub.exe"],
      createTray: vi.fn(),
      destroyTray: vi.fn(),
      execPath: winExec,
      getCloseAction: () => "ask",
      getLoginItemSettings: (query) => {
        const expectedArgs = query?.args ?? [];
        const matches =
          expectedArgs.length === storedArgs.length &&
          expectedArgs.every((arg, index) => arg === storedArgs[index]);
        return {
          openAtLogin: matches,
          executableWillLaunchAtLogin: storedEnabled,
          launchItems: [
            {
              name: "PromptHub",
              path: winExec,
              args: [],
              scope: "user",
              enabled: storedEnabled,
            },
          ],
        };
      },
      getMinimizeToTray: () => false,
      isE2E: false,
      isPackaged: true,
      isWindowHidden: () => false,
      platform: "win32",
      setLoginItemSettings: (payload) => {
        setLoginItemSettings(payload);
        storedArgs = [...payload.args];
        if (typeof payload.enabled === "boolean") {
          storedEnabled = payload.enabled;
        }
      },
    });

    // 1) Toggle minimizeOnLaunch OFF (preserveDisabled=true) -> clears --hidden but keeps enabled:false.
    expect(controller.syncAutoLaunch(true, false, true)).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [],
        enabled: false,
      },
    });
    expect(storedEnabled).toBe(false);

    // 2) Toggle minimizeOnLaunch ON (preserveDisabled=true) -> restores --hidden and still keeps enabled:false.
    expect(controller.syncAutoLaunch(true, true, true)).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
        enabled: false,
      },
    });
    expect(storedEnabled).toBe(false);

    // 3) Explicitly toggle launchAtStartup ON (preserveDisabled=false) -> re-enables with enabled:true.
    expect(controller.syncAutoLaunch(true, true, false)).toEqual({
      applied: true,
      settings: {
        openAtLogin: true,
        path: winExec,
        args: [HIDDEN_LAUNCH_ARG],
        enabled: true,
      },
    });
    expect(storedEnabled).toBe(true);
    expect(setLoginItemSettings).toHaveBeenCalledTimes(3);
  });
});

describe("startup visibility matrix (issue #44)", () => {
  it.each([
    {
      label: "manual launch with minimizeOnLaunch=true (or shared default) shows window",
      input: {
        argv: ["PromptHub.exe"],
        isE2E: false,
        minimizeOnLaunch: DEFAULT_MINIMIZE_ON_LAUNCH,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      },
      expected: false,
    },
    {
      label: "manual launch with minimizeOnLaunch=false shows window",
      input: {
        argv: ["PromptHub.exe"],
        isE2E: false,
        minimizeOnLaunch: false,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      },
      expected: false,
    },
    {
      label: "Windows login launch (--hidden) with minimizeOnLaunch=true hides window",
      input: {
        argv: ["PromptHub.exe", HIDDEN_LAUNCH_ARG],
        isE2E: false,
        minimizeOnLaunch: true,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      },
      expected: true,
    },
    {
      label: "Windows stale --hidden launch with minimizeOnLaunch=false shows window",
      input: {
        argv: ["PromptHub.exe", HIDDEN_LAUNCH_ARG],
        isE2E: false,
        minimizeOnLaunch: false,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      },
      expected: false,
    },
    {
      label: "macOS legacy wasOpenedAsHidden with minimizeOnLaunch=true hides window",
      input: {
        argv: ["PromptHub"],
        isE2E: false,
        minimizeOnLaunch: true,
        wasOpenedAsHidden: true,
        wasOpenedAtLogin: false,
      },
      expected: true,
    },
    {
      label: "macOS 13+ wasOpenedAtLogin with minimizeOnLaunch=true hides window",
      input: {
        argv: ["PromptHub"],
        isE2E: false,
        minimizeOnLaunch: true,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: true,
      },
      expected: true,
    },
    {
      label: "macOS wasOpenedAtLogin with minimizeOnLaunch=false shows window",
      input: {
        argv: ["PromptHub"],
        isE2E: false,
        minimizeOnLaunch: false,
        wasOpenedAsHidden: true,
        wasOpenedAtLogin: true,
      },
      expected: false,
    },
    {
      label: "E2E --hidden stays hidden even when minimizeOnLaunch=false",
      input: {
        argv: ["PromptHub", HIDDEN_LAUNCH_ARG],
        isE2E: true,
        minimizeOnLaunch: false,
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      },
      expected: true,
    },
  ])("$label", ({ input, expected }) => {
    expect(shouldHideWindowOnStartup(input)).toBe(expected);
  });

  it("falls back safely when OS login-item query throws", () => {
    const logger = { warn: vi.fn() };
    expect(
      readOsLoginLaunchSignals(() => {
        throw new Error("no login service");
      }, logger),
    ).toEqual({
      wasOpenedAsHidden: false,
      wasOpenedAtLogin: false,
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("tray lifecycle coordination and IPC receipt (issue #44)", () => {
  it("keeps tray alive when Windows closeAction is minimize, window is hidden, or auto-launch minimize is active", () => {
    expect(
      shouldKeepTrayAlive({
        platform: "win32",
        minimizeToTray: false,
        closeAction: "minimize",
        launchAtStartup: false,
        minimizeOnLaunch: false,
        windowHidden: false,
      }),
    ).toBe(true);

    expect(
      shouldKeepTrayAlive({
        platform: "darwin",
        minimizeToTray: false,
        closeAction: "ask",
        launchAtStartup: false,
        minimizeOnLaunch: false,
        windowHidden: true,
      }),
    ).toBe(true);

    expect(
      shouldKeepTrayAlive({
        platform: "win32",
        minimizeToTray: false,
        closeAction: "exit",
        launchAtStartup: true,
        minimizeOnLaunch: true,
        windowHidden: false,
      }),
    ).toBe(true);

    expect(
      shouldKeepTrayAlive({
        platform: "win32",
        minimizeToTray: false,
        closeAction: "exit",
        launchAtStartup: false,
        minimizeOnLaunch: false,
        windowHidden: false,
      }),
    ).toBe(false);
  });

  it("syncs OS login item on cold start and preserves tray while Windows close-to-tray is active", () => {
    const createTray = vi.fn();
    const destroyTray = vi.fn();
    const setLoginItemSettings = vi.fn();
    let closeAction: CloseAction = "minimize";
    let minimizeToTray = false;

    const controller = createStartupLaunchController({
      argv: ["PromptHub.exe", HIDDEN_LAUNCH_ARG],
      createTray,
      destroyTray,
      execPath: "C:\\PromptHub\\PromptHub.exe",
      getCloseAction: () => closeAction,
      getLoginItemSettings: () => ({
        wasOpenedAsHidden: false,
        wasOpenedAtLogin: false,
      }),
      getMinimizeToTray: () => minimizeToTray,
      isE2E: false,
      isPackaged: true,
      isWindowHidden: () => false,
      platform: "win32",
      setLoginItemSettings,
    });

    const coldSync = controller.reconcileAutoLaunchOnStartup(true, true);
    expect(coldSync.applied).toBe(true);
    expect(setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      path: "C:\\PromptHub\\PromptHub.exe",
      args: [HIDDEN_LAUNCH_ARG],
    });
    expect(createTray).toHaveBeenCalledTimes(1);
    expect(controller.shouldHideOnReadyToShow(true)).toBe(true);

    // Turning off minimizeOnLaunch must NOT destroy the tray needed by closeAction=minimize.
    minimizeToTray = false;
    controller.syncAutoLaunch(false, false);
    expect(destroyTray).not.toHaveBeenCalled();

    closeAction = "exit";
    controller.refreshTray();
    expect(destroyTray).toHaveBeenCalledTimes(1);
  });

  it("registers app:setAutoLaunch as an invoke handler returning sync receipts", () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    ipcHandleMock.mockReset();
    ipcOnMock.mockReset();
    ipcHandleMock.mockImplementation(
      (channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      },
    );

    const onAutoLaunch = vi.fn().mockReturnValue({ applied: true });
    registerWindowControlIPC({
      emitVisibility: vi.fn(),
      getWindow: () => null,
      onAutoLaunch,
      onCloseAction: vi.fn(),
      onCloseDialogCancel: vi.fn(),
      onCloseDialogResult: vi.fn(),
      onDebugMode: vi.fn(),
      onMinimizeToTray: vi.fn(),
      scheduleRelaunch: vi.fn(),
    });

    const handler = handlers.get("app:setAutoLaunch");
    expect(handler).toBeTypeOf("function");
    expect(handler?.({}, true, true)).toEqual({ applied: true });
    expect(onAutoLaunch).toHaveBeenCalledWith(true, true, false);

    expect(handler?.({}, true, undefined)).toEqual({ applied: true });
    expect(onAutoLaunch).toHaveBeenLastCalledWith(true, false, false);

    expect(handler?.({}, true, false, { preserveDisabled: true })).toEqual({
      applied: true,
    });
    expect(onAutoLaunch).toHaveBeenLastCalledWith(true, false, true);

    onAutoLaunch.mockClear();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(handler?.({}, "not-a-boolean", true)).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, "no")).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, null)).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, 1)).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, true, null)).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, true, [])).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(handler?.({}, true, true, { preserveDisabled: "yes" })).toEqual({
        applied: false,
        skippedReason: "invalid-input",
      });
      expect(onAutoLaunch).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
