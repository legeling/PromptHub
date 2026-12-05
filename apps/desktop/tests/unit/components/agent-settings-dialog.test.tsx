import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedAgentSummary, Settings } from "@prompthub/shared/types";
import { AgentSettingsDialog } from "../../../src/renderer/components/agent/AgentSettingsDialog";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";

const loadRulesFilesMock = vi.fn().mockResolvedValue(undefined);
const refreshAgentsMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../../../src/renderer/stores/rules.store", () => {
  return {
    useRulesStore: {
      getState: () => {
        return {
          loadFiles: loadRulesFilesMock,
        };
      },
    },
  };
});

vi.mock("../../../src/renderer/stores/agent.store", () => {
  return {
    useAgentStore: {
      getState: () => {
        return {
          hasLoaded: false,
          refresh: refreshAgentsMock,
          applyIdentityPreferences: vi.fn(),
        };
      },
    },
  };
});

const INITIAL_CLAUDE_ROOT = "~/.claude";
const UPDATED_CLAUDE_ROOT = "/tmp/claude-durable-root";
const RETRY_CLAUDE_ROOT = "/tmp/claude-retry-root";
const INITIAL_CUSTOM_ROOT = "/tmp/custom-agent-initial";
const UPDATED_CUSTOM_ROOT = "/tmp/custom-agent-updated";
const PERSISTENCE_FAILURE_MESSAGE = "Failed to write settings to SQLite";

const SUPPORTED_CAPABILITY = {
  status: "supported",
} as const;

const CLAUDE_AGENT: ManagedAgentSummary = {
  id: "claude",
  name: "Claude Code",
  icon: "claude",
  isCustom: false,
  isConfigured: true,
  isDetected: true,
  isPinned: false,
  status: "installed",
  paths: {
    root: INITIAL_CLAUDE_ROOT,
    skills: "~/.claude/skills",
    rules: "~/.claude/CLAUDE.md",
    mcp: "~/.claude/settings.json",
    configFiles: [],
    configFileRelativePaths: [],
  },
  capabilities: {
    overview: SUPPORTED_CAPABILITY,
    provider: SUPPORTED_CAPABILITY,
    appearance: SUPPORTED_CAPABILITY,
    assets: SUPPORTED_CAPABILITY,
    configFiles: SUPPORTED_CAPABILITY,
    sessions: SUPPORTED_CAPABILITY,
    usage: SUPPORTED_CAPABILITY,
    maintenance: SUPPORTED_CAPABILITY,
  },
};

