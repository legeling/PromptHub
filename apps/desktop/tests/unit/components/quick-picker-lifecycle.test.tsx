import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import appI18n, { changeLanguage, i18nReady } from "../../../src/renderer/i18n";
import { loadPromptVariableCache } from "../../../src/renderer/services/prompt-variable-cache";
import { QuickPickerApp } from "../../../src/renderer/components/quick-picker/QuickPickerApp";
import { useQuickPickerController } from "../../../src/renderer/components/quick-picker/useQuickPickerController";
import { installWindowMocks } from "../../helpers/window";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePrompt(overrides: Partial<Prompt> & { id: string }): Prompt {
  return {
    id: overrides.id,
    title: overrides.title ?? overrides.id,
    description: overrides.description ?? "",
    userPrompt: overrides.userPrompt ?? "QA_BODY",
    systemPrompt: overrides.systemPrompt,
    tags: overrides.tags ?? [],
    folderId: overrides.folderId,
    variables: overrides.variables ?? [],
    notes: overrides.notes,
    isFavorite: overrides.isFavorite ?? false,
    isPinned: overrides.isPinned ?? false,
    usageCount: overrides.usageCount ?? 0,
    version: overrides.version ?? 1,
    currentVersion: overrides.currentVersion ?? 1,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00.000Z",
    promptType: overrides.promptType ?? "text",
  };
}

function toSummary(prompt: Prompt): PromptSummary {
  return {
    id: prompt.id,
    title: prompt.title,
    description: prompt.description,
    tags: prompt.tags,
    folderId: prompt.folderId,
    isFavorite: prompt.isFavorite,
    isPinned: prompt.isPinned,
    usageCount: prompt.usageCount,
    version: prompt.version,
    currentVersion: prompt.currentVersion,
    createdAt: prompt.createdAt,
    updatedAt: prompt.updatedAt,
    promptType: prompt.promptType,
  };
}

