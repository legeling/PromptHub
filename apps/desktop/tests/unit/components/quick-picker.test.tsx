import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";
import { QuickPickerApp } from "../../../src/renderer/components/quick-picker/QuickPickerApp";
import { QuickPickerInlineFill } from "../../../src/renderer/components/quick-picker/QuickPickerInlineFill";
import { renderWithI18n } from "../../helpers/i18n";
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
    userPrompt: overrides.userPrompt ?? "Hello world",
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

describe("QuickPickerApp & QuickPickerInlineFill", () => {
  let writeTextMock: ReturnType<typeof vi.fn>;
  let readClipboardMock: ReturnType<typeof vi.fn>;
  let hideMock: ReturnType<typeof vi.fn>;
  let openInMainMock: ReturnType<typeof vi.fn>;
  let incrementUsageMock: ReturnType<typeof vi.fn>;
  let getPromptMock: ReturnType<typeof vi.fn>;
  let shownCallback: (() => void) | null;
  let hiddenCallback: (() => void) | null;

  beforeEach(() => {
    localStorage.clear();
    shownCallback = null;
    hiddenCallback = null;
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    readClipboardMock = vi.fn().mockResolvedValue("CLIP_TEXT");
    hideMock = vi.fn().mockResolvedValue(true);
    openInMainMock = vi.fn().mockResolvedValue(true);
    incrementUsageMock = vi.fn().mockResolvedValue(null);
    getPromptMock = vi.fn();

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
          getAllMeta: vi.fn().mockResolvedValue([]),
          get: getPromptMock,
          searchIds: vi.fn().mockResolvedValue([]),
          incrementUsage: incrementUsageMock,
        },
        folder: {
          getAll: vi.fn().mockResolvedValue([]),
        },
      },
      electron: {
        readClipboardText: readClipboardMock,
        quickPicker: {
          toggle: vi.fn().mockResolvedValue(true),
          hide: hideMock,
          openInMain: openInMainMock,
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("filters private/hideInAll folders, loads detail on-demand, copies system-only prompt on Enter, and supports Cmd/Ctrl+1-9/0 & IME protection", async () => {
    const platformSpy = vi
      .spyOn(navigator, "platform", "get")
      .mockReturnValue("MacIntel");

    const folders: Folder[] = [
      {
        id: "f-private",
        name: "Private",
        order: 0,
        isPrivate: true,
        hideInAll: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "f-hidden",
        name: "Hidden",
        order: 1,
        isPrivate: false,
        hideInAll: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    const promptOne = makePrompt({
      id: "p-1",
      title: "Polish Clipboard",
      isPinned: true,
      usageCount: 20,
      userPrompt: "Polish:\n{{CLIPBOARD}}",
    });
    const promptTwo = makePrompt({
      id: "p-2",
      title: "Second Direct Prompt",
      usageCount: 15,
      userPrompt: "Direct body two",
    });
    const secretPrompt = makePrompt({
      id: "p-secret",
      title: "Top Secret Prompt",
      folderId: "f-private",
      userPrompt: "Secret body",
    });
    const hiddenPrompt = makePrompt({
      id: "p-hidden",
      title: "Hidden Archive Prompt",
      folderId: "f-hidden",
      userPrompt: "Hidden body",
    });

    const detailMap = new Map<string, Prompt>([
      [promptOne.id, promptOne],
      [promptTwo.id, promptTwo],
      [secretPrompt.id, secretPrompt],
      [hiddenPrompt.id, hiddenPrompt],
    ]);

    window.api.prompt.getAllMeta = vi
      .fn()
      .mockResolvedValue([
        toSummary(promptTwo),
        toSummary(promptOne),
        toSummary(secretPrompt),
        toSummary(hiddenPrompt),
      ]);
    window.api.folder.getAll = vi.fn().mockResolvedValue(folders);
    getPromptMock.mockImplementation((id: string) =>
      Promise.resolve(detailMap.get(id) ?? null),
    );

    await renderWithI18n(<QuickPickerApp />, { language: "en" });

    // 等待列表渲染并核验隐私/hideInAll 零泄露与按需加载
    await screen.findByRole("option", { name: /Polish Clipboard/ });
    expect(
      screen.getByRole("option", { name: /Second Direct Prompt/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Top Secret Prompt")).not.toBeInTheDocument();
    expect(screen.queryByText("Hidden Archive Prompt")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(getPromptMock).toHaveBeenCalledWith("p-1");
    });
    expect(getPromptMock).not.toHaveBeenCalledWith("p-2");
    expect(getPromptMock).not.toHaveBeenCalledWith("p-secret");

    // IME 合成期间（keyCode 229）屏蔽 Enter 与 Esc
    const searchInput = screen.getByRole("textbox", { name: "Search prompts" });
    expect(document.activeElement).toBe(searchInput);
    expect(searchInput).toHaveAttribute("data-focus-ring", "none");
    fireEvent.keyDown(window, { key: "Enter", keyCode: 229 });
    expect(writeTextMock).not.toHaveBeenCalled();

    // 按住 Meta 叠显 1-9/0 角标，按 Cmd+2 直出第二条
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    expect(screen.getByTestId("quick-picker-slot-0")).toHaveTextContent("⌘1");
    expect(screen.getByTestId("quick-picker-slot-1")).toHaveTextContent("⌘2");

    fireEvent.keyDown(window, {
      key: "2",
      code: "Digit2",
      metaKey: true,
    });

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith("Direct body two");
      expect(incrementUsageMock).toHaveBeenCalledWith("p-2");
      expect(hideMock).toHaveBeenCalledTimes(1);
    });

    // 重开后按 Enter 直接渲染 {{CLIPBOARD}} 并隐藏计次
    act(() => {
      shownCallback?.();
    });
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Polish Clipboard/ }),
      ).toBeInTheDocument();
    });

    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenLastCalledWith("Polish:\nCLIP_TEXT");
      expect(incrementUsageMock).toHaveBeenCalledWith("p-1");
      expect(hideMock).toHaveBeenCalledTimes(2);
    });

    // 点击「在主窗打开 ↗」透传当前活动 ID
    fireEvent.click(
      screen.getByRole("button", { name: "Open in main window ↗" }),
    );
    expect(openInMainMock).toHaveBeenCalledWith("p-1");

    // 验证 hidden 回调安全存在
    act(() => {
      hiddenCallback?.();
    });
    platformSpy.mockRestore();
  });

  it("renders inline fill without native <select>, blocks missing/whitespace required fields without incrementing usage, and submits valid values", async () => {
    const promptWithVars = makePrompt({
      id: "p-vars",
      title: "Code Review Template",
      userPrompt:
        "Style {{tone|fast|deep}} Lang {{lang|ts|py|go|rs|java|cpp}} Module {{module}}",
      variables: [
        {
          name: "tone",
          label: "Tone",
          type: "select",
          options: ["fast", "deep"],
          required: true,
        },
        {
          name: "lang",
          label: "Language",
          type: "select",
          options: ["ts", "py", "go", "rs", "java", "cpp"],
          required: true,
        },
        {
          name: "module",
          label: "Module",
          type: "text",
          required: true,
        },
      ],
    });

    window.api.prompt.getAllMeta = vi
      .fn()
      .mockResolvedValue([toSummary(promptWithVars)]);
    getPromptMock.mockResolvedValue(promptWithVars);

    const view = await renderWithI18n(<QuickPickerApp />, { language: "en" });
    await screen.findByRole("option", { name: /Code Review Template/ });

    fireEvent.keyDown(window, { key: "Enter" });
    await screen.findByText("Live Preview");

    // 严禁原生 <select> 抢焦点触发失焦误关
    expect(view.container.querySelectorAll("select")).toHaveLength(0);

    // 必填项空白时拦截复制且禁止计次
    const moduleInput = screen.getByLabelText(/Module/);
    fireEvent.change(moduleInput, { target: { value: "   " } });
    fireEvent.keyDown(moduleInput, { key: "Enter", metaKey: true });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'Please fill in "Module"',
    );
    expect(writeTextMock).not.toHaveBeenCalled();
    expect(incrementUsageMock).not.toHaveBeenCalled();

    // 选择胶囊单选与自绘下拉（>5 项），填写真实模块名后提交
    fireEvent.click(screen.getByRole("radio", { name: "deep" }));
    fireEvent.click(screen.getByRole("button", { name: "Language" }));
    fireEvent.click(screen.getByRole("option", { name: "rust".replace("rust", "rs") }));
    fireEvent.change(moduleInput, { target: { value: "QuickPicker" } });

    fireEvent.keyDown(moduleInput, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith(
        "Style deep Lang rs Module QuickPicker",
      );
      expect(incrementUsageMock).toHaveBeenCalledWith("p-vars");
      expect(hideMock).toHaveBeenCalledTimes(1);
    });
  });

  it("enforces clipboard async race protection: blocks submit before read settles, clears on switch, and rejects stale late responses over manual edits", async () => {
    const firstRead = createDeferred<string>();
    const secondRead = createDeferred<string>();
    readClipboardMock
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise);

    const onSubmitCopy = vi.fn();
    const onBack = vi.fn();

    const promptA = makePrompt({
      id: "p-clip-a",
      title: "Prompt A",
      userPrompt: "A {{tone|fast|deep}} [{{CLIPBOARD}}]",
    });
    const promptB = makePrompt({
      id: "p-clip-b",
      title: "Prompt B",
      userPrompt: "B {{tone|fast|deep}} [{{CLIPBOARD}}]",
    });

    const view = await renderWithI18n(
      <QuickPickerInlineFill
        prompt={promptA}
        sessionNonce={1}
        isMac={true}
        onBack={onBack}
        onSubmitCopy={onSubmitCopy}
      />,
      { language: "en" },
    );

    // 异步剪贴板未落定前禁止提交
    const submitBtn = screen.getByRole("button", {
      name: /Copy & Hide/,
    });
    expect(submitBtn).toBeDisabled();
    fireEvent.keyDown(submitBtn, { key: "Enter", metaKey: true });
    expect(onSubmitCopy).not.toHaveBeenCalled();

    // 切换到 Prompt B：立刻清空上一条状态并开启新代次读取
    view.rerender(
      <QuickPickerInlineFill
        prompt={promptB}
        sessionNonce={1}
        isMac={true}
        onBack={onBack}
        onSubmitCopy={onSubmitCopy}
      />,
    );

    const clipboardTextarea = screen.getByLabelText("Clipboard content");
    expect(clipboardTextarea).toHaveValue("");

    // 用户在 B 读取完成前手动输入/清空剪贴板
    fireEvent.change(clipboardTextarea, { target: { value: "MANUAL_B" } });
    expect(screen.getByRole("button", { name: /Copy & Hide/ })).toBeEnabled();

    // 迟到的 A 与 B 异步回调均不得覆盖用户手改值
    await act(async () => {
      firstRead.resolve("STALE_FROM_A");
      secondRead.resolve("LATE_FROM_B");
      await Promise.resolve();
    });

    expect(clipboardTextarea).toHaveValue("MANUAL_B");

    fireEvent.click(screen.getByRole("button", { name: /Copy & Hide/ }));
    await waitFor(() => {
      expect(onSubmitCopy).toHaveBeenCalledWith(promptB, "B fast [MANUAL_B]");
    });
  });

  it("keeps selected options and cleared clipboard text intact across structurally equivalent parent rerenders without re-reading clipboard", async () => {
    readClipboardMock.mockResolvedValue("ORIGINAL_CLIP");
    const onSubmitCopy = vi.fn();
    const onBack = vi.fn();

    const buildPromptInstance = (): Prompt =>
      makePrompt({
        id: "p-stable",
        title: "Stable Prompt",
        userPrompt: "Review {{tone}} [{{CLIPBOARD}}]",
        variables: [
          {
            name: "tone",
            label: "Tone",
            type: "select",
            options: ["fast", "deep"],
            required: true,
          },
        ],
      });

    const view = await renderWithI18n(
      <QuickPickerInlineFill
        prompt={buildPromptInstance()}
        sessionNonce={1}
        isMac={true}
        onBack={onBack}
        onSubmitCopy={onSubmitCopy}
      />,
      { language: "en" },
    );

    const clipboardTextarea = screen.getByLabelText("Clipboard content");
    await waitFor(() => {
      expect(clipboardTextarea).toHaveValue("ORIGINAL_CLIP");
    });
    expect(readClipboardMock).toHaveBeenCalledTimes(1);

    // 改选 deep 并主动清空剪贴板内容
    fireEvent.click(screen.getByRole("radio", { name: "deep" }));
    fireEvent.change(clipboardTextarea, { target: { value: "" } });
    expect(clipboardTextarea).toHaveValue("");

    // 模拟父组件无关重渲染（传入新对象与新 variables 数组引用但结构等价）
    const rerenderedPrompt = buildPromptInstance();
    view.rerender(
      <QuickPickerInlineFill
        prompt={rerenderedPrompt}
        sessionNonce={1}
        isMac={true}
        onBack={onBack}
        onSubmitCopy={onSubmitCopy}
      />,
    );

    expect(screen.getByRole("radio", { name: "deep" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(clipboardTextarea).toHaveValue("");
    expect(readClipboardMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Copy & Hide/ }));
    await waitFor(() => {
      expect(onSubmitCopy).toHaveBeenCalledWith(
        rerenderedPrompt,
        "Review deep []",
      );
    });
  });

  it.each(["private", "hidden", "failed"] as const)(
    "clears stale list/detail on hide/reopen and blocks preview or copy while folder refresh resolves as %s",
    async (kind) => {
      const publicFolder: Folder = {
        id: "f-parent",
        name: "Parent",
        order: 0,
        isPrivate: false,
        hideInAll: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const childFolder: Folder = {
        id: "f-child",
        name: "Child",
        parentId: "f-parent",
        order: 1,
        isPrivate: false,
        hideInAll: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      };
      const targetPrompt = makePrompt({
        id: "p-sensitive",
        title: "Sensitive Title",
        folderId: "f-child",
        userPrompt: "QA_BODY",
      });

      const getAllMetaMock = vi
        .fn()
        .mockResolvedValue([toSummary(targetPrompt)]);
      const getAllFoldersMock = vi
        .fn()
        .mockResolvedValueOnce([publicFolder, childFolder]);
      window.api.prompt.getAllMeta = getAllMetaMock;
      window.api.folder.getAll = getAllFoldersMock;
      getPromptMock.mockResolvedValue(targetPrompt);

      await renderWithI18n(<QuickPickerApp />, { language: "en" });
      await screen.findByRole("option", { name: /Sensitive Title/ });
      await screen.findByText("QA_BODY");

      const deferredFolders = createDeferred<Folder[]>();
      getAllFoldersMock.mockReturnValueOnce(deferredFolders.promise);

      act(() => {
        hiddenCallback?.();
      });
      expect(screen.queryByText("Sensitive Title")).not.toBeInTheDocument();
      expect(screen.queryByText("QA_BODY")).not.toBeInTheDocument();

      act(() => {
        shownCallback?.();
      });

      // 权限刷新返回前不得暴露旧标题/正文，也不得触发复制或计次
      expect(screen.queryByText("Sensitive Title")).not.toBeInTheDocument();
      expect(screen.queryByText("QA_BODY")).not.toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();

      await act(async () => {
        if (kind === "private") {
          deferredFolders.resolve([
            { ...publicFolder, isPrivate: true },
            childFolder,
          ]);
        } else if (kind === "hidden") {
          deferredFolders.resolve([
            { ...publicFolder, hideInAll: true },
            childFolder,
          ]);
        } else {
          deferredFolders.reject(new Error("folder permission query failed"));
        }
        await Promise.resolve();
      });

      expect(screen.queryAllByRole("option")).toHaveLength(0);
      expect(screen.queryByText("Sensitive Title")).not.toBeInTheDocument();
      expect(screen.queryByText("QA_BODY")).not.toBeInTheDocument();

      // 查询失败或权限收回后按 Enter 依然零写入、零计次
      fireEvent.keyDown(window, { key: "Enter" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(writeTextMock).not.toHaveBeenCalled();
      expect(incrementUsageMock).not.toHaveBeenCalled();
    },
  );

  it("revokes in-flight clipboard copy and closes open inline fill when folder permissions lock", async () => {
    const publicFolder: Folder = {
      id: "f-lock",
      name: "Work",
      order: 0,
      isPrivate: false,
      hideInAll: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const clipPrompt = makePrompt({
      id: "p-clip-lock",
      title: "Clipboard Prompt",
      folderId: "f-lock",
      userPrompt: "QA [{{CLIPBOARD}}]",
    });

    const getAllMetaMock = vi.fn().mockResolvedValue([toSummary(clipPrompt)]);
    const getAllFoldersMock = vi.fn().mockResolvedValueOnce([publicFolder]);
    window.api.prompt.getAllMeta = getAllMetaMock;
    window.api.folder.getAll = getAllFoldersMock;
    getPromptMock.mockResolvedValue(clipPrompt);

    const pendingClipboard = createDeferred<string>();
    readClipboardMock.mockReturnValueOnce(pendingClipboard.promise);

    await renderWithI18n(<QuickPickerApp />, { language: "en" });
    await screen.findByRole("option", { name: /Clipboard Prompt/ });

    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      expect(readClipboardMock).toHaveBeenCalledTimes(1);
    });

    // 剪贴板异步读取进行中目录被锁：列表清空且进行中操作被吊销
    getAllFoldersMock.mockResolvedValueOnce([
      { ...publicFolder, isPrivate: true },
    ]);
    await act(async () => {
      shownCallback?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryAllByRole("option")).toHaveLength(0);
    });

    await act(async () => {
      pendingClipboard.resolve("SYNTHETIC");
      await Promise.resolve();
    });

    expect(writeTextMock).not.toHaveBeenCalled();
    expect(incrementUsageMock).not.toHaveBeenCalled();
  });

  it("prevents delayed incrementUsage from an earlier copy from closing or clearing a newer inline-fill session", async () => {
    const promptA = makePrompt({
      id: "p-first",
      title: "First Direct",
      isPinned: true,
      userPrompt: "first",
    });
    const promptB = makePrompt({
      id: "p-second",
      title: "Second Form",
      userPrompt: "Hello {{name}}",
      variables: [
        {
          name: "name",
          label: "Name",
          type: "text",
          required: true,
        },
      ],
    });

    const detailMap = new Map<string, Prompt>([
      [promptA.id, promptA],
      [promptB.id, promptB],
    ]);
    window.api.prompt.getAllMeta = vi
      .fn()
      .mockResolvedValue([toSummary(promptA), toSummary(promptB)]);
    window.api.folder.getAll = vi.fn().mockResolvedValue([]);
    getPromptMock.mockImplementation((id: string) =>
      Promise.resolve(detailMap.get(id) ?? null),
    );

    const delayedUsage = createDeferred<null>();
    incrementUsageMock.mockReturnValueOnce(delayedUsage.promise);

    await renderWithI18n(<QuickPickerApp />, { language: "en" });
    await screen.findByRole("option", { name: /First Direct/ });

    // 触发甲复制，计次挂起
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith("first");
      expect(incrementUsageMock).toHaveBeenCalledWith("p-first");
    });

    // 隐藏并重开，切到乙进入行内填槽并输入新值
    act(() => {
      hiddenCallback?.();
      shownCallback?.();
    });
    await screen.findByRole("option", { name: /Second Form/ });
    fireEvent.doubleClick(screen.getByRole("option", { name: /Second Form/ }));
    const nameInput = await screen.findByLabelText(/Name/);
    fireEvent.change(nameInput, { target: { value: "NEW_EDIT" } });

    // 旧计次延迟返回：绝不可清空新表单或隐藏浮窗
    await act(async () => {
      delayedUsage.resolve(null);
      await Promise.resolve();
    });

    expect(hideMock).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("NEW_EDIT")).toBeInTheDocument();
  });

  it("resets IME composing state on hide/reopen so Enter works immediately even if compositionend was never fired", async () => {
    const promptItem = makePrompt({
      id: "p-ime",
      title: "IME Target",
      userPrompt: "QA",
    });

    window.api.prompt.getAllMeta = vi
      .fn()
      .mockResolvedValue([toSummary(promptItem)]);
    window.api.folder.getAll = vi.fn().mockResolvedValue([]);
    getPromptMock.mockResolvedValue(promptItem);

    await renderWithI18n(<QuickPickerApp />, { language: "en" });
    await screen.findByRole("option", { name: /IME Target/ });

    const searchInput = screen.getByRole("textbox", { name: "Search prompts" });
    fireEvent.compositionStart(searchInput);

    // 合成中直接隐藏（无 compositionend）再重开
    act(() => {
      hiddenCallback?.();
    });
    act(() => {
      shownCallback?.();
    });
    await screen.findByRole("option", { name: /IME Target/ });

    fireEvent.keyDown(window, { key: "Enter", isComposing: false });
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith("QA");
      expect(hideMock).toHaveBeenCalledTimes(1);
    });
  });
});