interface DeferredPromise {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * 创建可手动控制决议时机的延迟 Promise，模拟主进程 IPC 异步落盘耗时。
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
let initialStoreSnapshot: ReturnType<typeof useSettingsStore.getState>;

describe("AgentSettingsDialog durable save contract", () => {
  beforeEach(() => {
    originalSettingsBridge = window.api.settings;
    initialStoreSnapshot = useSettingsStore.getState();
    useSettingsStore.setState({
      builtinAgentOverrides: {},
      customAgents: [],
      agentIdentityPreferences: {
        codex: {
          name: "codex",
          icon: "codex",
        },
      },
    });
  });

  afterEach(async () => {
    await vi.dynamicImportSettled();
    window.api.settings = originalSettingsBridge;
    useSettingsStore.setState({
      builtinAgentOverrides: initialStoreSnapshot.builtinAgentOverrides,
      customAgents: initialStoreSnapshot.customAgents,
      agentIdentityPreferences: initialStoreSnapshot.agentIdentityPreferences,
    });
    loadRulesFilesMock.mockClear();
    refreshAgentsMock.mockClear();
    vi.restoreAllMocks();
  });

  it("waits for main-process persistence to resolve before closing the dialog", async () => {
    const pendingPersist = createDeferred();
    let persistedSettings: Partial<Settings> = {
      builtinAgentOverrides: {},
    };
    const settingsSetMock = vi.fn((patch: Partial<Settings>) => {
      return pendingPersist.promise.then(() => {
        persistedSettings = {
          ...persistedSettings,
          ...patch,
        };
      });
    });
    const settingsGetMock = vi.fn(async () => persistedSettings as Settings);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: settingsGetMock,
        set: settingsSetMock,
      },
    };

    const onClose = vi.fn();

    render(
      <ToastProvider>
        <AgentSettingsDialog
          agent={CLAUDE_AGENT}
          isOpen={true}
          onClose={onClose}
        />
      </ToastProvider>,
    );

    const dialog = screen.getByRole("dialog");
    const rootInput = within(dialog).getByRole("textbox", {
      name: /root directory/i,
    });
    fireEvent.change(rootInput, {
      target: {
        value: UPDATED_CLAUDE_ROOT,
      },
    });

    const saveButton = within(dialog).getByRole("button", {
      name: /save/i,
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(1);
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(saveButton).toBeDisabled();
    expect(rootInput).toBeDisabled();
    expect(
      within(dialog).getByRole("button", {
        name: /browse/i,
      }),
    ).toBeDisabled();

    // 连续重复点击保存按钮不会产生重复并发写入。
    fireEvent.click(saveButton);
    expect(settingsSetMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      pendingPersist.resolve();
      await pendingPersist.promise;
    });

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    const readBack = await window.api.settings.get();
    expect(readBack.builtinAgentOverrides?.claude?.rootPath).toBe(
      UPDATED_CLAUDE_ROOT,
    );
  });

  it("keeps the dialog open, shows an error, rolls back store state, and preserves draft on failure", async () => {
    const firstAttempt = createDeferred();
    const secondAttempt = createDeferred();
    const settingsSetMock = vi
      .fn()
      .mockImplementationOnce(() => firstAttempt.promise)
      .mockImplementationOnce(() => secondAttempt.promise);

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

    useSettingsStore.setState({
      builtinAgentOverrides: {
        claude: {
          rootPath: INITIAL_CLAUDE_ROOT,
        },
      },
    });

    const onClose = vi.fn();

    render(
      <ToastProvider>
        <AgentSettingsDialog
          agent={CLAUDE_AGENT}
          isOpen={true}
          onClose={onClose}
        />
      </ToastProvider>,
    );

    const dialog = screen.getByRole("dialog");
    const rootInput = within(dialog).getByRole("textbox", {
      name: /root directory/i,
    });
    fireEvent.change(rootInput, {
      target: {
        value: UPDATED_CLAUDE_ROOT,
      },
    });

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /save/i,
      }),
    );

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      firstAttempt.reject(new Error(PERSISTENCE_FAILURE_MESSAGE));
    });

    const alertBanner = await within(dialog).findByRole("alert");
    expect(alertBanner).toHaveTextContent(PERSISTENCE_FAILURE_MESSAGE);
    expect(onClose).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().builtinAgentOverrides).toEqual({
      claude: {
        rootPath: INITIAL_CLAUDE_ROOT,
      },
    });
    // 失败回滚后，表单草稿仍保留以便用户直接修改并重试。
    expect(rootInput).toHaveValue(UPDATED_CLAUDE_ROOT);

    fireEvent.change(rootInput, {
      target: {
        value: RETRY_CLAUDE_ROOT,
      },
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /save/i,
      }),
    );

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      secondAttempt.resolve();
      await secondAttempt.promise;
    });

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(useSettingsStore.getState().builtinAgentOverrides?.claude?.rootPath).toBe(
      RETRY_CLAUDE_ROOT,
    );
  });

  it("ignores stale save resolution after the user cancels and reopens the dialog", async () => {
    const staleAttempt = createDeferred();
    const settingsSetMock = vi.fn(() => staleAttempt.promise);

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({
          builtinAgentOverrides: {},
        }),
        set: settingsSetMock,
      },
    };

    const onClose = vi.fn();

    const { rerender } = render(
      <ToastProvider>
        <AgentSettingsDialog
          agent={CLAUDE_AGENT}
          isOpen={true}
          onClose={onClose}
        />
      </ToastProvider>,
    );

    const dialog = screen.getByRole("dialog");
    const rootInput = within(dialog).getByRole("textbox", {
      name: /root directory/i,
    });
    fireEvent.change(rootInput, {
      target: {
        value: UPDATED_CLAUDE_ROOT,
      },
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /save/i,
      }),
    );

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /cancel/i,
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <ToastProvider>
        <AgentSettingsDialog
          agent={CLAUDE_AGENT}
          isOpen={false}
          onClose={onClose}
        />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <AgentSettingsDialog
          agent={CLAUDE_AGENT}
          isOpen={true}
          onClose={onClose}
        />
      </ToastProvider>,
    );

    await act(async () => {
      staleAttempt.resolve();
      await staleAttempt.promise;
    });

    // 已取消的旧保存请求晚到决议时，绝不误关闭重新打开的新对话框。
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("keeps custom Agent dialog open and rolls back customAgents on persistence error", async () => {
    const failedWrite = createDeferred();
    const settingsSetMock = vi.fn(() => failedWrite.promise);
    const customAgentSummary: ManagedAgentSummary = {
      ...CLAUDE_AGENT,
      id: "agent-team",
      name: "Team Agent",
      isCustom: true,
      paths: {
        root: INITIAL_CUSTOM_ROOT,
        skills: `${INITIAL_CUSTOM_ROOT}/skills`,
        rules: `${INITIAL_CUSTOM_ROOT}/AGENTS.md`,
        mcp: `${INITIAL_CUSTOM_ROOT}/mcp.json`,
        configFiles: [],
        configFileRelativePaths: [],
      },
    };

    window.api = {
      ...window.api,
      settings: {
        ...window.api.settings,
        get: vi.fn().mockResolvedValue({
          customAgents: [
            {
              id: "agent-team",
              name: "Team Agent",
              rootPath: INITIAL_CUSTOM_ROOT,
              enabled: true,
            },
          ],
        }),
        set: settingsSetMock,
      },
    };

    useSettingsStore.setState({
      customAgents: [
        {
          id: "agent-team",
          name: "Team Agent",
          rootPath: INITIAL_CUSTOM_ROOT,
          enabled: true,
        },
      ],
    });

    const onClose = vi.fn();

    render(
      <ToastProvider>
        <AgentSettingsDialog
          agent={customAgentSummary}
          isOpen={true}
          onClose={onClose}
        />
      </ToastProvider>,
    );

    const dialog = screen.getByRole("dialog");
    const rootInput = within(dialog).getByRole("textbox", {
      name: /root directory/i,
    });
    fireEvent.change(rootInput, {
      target: {
        value: UPDATED_CUSTOM_ROOT,
      },
    });
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /save/i,
      }),
    );

    await waitFor(() => {
      expect(settingsSetMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      failedWrite.reject(new Error(PERSISTENCE_FAILURE_MESSAGE));
    });

    const alertBanner = await within(dialog).findByRole("alert");
    expect(alertBanner).toHaveTextContent(PERSISTENCE_FAILURE_MESSAGE);
    expect(onClose).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().customAgents).toEqual([
      {
        id: "agent-team",
        name: "Team Agent",
        rootPath: INITIAL_CUSTOM_ROOT,
        enabled: true,
      },
    ]);
    expect(rootInput).toHaveValue(UPDATED_CUSTOM_ROOT);
  });

  it("discards stale folder picker results after the dialog is cancelled and reopened", async () => {
    let resolveFolderPicker!: (selected: string | null) => void;
    const selectFolderMock = vi.fn(() => {
      return new Promise<string | null>((resolve) => {
        resolveFolderPicker = resolve;
      });
    });
    const originalElectron = window.electron;
    window.electron = {
      ...originalElectron,
      selectFolder: selectFolderMock,
    };

    const onClose = vi.fn();

    try {
      const { rerender } = render(
        <ToastProvider>
          <AgentSettingsDialog
            agent={CLAUDE_AGENT}
            isOpen={true}
            onClose={onClose}
          />
        </ToastProvider>,
      );

      const dialog = screen.getByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: /browse/i,
        }),
      );
      expect(selectFolderMock).toHaveBeenCalledTimes(1);

      fireEvent.click(
        within(dialog).getByRole("button", {
          name: /cancel/i,
        }),
      );
      rerender(
        <ToastProvider>
          <AgentSettingsDialog
            agent={CLAUDE_AGENT}
            isOpen={false}
            onClose={onClose}
          />
        </ToastProvider>,
      );
      rerender(
        <ToastProvider>
          <AgentSettingsDialog
            agent={CLAUDE_AGENT}
            isOpen={true}
            onClose={onClose}
          />
        </ToastProvider>,
      );

      await act(async () => {
        resolveFolderPicker(UPDATED_CLAUDE_ROOT);
        await Promise.resolve();
      });

      const reopenedDialog = screen.getByRole("dialog");
      const reopenedRootInput = within(reopenedDialog).getByRole("textbox", {
        name: /root directory/i,
      });
      expect(reopenedRootInput).toHaveValue(INITIAL_CLAUDE_ROOT);
    } finally {
      window.electron = originalElectron;
    }
  });
});