describe("QuickPickerApp real i18n lifecycle, refreshMetadata revocation & focused local shortcut", () => {
  let writeTextMock: ReturnType<typeof vi.fn>;
  let readClipboardMock: ReturnType<typeof vi.fn>;
  let hideMock: ReturnType<typeof vi.fn>;
  let incrementUsageMock: ReturnType<typeof vi.fn>;
  let getAllMetaMock: ReturnType<typeof vi.fn>;
  let getAllFoldersMock: ReturnType<typeof vi.fn>;
  let getPromptMock: ReturnType<typeof vi.fn>;
  let getSettingsMock: ReturnType<typeof vi.fn>;
  let getShortcutsMock: ReturnType<typeof vi.fn>;
  let shownCallback: (() => void) | null;
  let hiddenCallback: (() => void) | null;
  let shortcutsUpdatedCallback: ((shortcuts: Record<string, string>) => void) | null;

  beforeEach(async () => {
    await i18nReady;
    await changeLanguage("en");
    localStorage.clear();

    shownCallback = null;
    hiddenCallback = null;
    shortcutsUpdatedCallback = null;
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    readClipboardMock = vi.fn().mockResolvedValue("SYNTHETIC");
    hideMock = vi.fn().mockResolvedValue(true);
    incrementUsageMock = vi.fn().mockResolvedValue(null);
    getAllMetaMock = vi.fn().mockResolvedValue([]);
    getAllFoldersMock = vi.fn().mockResolvedValue([]);
    getPromptMock = vi.fn().mockResolvedValue(null);
    getSettingsMock = vi.fn().mockResolvedValue({});
    getShortcutsMock = vi.fn().mockResolvedValue({});

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: writeTextMock,
        readText: vi.fn().mockResolvedValue(""),
      },
    });

    installWindowMocks({
      api: {
        prompt: {
          getAllMeta: getAllMetaMock,
          get: getPromptMock,
          searchIds: vi.fn().mockResolvedValue([]),
          incrementUsage: incrementUsageMock,
        },
        folder: {
          getAll: getAllFoldersMock,
        },
        settings: {
          get: getSettingsMock,
        },
      },
      electron: {
        readClipboardText: readClipboardMock,
        getShortcuts: getShortcutsMock,
        onShortcutsUpdated: vi.fn(
          (callback: (shortcuts: Record<string, string>) => void) => {
            shortcutsUpdatedCallback = callback;
            return () => {
              shortcutsUpdatedCallback = null;
            };
          },
        ),
        quickPicker: {
          toggle: vi.fn().mockResolvedValue(true),
          hide: hideMock,
          openInMain: vi.fn().mockResolvedValue(true),
          onShown: vi.fn((callback: () => void) => {
            shownCallback = callback;
            return () => {
              shownCallback = null;
            };
          }),
          onHidden: vi.fn((callback: () => void) => {
            hiddenCallback = callback;
            return () => {
              hiddenCallback = null;
            };
          }),
        },
      },
    });
  });

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    await changeLanguage("en");
  });

  it.each(["localStorage", "remoteSameEn", "remoteDefaultZh"] as const)(
    "queries settings and metadata exactly once on mount without languageChanged loop (%s)",
    async (mode) => {
      const prompt = makePrompt({ id: "p-lang", title: "QA_TITLE", userPrompt: "QA_BODY" });
      getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
      getAllFoldersMock.mockResolvedValue([]);
      getPromptMock.mockResolvedValue(prompt);

      if (mode === "localStorage") {
        localStorage.setItem(
          "prompthub-settings",
          JSON.stringify({ state: { language: "en" } }),
        );
        getSettingsMock.mockResolvedValue({});
      } else if (mode === "remoteSameEn") {
        getSettingsMock.mockResolvedValue({ language: "en" });
      } else {
        getSettingsMock.mockResolvedValue({ language: "zh" });
      }

      let languageChanges = 0;
      const onLanguageChanged = () => {
        languageChanges += 1;
      };
      appI18n.on("languageChanged", onLanguageChanged);

      try {
        await act(async () => {
          render(
            <I18nextProvider i18n={appI18n}>
              <QuickPickerApp />
            </I18nextProvider>,
          );
        });

        await screen.findByText("QA_BODY");
        if (mode === "remoteDefaultZh") {
          await waitFor(() => {
            expect(appI18n.language).toBe("zh");
          });
        }
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });

        expect(getSettingsMock).toHaveBeenCalledTimes(1);
        expect(getAllFoldersMock).toHaveBeenCalledTimes(1);
        expect(getAllMetaMock).toHaveBeenCalledTimes(1);

        if (mode === "remoteDefaultZh") {
          expect(languageChanges).toBe(1);
          expect(appI18n.language).toBe("zh");

          // 已处于 zh 时重开：不得再次触发 languageChanged
          await act(async () => {
            shownCallback?.();
            await Promise.resolve();
          });
          await screen.findByText("QA_BODY");
          expect(languageChanges).toBe(1);
        } else {
          expect(languageChanges).toBe(0);
        }
      } finally {
        appI18n.off("languageChanged", onLanguageChanged);
      }
    },
  );

  it("discards late settings responses after hide so hidden component stays empty without new queries", async () => {
    const prompt = makePrompt({ id: "p-hide", title: "QA_TITLE", userPrompt: "QA_BODY" });
    getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
    getAllFoldersMock.mockResolvedValue([]);
    getPromptMock.mockResolvedValue(prompt);

    const lateSettings = createDeferred<Record<string, unknown>>();
    getSettingsMock.mockReturnValueOnce(lateSettings.promise);

    let languageChanges = 0;
    const onLanguageChanged = () => {
      languageChanges += 1;
    };
    appI18n.on("languageChanged", onLanguageChanged);

    try {
      await act(async () => {
        render(
          <I18nextProvider i18n={appI18n}>
            <QuickPickerApp />
          </I18nextProvider>,
        );
      });

      await screen.findByText("QA_BODY");
      expect(getAllFoldersMock).toHaveBeenCalledTimes(1);
      expect(getAllMetaMock).toHaveBeenCalledTimes(1);

      act(() => {
        hiddenCallback?.();
      });
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByText("QA_BODY")).toBeNull();

      await act(async () => {
        lateSettings.resolve({ language: "zh", themeMode: "dark" });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      // 隐藏后迟到设置返回绝不可触发语言切换、新目录查询或正文复活
      expect(languageChanges).toBe(0);
      expect(getSettingsMock).toHaveBeenCalledTimes(1);
      expect(getAllFoldersMock).toHaveBeenCalledTimes(1);
      expect(getAllMetaMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("option")).toBeNull();
      expect(screen.queryByText("QA_BODY")).toBeNull();
    } finally {
      appI18n.off("languageChanged", onLanguageChanged);
    }
  });

  it.each(["private", "hideInAll", "reject"] as const)(
    "synchronously revokes permissions at refreshMetadata() entry before awaiting (%s)",
    async (outcome) => {
      const folder: Folder = {
        id: "f-root",
        name: "Root",
        order: 0,
        isPrivate: false,
        hideInAll: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const prompt = makePrompt({
        id: "row",
        title: "QA_TITLE",
        folderId: "f-root",
        userPrompt: "QA_BODY",
      });

      getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
      getAllFoldersMock.mockResolvedValueOnce([folder]);
      getPromptMock.mockResolvedValue(prompt);

      let latestController: ReturnType<typeof useQuickPickerController> | null =
        null;

      function Harness() {
        const controller = useQuickPickerController();
        latestController = controller;
        return (
          <div>
            <span data-testid="count">{controller.visibleItems.length}</span>
            <span data-testid="title">
              {controller.visibleItems[0]?.title ?? ""}
            </span>
            <span data-testid="body">
              {controller.activeDetail?.userPrompt ?? ""}
            </span>
          </div>
        );
      }

      await act(async () => {
        render(
          <I18nextProvider i18n={appI18n}>
            <Harness />
          </I18nextProvider>,
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId("body")).toHaveTextContent("QA_BODY");
      });

      const pendingFolders = createDeferred<Folder[]>();
      getAllFoldersMock.mockReturnValueOnce(pendingFolders.promise);

      // 即使直接调用 refreshMetadata（未先走 hide/reopen），也必须立刻同步撤权
      act(() => {
        void latestController?.refreshMetadata();
      });

      expect(screen.getByTestId("count")).toHaveTextContent("0");
      expect(screen.getByTestId("title")).toHaveTextContent("");
      expect(screen.getByTestId("body")).toHaveTextContent("");

      fireEvent.keyDown(window, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();

      await act(async () => {
        if (outcome === "private") {
          pendingFolders.resolve([{ ...folder, isPrivate: true }]);
        } else if (outcome === "hideInAll") {
          pendingFolders.resolve([{ ...folder, hideInAll: true }]);
        } else {
          pendingFolders.reject(new Error("folder query failed"));
        }
        await Promise.resolve();
      });

      expect(screen.getByTestId("count")).toHaveTextContent("0");
      fireEvent.keyDown(window, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();
    },
  );

  it.each(["clipboardFirst", "lockFirst"] as const)(
    "aborts in-flight {{CLIPBOARD}} copy when second refreshMetadata() starts, regardless of settlement order (%s)",
    async (order) => {
      const folder: Folder = {
        id: "f-clip",
        name: "ClipFolder",
        order: 0,
        isPrivate: false,
        hideInAll: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const prompt = makePrompt({
        id: "row-clip",
        title: "Clip Prompt",
        folderId: "f-clip",
        userPrompt: "QA [{{CLIPBOARD}}]",
      });

      getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
      getAllFoldersMock.mockResolvedValueOnce([folder]);
      getPromptMock.mockResolvedValue(prompt);

      const pendingClipboard = createDeferred<string>();
      readClipboardMock.mockReturnValueOnce(pendingClipboard.promise);

      let latestController: ReturnType<typeof useQuickPickerController> | null =
        null;

      function Harness() {
        const controller = useQuickPickerController();
        latestController = controller;
        return <div data-testid="ready">{controller.visibleItems.length}</div>;
      }

      await act(async () => {
        render(
          <I18nextProvider i18n={appI18n}>
            <Harness />
          </I18nextProvider>,
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId("ready")).toHaveTextContent("1");
      });

      // 启动含 {{CLIPBOARD}} 的复制，剪贴板挂起
      fireEvent.keyDown(window, { key: "Enter" });
      await waitFor(() => {
        expect(readClipboardMock).toHaveBeenCalledTimes(1);
      });

      // 真实切换语言并发起二次权限刷新（目录查询挂起）
      const pendingFolders = createDeferred<Folder[]>();
      getAllFoldersMock.mockReturnValueOnce(pendingFolders.promise);
      await act(async () => {
        await changeLanguage("zh");
        void latestController?.refreshMetadata();
      });

      if (order === "clipboardFirst") {
        await act(async () => {
          pendingClipboard.resolve("SYNTHETIC");
          await Promise.resolve();
        });
        await act(async () => {
          pendingFolders.resolve([{ ...folder, isPrivate: true }]);
          await Promise.resolve();
        });
      } else {
        await act(async () => {
          pendingFolders.resolve([{ ...folder, isPrivate: true }]);
          await Promise.resolve();
        });
        await act(async () => {
          pendingClipboard.resolve("SYNTHETIC");
          await Promise.resolve();
        });
      }

      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();
    },
  );

  it("dismisses focused Quick Picker on local shortcut (default & custom) and ignores cleared, global, and IME composing", async () => {
    getSettingsMock.mockResolvedValue({
      shortcutModes: { quickPicker: "local" },
    });
    getShortcutsMock.mockResolvedValue({
      quickPicker: "Alt+Shift+Space",
    });

    await act(async () => {
      render(
        <I18nextProvider i18n={appI18n}>
          <QuickPickerApp />
        </I18nextProvider>,
      );
    });

    const searchInput = screen.getByRole("textbox", { name: "Search prompts" });
    searchInput.focus();

    await waitFor(() => {
      expect(getSettingsMock).toHaveBeenCalledTimes(1);
      expect(getShortcutsMock).toHaveBeenCalledTimes(1);
    });

    // 1. local 模式默认键 Alt+Shift+Space 拦截并收起浮窗
    let defaultAccepted = true;
    act(() => {
      defaultAccepted = fireEvent.keyDown(searchInput, {
        key: " ",
        code: "Space",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(defaultAccepted).toBe(false);
    expect(hideMock).toHaveBeenCalledTimes(1);

    // 2. IME 合成期（compositionStart）严禁拦截
    act(() => {
      fireEvent.compositionStart(searchInput);
    });
    let imeAccepted = false;
    act(() => {
      imeAccepted = fireEvent.keyDown(searchInput, {
        key: " ",
        code: "Space",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(imeAccepted).toBe(true);
    expect(hideMock).toHaveBeenCalledTimes(1);
    act(() => {
      fireEvent.compositionEnd(searchInput);
    });

    // 3. 自定义快捷键 Alt+Shift+Q：旧键不拦截，新键收起
    act(() => {
      shortcutsUpdatedCallback?.({ quickPicker: "Alt+Shift+Q" });
    });
    let oldAccepted = false;
    act(() => {
      oldAccepted = fireEvent.keyDown(searchInput, {
        key: " ",
        code: "Space",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(oldAccepted).toBe(true);
    expect(hideMock).toHaveBeenCalledTimes(1);

    let customAccepted = true;
    act(() => {
      customAccepted = fireEvent.keyDown(searchInput, {
        key: "Q",
        code: "KeyQ",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(customAccepted).toBe(false);
    expect(hideMock).toHaveBeenCalledTimes(2);

    // 4. 清空快捷键 ""：不再拦截
    act(() => {
      shortcutsUpdatedCallback?.({ quickPicker: "" });
    });
    let clearedAccepted = false;
    act(() => {
      clearedAccepted = fireEvent.keyDown(searchInput, {
        key: "Q",
        code: "KeyQ",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(clearedAccepted).toBe(true);
    expect(hideMock).toHaveBeenCalledTimes(2);

    // 5. global 模式重开后：不拦截本地快捷键
    getSettingsMock.mockResolvedValue({
      shortcutModes: { quickPicker: "global" },
    });
    getShortcutsMock.mockResolvedValue({
      quickPicker: "Alt+Shift+Space",
    });
    await act(async () => {
      shownCallback?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(getSettingsMock).toHaveBeenCalledTimes(2);
    });

    let globalAccepted = false;
    act(() => {
      globalAccepted = fireEvent.keyDown(searchInput, {
        key: " ",
        code: "Space",
        altKey: true,
        shiftKey: true,
      });
    });
    expect(globalAccepted).toBe(true);
    expect(hideMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      label: "macOS Cmd+Shift+Enter with draft",
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      accelerator: "CommandOrControl+Shift+ENTER",
      draft: "UNSUBMITTED",
      keyEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      },
    },
    {
      label: "macOS Cmd+Enter with draft",
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      accelerator: "CommandOrControl+ENTER",
      draft: "UNSUBMITTED",
      keyEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      },
    },
    {
      label: "Windows Ctrl+Shift+Enter with draft",
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      accelerator: "CommandOrControl+Shift+ENTER",
      draft: "UNSUBMITTED",
      keyEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
      },
    },
    {
      label: "macOS Cmd+Shift+Enter with empty required input",
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      accelerator: "CommandOrControl+Shift+ENTER",
      draft: "",
      keyEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      },
    },
  ])(
    "prioritizes local dismiss shortcut over inline-fill submit without saving history, copying, or incrementing usage ($label)",
    async ({ platform, userAgent, accelerator, draft, keyEvent }) => {
      const platformSpy = vi
        .spyOn(navigator, "platform", "get")
        .mockReturnValue(platform);
      const userAgentSpy = vi
        .spyOn(navigator, "userAgent", "get")
        .mockReturnValue(userAgent);

      try {
        const prompt = makePrompt({
          id: "p-inline-shortcut",
          title: "Inline Note",
          userPrompt: "QA {{note}}",
          variables: [
            {
              name: "note",
              label: "Note",
              type: "text",
              required: true,
            },
          ],
        });

        getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
        getAllFoldersMock.mockResolvedValue([]);
        getPromptMock.mockResolvedValue(prompt);
        getSettingsMock.mockResolvedValue({
          shortcutModes: { quickPicker: "local" },
        });
        getShortcutsMock.mockResolvedValue({
          quickPicker: accelerator,
        });

        await act(async () => {
          render(
            <I18nextProvider i18n={appI18n}>
              <QuickPickerApp />
            </I18nextProvider>,
          );
        });

        await screen.findByRole("option", { name: /Inline Note/ });
        await waitFor(() => {
          expect(getSettingsMock).toHaveBeenCalledTimes(1);
          expect(getShortcutsMock).toHaveBeenCalledTimes(1);
        });

        act(() => {
          fireEvent.keyDown(window, { key: "Enter" });
        });
        const noteInput = await screen.findByLabelText(/Note/);
        if (draft.length > 0) {
          fireEvent.change(noteInput, { target: { value: draft } });
        }

        let accepted = true;
        act(() => {
          accepted = fireEvent.keyDown(noteInput, keyEvent);
        });
        await act(async () => {
          await Promise.resolve();
        });

        expect(accepted).toBe(false);
        expect(hideMock).toHaveBeenCalledTimes(1);
        expect(writeTextMock).not.toHaveBeenCalled();
        expect(incrementUsageMock).not.toHaveBeenCalled();
        expect(loadPromptVariableCache(prompt.id)).toEqual({});
      } finally {
        platformSpy.mockRestore();
        userAgentSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      label: "macOS Cmd+Enter",
      platform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      shiftEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      },
      submitEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      },
    },
    {
      label: "Windows Ctrl+Enter",
      platform: "Win32",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      shiftEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: false,
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
      },
      submitEvent: {
        key: "Enter",
        code: "Enter",
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
      },
    },
  ])(
    "submits inline fill on default $label while ignoring Cmd/Ctrl+Shift+Enter when no conflicting local shortcut is bound",
    async ({ platform, userAgent, shiftEvent, submitEvent }) => {
      const platformSpy = vi
        .spyOn(navigator, "platform", "get")
        .mockReturnValue(platform);
      const userAgentSpy = vi
        .spyOn(navigator, "userAgent", "get")
        .mockReturnValue(userAgent);

      try {
        const prompt = makePrompt({
          id: "p-inline-default-submit",
          title: "Default Submit Note",
          userPrompt: "QA {{note}}",
          variables: [
            {
              name: "note",
              label: "Note",
              type: "text",
              required: true,
            },
          ],
        });

        getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
        getAllFoldersMock.mockResolvedValue([]);
        getPromptMock.mockResolvedValue(prompt);
        getSettingsMock.mockResolvedValue({
          shortcutModes: { quickPicker: "local" },
        });
        getShortcutsMock.mockResolvedValue({
          quickPicker: "Alt+Shift+Space",
        });

        await act(async () => {
          render(
            <I18nextProvider i18n={appI18n}>
              <QuickPickerApp />
            </I18nextProvider>,
          );
        });

        await screen.findByRole("option", { name: /Default Submit Note/ });
        act(() => {
          fireEvent.keyDown(window, { key: "Enter" });
        });
        const noteInput = await screen.findByLabelText(/Note/);
        fireEvent.change(noteInput, { target: { value: "SUBMITTED" } });

        // 带 Shift 的 Enter 不应误提交
        act(() => {
          fireEvent.keyDown(noteInput, shiftEvent);
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(writeTextMock).not.toHaveBeenCalled();
        expect(incrementUsageMock).not.toHaveBeenCalled();
        expect(hideMock).not.toHaveBeenCalled();
        expect(loadPromptVariableCache(prompt.id)).toEqual({});

        // 标准 Cmd/Ctrl+Enter 正常提交、写历史、复制并计次隐藏
        act(() => {
          fireEvent.keyDown(noteInput, submitEvent);
        });
        await waitFor(() => {
          expect(writeTextMock).toHaveBeenCalledWith("QA SUBMITTED");
          expect(incrementUsageMock).toHaveBeenCalledWith(prompt.id);
          expect(hideMock).toHaveBeenCalledTimes(1);
        });
        expect(loadPromptVariableCache(prompt.id)).toEqual({
          note: "SUBMITTED",
        });
      } finally {
        platformSpy.mockRestore();
        userAgentSpy.mockRestore();
      }
    },
  );

  it("blocks both inline-fill submit and local dismiss during IME composition", async () => {
    const platformSpy = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");
    const userAgentSpy = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");

    try {
      const prompt = makePrompt({
        id: "p-inline-ime",
        title: "IME Inline Note",
        userPrompt: "QA {{note}}",
        variables: [
          {
            name: "note",
            label: "Note",
            type: "text",
            required: true,
          },
        ],
      });

      getAllMetaMock.mockResolvedValue([toSummary(prompt)]);
      getAllFoldersMock.mockResolvedValue([]);
      getPromptMock.mockResolvedValue(prompt);
      getSettingsMock.mockResolvedValue({
        shortcutModes: { quickPicker: "local" },
      });
      getShortcutsMock.mockResolvedValue({
        quickPicker: "CommandOrControl+Shift+ENTER",
      });

      await act(async () => {
        render(
          <I18nextProvider i18n={appI18n}>
            <QuickPickerApp />
          </I18nextProvider>,
        );
      });

      await screen.findByRole("option", { name: /IME Inline Note/ });
      await waitFor(() => {
        expect(getSettingsMock).toHaveBeenCalledTimes(1);
        expect(getShortcutsMock).toHaveBeenCalledTimes(1);
      });

      act(() => {
        fireEvent.keyDown(window, { key: "Enter" });
      });
      const noteInput = await screen.findByLabelText(/Note/);
      fireEvent.change(noteInput, { target: { value: "DRAFT" } });

      // 合成期按本地收起键与提交键：均不提交也不收起
      act(() => {
        fireEvent.compositionStart(noteInput);
        fireEvent.keyDown(noteInput, {
          key: "Enter",
          code: "Enter",
          metaKey: true,
          shiftKey: true,
        });
        fireEvent.keyDown(noteInput, {
          key: "Enter",
          code: "Enter",
          metaKey: true,
          shiftKey: false,
        });
        fireEvent.compositionEnd(noteInput);
        fireEvent.keyDown(noteInput, {
          key: "Enter",
          code: "Enter",
          metaKey: true,
          shiftKey: true,
          keyCode: 229,
        });
      });

      await act(async () => {
        await Promise.resolve();
      });

      expect(hideMock).not.toHaveBeenCalled();
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();
      expect(loadPromptVariableCache(prompt.id)).toEqual({});
    } finally {
      platformSpy.mockRestore();
      userAgentSpy.mockRestore();
    }
  });
});
