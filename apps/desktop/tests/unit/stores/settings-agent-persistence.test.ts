import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants";
import type { Settings } from "@prompthub/shared/types";
import { closeDatabase, initDatabase } from "@prompthub/db";

const TEMP_DIR_PREFIX = "prompthub-agent-settings-ipc-";
const INITIAL_CLAUDE_ROOT = "/tmp/claude-initial";
const FIRST_CLAUDE_ROOT = "/tmp/claude-first";
const SECOND_CLAUDE_ROOT = "/tmp/claude-second";
const THIRD_CLAUDE_ROOT = "/tmp/claude-third";
const INITIAL_CUSTOM_ROOT = "/tmp/custom-initial";
const UPDATED_CUSTOM_ROOT = "/tmp/custom-updated";
const INVALID_SKILLS_RELATIVE_PATH = "../escape";
const INITIAL_UPDATED_AT = "2026-01-01T00:00:00.000Z";
const FIRST_COMMIT_TIMESTAMP_MS = Date.parse("2026-01-01T00:01:00.000Z");
const SECOND_COMMIT_TIMESTAMP_MS = Date.parse("2026-01-01T00:02:00.000Z");
const SECOND_COMMIT_TIMESTAMP_ISO = "2026-01-01T00:02:00.000Z";
const DISK_WRITE_ERROR_MESSAGE = "Simulated SQLite disk write failure";
const FIRST_WRITE_ERROR_MESSAGE = "Simulated stale write failure";
const SECOND_WRITE_ERROR_MESSAGE = "Simulated second write failure";
const THIRD_WRITE_ERROR_MESSAGE = "Simulated third write failure";

const changeLanguageMock = vi.fn();

vi.mock("../../../src/renderer/i18n", () => {
  return {
    __esModule: true,
    default: {
      language: "en",
    },
    changeLanguage: changeLanguageMock,
  };
});

interface DeferredPromise {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * 创建可手动控制决议时机的延迟 Promise，用于验证并发提交顺序与等待边界。
 *
 * @returns {DeferredPromise} 包含 Promise 与 resolve/reject 触发器的对象
 * @throws {Error} 本函数不主动抛出异常
 */
function createDeferred(): DeferredPromise {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  return {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  };
}

let originalSettingsBridge: typeof window.api.settings;

describe("durable Agent root settings persistence", () => {
  beforeEach(() => {
    originalSettingsBridge = window.api.settings;
    window.api.settings = {
      ...originalSettingsBridge,
    };
    Reflect.deleteProperty(window.api.settings, "rendererPersistence");
    changeLanguageMock.mockReset();
    localStorage.clear();
  });

  afterEach(() => {
    window.api.settings = originalSettingsBridge;
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("awaits main-process persistence and rolls back memory state on write failure", async () => {
    vi.resetModules();
    const pendingWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);
    const loadFilesMock = vi.fn().mockResolvedValue(undefined);

    vi.doMock("../../../src/renderer/stores/rules.store", () => {
      return {
        useRulesStore: {
          getState: () => {
            return {
              loadFiles: loadFilesMock,
            };
          },
        },
      };
    });

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({
          builtinAgentOverrides: {
            claude: {
              rootPath: INITIAL_CLAUDE_ROOT,
            },
          },
        }),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock.mockImplementationOnce(() => pendingWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });
    const baselineTimestamp = useSettingsStore.getState().settingsUpdatedAt;

    const writePromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });

    expect(writePromise).toBeInstanceOf(Promise);
    expect(loadFilesMock).not.toHaveBeenCalled();

    pendingWrite.reject(new Error(DISK_WRITE_ERROR_MESSAGE));

    await expect(writePromise).rejects.toThrow(DISK_WRITE_ERROR_MESSAGE);
    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: INITIAL_CLAUDE_ROOT,
      },
    });
    expect(useSettingsStore.getState().settingsUpdatedAt).toBe(
      baselineTimestamp,
    );
    expect(loadFilesMock).not.toHaveBeenCalled();
  });

  it("atomically commits and rolls back Codex override and identity preferences together", async () => {
    vi.resetModules();
    const pendingWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock.mockImplementationOnce(() => pendingWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {},
      agentIdentityPreferences: {
        codex: {
          name: "codex",
          icon: "codex",
        },
      },
    });

    const writePromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride(
        "codex",
        {
          rootPath: FIRST_CLAUDE_ROOT,
        },
        {
          codexIdentity: {
            name: "chatgpt",
            icon: "chatgpt",
          },
        },
      );

    expect(settingsSetMock).toHaveBeenCalledTimes(1);
    expect(settingsSetMock).toHaveBeenCalledWith({
      builtinAgentOverrides: {
        codex: {
          rootPath: FIRST_CLAUDE_ROOT,
        },
      },
      agentIdentityPreferences: {
        codex: {
          name: "chatgpt",
          icon: "chatgpt",
        },
      },
    });

    pendingWrite.reject(new Error(DISK_WRITE_ERROR_MESSAGE));

    await expect(writePromise).rejects.toThrow(DISK_WRITE_ERROR_MESSAGE);
    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({});
    expect(useSettingsStore.getState().agentIdentityPreferences).toEqual({
      codex: {
        name: "codex",
        icon: "codex",
      },
    });
  });

  it("prevents stale concurrent saves from clobbering newer confirmed state", async () => {
    vi.resetModules();
    const firstWrite = createDeferred();
    const secondWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const firstPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });
    const secondPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: SECOND_CLAUDE_ROOT,
      });

    secondWrite.resolve();
    await secondPromise;

    firstWrite.reject(new Error(FIRST_WRITE_ERROR_MESSAGE));
    await expect(firstPromise).rejects.toThrow(FIRST_WRITE_ERROR_MESSAGE);

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: SECOND_CLAUDE_ROOT,
      },
    });
  });

  it("rolls back a failing second save to the first confirmed persisted snapshot", async () => {
    vi.resetModules();
    const firstWrite = createDeferred();
    const secondWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const firstPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });
    const secondPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: SECOND_CLAUDE_ROOT,
      });

    firstWrite.resolve();
    await firstPromise;

    secondWrite.reject(new Error(SECOND_WRITE_ERROR_MESSAGE));
    await expect(secondPromise).rejects.toThrow(SECOND_WRITE_ERROR_MESSAGE);

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: FIRST_CLAUDE_ROOT,
      },
    });
  });

  it("rolls back custom Agent root mutations when main-process persistence rejects", async () => {
    vi.resetModules();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock.mockRejectedValueOnce(new Error(DISK_WRITE_ERROR_MESSAGE));

    useSettingsStore.setState({
      customAgents: [
        {
          id: "agent-team",
          name: "Team Agent",
          rootPath: INITIAL_CLAUDE_ROOT,
          enabled: true,
        },
      ],
    });

    await expect(
      useSettingsStore.getState().updateCustomAgent("agent-team", {
        rootPath: FIRST_CLAUDE_ROOT,
      }),
    ).rejects.toThrow(DISK_WRITE_ERROR_MESSAGE);

    expect(useSettingsStore.getState().customAgents).toEqual([
      {
        id: "agent-team",
        name: "Team Agent",
        rootPath: INITIAL_CLAUDE_ROOT,
        enabled: true,
      },
    ]);
  });

  const crossFieldCompletionOrders: Array<{
    label: string;
    firstField: "custom" | "builtin";
    customOutcome: "resolve" | "reject";
    builtinOutcome: "resolve" | "reject";
  }> = [
    {
      label: "custom resolves first, builtin rejects second",
      firstField: "custom",
      customOutcome: "resolve",
      builtinOutcome: "reject",
    },
    {
      label: "custom rejects first, builtin resolves second",
      firstField: "custom",
      customOutcome: "reject",
      builtinOutcome: "resolve",
    },
    {
      label: "builtin resolves first, custom rejects second",
      firstField: "builtin",
      customOutcome: "reject",
      builtinOutcome: "resolve",
    },
    {
      label: "builtin rejects first, custom resolves second",
      firstField: "builtin",
      customOutcome: "resolve",
      builtinOutcome: "reject",
    },
  ];

  for (const scenario of crossFieldCompletionOrders) {
    it(`isolates cross-field concurrent rollback when ${scenario.label}`, async () => {
      vi.resetModules();
      const customWrite = createDeferred();
      const builtinWrite = createDeferred();
      const settingsSetMock = vi.fn().mockResolvedValue(undefined);

      window.api = {
        ...window.api,
        settings: {
          ...window.api.settings,
          get: vi.fn().mockResolvedValue({}),
          set: settingsSetMock,
        },
      };

      const { useSettingsStore } = await import(
        "../../../src/renderer/stores/settings.store"
      );
      await Promise.resolve();
      settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
      settingsSetMock
        .mockImplementationOnce(() => customWrite.promise)
        .mockImplementationOnce(() => builtinWrite.promise);

      useSettingsStore.setState({
        customAgents: [
          {
            id: "agent-team",
            name: "Team Agent",
            rootPath: INITIAL_CUSTOM_ROOT,
            enabled: true,
          },
        ],
        builtinAgentOverrides: {
          claude: {
            rootPath: INITIAL_CLAUDE_ROOT,
          },
        },
      });

      const customPromise = useSettingsStore
        .getState()
        .updateCustomAgent("agent-team", {
          rootPath: UPDATED_CUSTOM_ROOT,
        });
      const builtinPromise = useSettingsStore
        .getState()
        .updateBuiltinAgentOverride("claude", {
          rootPath: FIRST_CLAUDE_ROOT,
        });

      const settleCustom = async () => {
        if (scenario.customOutcome === "resolve") {
          customWrite.resolve();
          await customPromise;
          return;
        }

        customWrite.reject(new Error(FIRST_WRITE_ERROR_MESSAGE));
        await expect(customPromise).rejects.toThrow(FIRST_WRITE_ERROR_MESSAGE);
      };

      const settleBuiltin = async () => {
        if (scenario.builtinOutcome === "resolve") {
          builtinWrite.resolve();
          await builtinPromise;
          return;
        }

        builtinWrite.reject(new Error(SECOND_WRITE_ERROR_MESSAGE));
        await expect(builtinPromise).rejects.toThrow(
          SECOND_WRITE_ERROR_MESSAGE,
        );
      };

      if (scenario.firstField === "custom") {
        await settleCustom();
        await settleBuiltin();
      } else {
        await settleBuiltin();
        await settleCustom();
      }

      let expectedCustomRoot = INITIAL_CUSTOM_ROOT;
      if (scenario.customOutcome === "resolve") {
        expectedCustomRoot = UPDATED_CUSTOM_ROOT;
      }

      let expectedBuiltinRoot = INITIAL_CLAUDE_ROOT;
      if (scenario.builtinOutcome === "resolve") {
        expectedBuiltinRoot = FIRST_CLAUDE_ROOT;
      }

      expect(useSettingsStore.getState().customAgents).toEqual([
        {
          id: "agent-team",
          name: "Team Agent",
          rootPath: expectedCustomRoot,
          enabled: true,
        },
      ]);
      expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
        claude: {
          rootPath: expectedBuiltinRoot,
        },
      });
    });
  }

  it("retains the confirmed baseline for a failing third save while a stale first save is still in flight", async () => {
    vi.resetModules();
    const firstWrite = createDeferred();
    const secondWrite = createDeferred();
    const thirdWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise)
      .mockImplementationOnce(() => thirdWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const firstPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });
    const secondPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: SECOND_CLAUDE_ROOT,
      });

    // 第 2 笔先于第 1 笔成功落盘；因第 1 笔仍在途，基线必须推进到第 2 笔且不能提前清空。
    secondWrite.resolve();
    await secondPromise;

    const thirdPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: THIRD_CLAUDE_ROOT,
      });

    thirdWrite.reject(new Error(THIRD_WRITE_ERROR_MESSAGE));
    await expect(thirdPromise).rejects.toThrow(THIRD_WRITE_ERROR_MESSAGE);

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: SECOND_CLAUDE_ROOT,
      },
    });

    // 迟到的第 1 笔即便最终成功，也不得把内存态或基线倒退回第 1 笔旧值。
    firstWrite.resolve();
    await firstPromise;

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: SECOND_CLAUDE_ROOT,
      },
    });
  });

  it("reapplies surviving write A when newer concurrent write B fails first on the same field", async () => {
    vi.resetModules();
    const firstWrite = createDeferred();
    const secondWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);
    const loadFilesMock = vi.fn().mockResolvedValue(undefined);

    vi.doMock("../../../src/renderer/stores/rules.store", () => {
      return {
        useRulesStore: {
          getState: () => {
            return {
              loadFiles: loadFilesMock,
            };
          },
        },
      };
    });

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const firstPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });
    const secondPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: SECOND_CLAUDE_ROOT,
      });

    secondWrite.reject(new Error(SECOND_WRITE_ERROR_MESSAGE));
    await expect(secondPromise).rejects.toThrow(SECOND_WRITE_ERROR_MESSAGE);
    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: INITIAL_CLAUDE_ROOT,
      },
    });

    firstWrite.resolve();
    await firstPromise;
    await vi.dynamicImportSettled();

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: FIRST_CLAUDE_ROOT,
      },
    });
    expect(loadFilesMock).toHaveBeenCalledWith({
      force: true,
    });
  });

  it("reapplies surviving write A after newer writes C and B both fail on the same field", async () => {
    vi.resetModules();
    const firstWrite = createDeferred();
    const secondWrite = createDeferred();
    const thirdWrite = createDeferred();
    const settingsSetMock = vi.fn().mockResolvedValue(undefined);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({}),
        set: settingsSetMock,
      },
    };

    const { useSettingsStore } = await import(
      "../../../src/renderer/stores/settings.store"
    );
    await Promise.resolve();
    settingsSetMock.mockReset();
    settingsSetMock.mockResolvedValue(undefined);
    settingsSetMock
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise)
      .mockImplementationOnce(() => thirdWrite.promise);

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const firstPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: FIRST_CLAUDE_ROOT,
      });
    const secondPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: SECOND_CLAUDE_ROOT,
      });
    const thirdPromise = useSettingsStore
      .getState()
      .updateBuiltinAgentOverride("claude", {
        rootPath: THIRD_CLAUDE_ROOT,
      });

    thirdWrite.reject(new Error(THIRD_WRITE_ERROR_MESSAGE));
    await expect(thirdPromise).rejects.toThrow(THIRD_WRITE_ERROR_MESSAGE);

    secondWrite.reject(new Error(SECOND_WRITE_ERROR_MESSAGE));
    await expect(secondPromise).rejects.toThrow(SECOND_WRITE_ERROR_MESSAGE);

    firstWrite.resolve();
    await firstPromise;

    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: FIRST_CLAUDE_ROOT,
      },
    });
  });

  const monotonicTimestampOrders: Array<{
    label: string;
    settleCustomFirst: boolean;
  }> = [
    {
      label: "custom fails first, builtin succeeds second",
      settleCustomFirst: true,
    },
    {
      label: "builtin succeeds first, custom fails second",
      settleCustomFirst: false,
    },
  ];

  for (const order of monotonicTimestampOrders) {
    it(`keeps global settingsUpdatedAt monotonic when ${order.label}`, async () => {
      vi.useFakeTimers();

      try {
        vi.resetModules();
        const customWrite = createDeferred();
        const builtinWrite = createDeferred();
        const settingsSetMock = vi.fn().mockResolvedValue(undefined);

        window.api = {
          ...window.api,
          settings: {
            ...window.api.settings,
            get: vi.fn().mockResolvedValue({}),
            set: settingsSetMock,
          },
        };

        const { useSettingsStore } = await import(
          "../../../src/renderer/stores/settings.store"
        );
        await Promise.resolve();
        settingsSetMock.mockReset();
        settingsSetMock.mockResolvedValue(undefined);
        settingsSetMock
          .mockImplementationOnce(() => customWrite.promise)
          .mockImplementationOnce(() => builtinWrite.promise);

        useSettingsStore.setState({
          customAgents: [
            {
              id: "agent-team",
              name: "Team Agent",
              rootPath: INITIAL_CUSTOM_ROOT,
              enabled: true,
            },
          ],
          builtinAgentOverrides: {
            claude: {
              rootPath: INITIAL_CLAUDE_ROOT,
            },
          },
          settingsUpdatedAt: INITIAL_UPDATED_AT,
        });

        vi.setSystemTime(FIRST_COMMIT_TIMESTAMP_MS);
        const customPromise = useSettingsStore
          .getState()
          .updateCustomAgent("agent-team", {
            rootPath: UPDATED_CUSTOM_ROOT,
          });

        vi.setSystemTime(SECOND_COMMIT_TIMESTAMP_MS);
        const builtinPromise = useSettingsStore
          .getState()
          .updateBuiltinAgentOverride("claude", {
            rootPath: FIRST_CLAUDE_ROOT,
          });

        if (order.settleCustomFirst) {
          customWrite.reject(new Error(FIRST_WRITE_ERROR_MESSAGE));
          await expect(customPromise).rejects.toThrow(
            FIRST_WRITE_ERROR_MESSAGE,
          );

          builtinWrite.resolve();
          await builtinPromise;
        } else {
          builtinWrite.resolve();
          await builtinPromise;

          customWrite.reject(new Error(FIRST_WRITE_ERROR_MESSAGE));
          await expect(customPromise).rejects.toThrow(
            FIRST_WRITE_ERROR_MESSAGE,
          );
        }

        expect(useSettingsStore.getState().customAgents).toEqual([
          {
            id: "agent-team",
            name: "Team Agent",
            rootPath: INITIAL_CUSTOM_ROOT,
            enabled: true,
          },
        ]);
        expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
          claude: {
            rootPath: FIRST_CLAUDE_ROOT,
          },
        });
        expect(useSettingsStore.getState().settingsUpdatedAt).toBe(
          SECOND_COMMIT_TIMESTAMP_ISO,
        );
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("persists valid overrides and rejects invalid paths through real main-process settings IPC", async () => {
    vi.resetModules();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
    const database = initDatabase(path.join(tempDir, "prompthub.sqlite"));

    const ipcHandlers = new Map<
      string,
      (_event: unknown, ...args: unknown[]) => Promise<unknown>
    >();

    vi.doMock("electron", () => {
      return {
        ipcMain: {
          handle: vi.fn(
            (
              channel: string,
              handler: (_event: unknown, ...args: unknown[]) => Promise<unknown>,
            ) => {
              ipcHandlers.set(channel, handler);
            },
          ),
        },
        safeStorage: {
          isEncryptionAvailable: () => false,
          encryptString: (value: string) => Buffer.from(value, "utf8"),
          decryptString: (value: Buffer) => value.toString("utf8"),
        },
      };
    });

    vi.doMock("../../../src/main/services/network-proxy", () => {
      return {
        applyNetworkProxySettings: vi.fn().mockResolvedValue(undefined),
      };
    });

    try {
      const { createRendererPersistenceStore } = await import("@prompthub/core");
      const { registerSettingsIPC } = await import(
        "../../../src/main/ipc/settings.ipc"
      );

      const persistenceStore = createRendererPersistenceStore({
        database,
        rootPath: tempDir,
        encryption: {
          isEncryptionAvailable: () => false,
          encryptString: (value: string) => Buffer.from(value, "utf8"),
          decryptString: (value: Buffer) => value.toString("utf8"),
        },
      });

      registerSettingsIPC(database, {
        rendererPersistence: persistenceStore,
      });

      const getHandler = ipcHandlers.get(IPC_CHANNELS.SETTINGS_GET);
      const setHandler = ipcHandlers.get(IPC_CHANNELS.SETTINGS_SET);
      expect(getHandler).toBeDefined();
      expect(setHandler).toBeDefined();

      await setHandler!(null, {
        builtinAgentOverrides: {
          claude: {
            rootPath: FIRST_CLAUDE_ROOT,
          },
        },
      } satisfies Partial<Settings>);

      const savedSnapshot = (await getHandler!(null)) as Settings;
      expect(savedSnapshot.builtinAgentOverrides).toEqual({
        claude: {
          rootPath: FIRST_CLAUDE_ROOT,
        },
      });

      await expect(
        setHandler!(null, {
          builtinAgentOverrides: {
            claude: {
              rootPath: SECOND_CLAUDE_ROOT,
              skillsRelativePath: INVALID_SKILLS_RELATIVE_PATH,
            },
          },
        } satisfies Partial<Settings>),
      ).rejects.toThrow(/skillsRelativePath|relative/i);

      const unchangedSnapshot = (await getHandler!(null)) as Settings;
      expect(unchangedSnapshot.builtinAgentOverrides).toEqual({
        claude: {
          rootPath: FIRST_CLAUDE_ROOT,
        },
      });
    } finally {
      closeDatabase();
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
      });
    }
  });
});
