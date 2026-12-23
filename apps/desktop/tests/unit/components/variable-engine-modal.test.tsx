import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MarketFetchStatus,
  MarketMirrorPreferences,
  PromptStoreEntryDetail,
  PromptStoreEntrySummary,
  PromptStoreInstallResult,
  PromptStoreListResponse,
  Variable,
} from "@prompthub/shared/types";

import { VariableInputModal } from "../../../src/renderer/components/prompt/VariableInputModal";
import { PromptStoreDetailModal } from "../../../src/renderer/components/prompt-store/PromptStoreDetailModal";
import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { copyTextToClipboard } from "../../../src/renderer/components/prompt/prompt-copy-utils";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { renderWithI18n } from "../../helpers/i18n";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

const STORE_FETCH_STATUS: MarketFetchStatus = {
  sourceLayer: "official",
  fetchedAt: "2026-12-21T08:00:00.000Z",
  stale: false,
  mirrorUsed: false,
};

const STORE_CLIPBOARD_ORIGINAL = "ORIGINAL";
const STORE_CLIPBOARD_MANUAL = "MANUAL";

function buildStoreClipboardEntry(id: string): {
  summary: PromptStoreEntrySummary;
  detail: PromptStoreEntryDetail;
} {
  const summary: PromptStoreEntrySummary = {
    schemaVersion: 1,
    id,
    version: "1.0.0",
    promptType: "text",
    title: { zh: "剪贴板审查模板", en: "Clipboard Review Template" },
    description: { zh: "商店试用后台更新回归", en: "Store background update regression" },
    tags: ["review"],
    variableCount: 1,
    recommendedModels: [],
    author: { name: "PromptHub" },
    license: "MIT",
    trust: "curated",
  };
  const detail: PromptStoreEntryDetail = {
    ...summary,
    systemPrompt: { zh: "", en: "" },
    userPrompt: {
      zh: "Review {{tone}} [{{CLIPBOARD}}]",
      en: "Review {{tone}} [{{CLIPBOARD}}]",
    },
    variables: [
      {
        name: "tone",
        type: "select",
        options: ["fast", "deep"],
        required: true,
      },
    ],
    media: {},
    safetyWarnings: [],
  };
  return { summary, detail };
}

function assertNoReactActWarnings(consoleErrorSpy: ReturnType<typeof vi.spyOn>): void {
  const actWarnings = consoleErrorSpy.mock.calls.filter((callArgs: unknown[]) =>
    callArgs.some(
      (arg) => typeof arg === "string" && arg.includes("not wrapped in act"),
    ),
  );
  expect(actWarnings).toEqual([]);
}

const { showToast } = vi.hoisted(() => ({
  showToast: vi.fn(),
}));

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast }),
}));

describe("VariableInputModal unified variable engine (#VAR-ENGINE-072)", () => {
  const originalElectron = window.electron;
  const originalApi = window.api;
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    showToast.mockClear();
    window.localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: originalElectron,
    });
    Object.defineProperty(window, "api", {
      configurable: true,
      value: originalApi,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: originalClipboard,
    });
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("auto-reads Electron clipboard for {{CLIPBOARD}}, previews live, and allows temporary override", async () => {
    const readClipboardText = vi
      .fn()
      .mockResolvedValueOnce("原始剪贴板文本")
      .mockResolvedValueOnce("刷新后的剪贴板");
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        ...originalElectron,
        readClipboardText,
      },
    });
    const onCopy = vi.fn().mockResolvedValue(true);

    await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-clipboard-engine"
        userPrompt="请用{{tone|正式|轻松|技术}}语气润色：{{CLIPBOARD}}"
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    await waitFor(() => {
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      expect(screen.getByText("请用正式语气润色：原始剪贴板文本")).toBeInTheDocument();
    });

    // 切换胶囊单选选项为“技术”
    const techPill = screen.getByRole("radio", { name: "技术" });
    fireEvent.click(techPill);
    expect(techPill).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("请用技术语气润色：原始剪贴板文本")).toBeInTheDocument();

    // 临时覆写剪贴板字段
    const clipboardInput = screen.getByLabelText("剪贴板动态内容");
    fireEvent.change(clipboardInput, { target: { value: "临时覆写内容" } });
    expect(screen.getByText("请用技术语气润色：临时覆写内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("请用技术语气润色：临时覆写内容");
    });

    // 点击重新读取刷新剪贴板
    fireEvent.click(screen.getByRole("button", { name: /重新读取/u }));
    await waitFor(() => {
      expect(readClipboardText).toHaveBeenCalledTimes(2);
      expect(screen.getByText("请用技术语气润色：刷新后的剪贴板")).toBeInTheDocument();
    });
  });

  it("renders a Select dropdown when options exceed 5 items", async () => {
    const onCopy = vi.fn().mockResolvedValue(true);
    await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-large-select"
        userPrompt="翻译为 {{lang|中文|英文|日文|法文|德文|西语}}"
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    expect(screen.getByText("翻译为 中文")).toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "lang" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "日文" }));

    expect(screen.getByText("翻译为 日文")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("翻译为 日文");
    });
  });

  it("blocks copy with a clear alert when required Variable definitions are empty and unblocks after filling", async () => {
    const onCopy = vi.fn(copyTextToClipboard);
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    const definitions: Variable[] = [
      {
        name: "topic",
        type: "text",
        label: "主题",
        required: true,
      },
      {
        name: "maxWords",
        type: "number",
        label: "最大字数",
        required: true,
      },
      {
        name: "tone",
        type: "select",
        options: ["正式", "轻松"],
        defaultValue: "轻松",
        required: false,
      },
    ];

    await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-required-guard"
        userPrompt="主题：{{topic}}，字数：{{maxWords}}，语气：{{tone}}"
        variableDefinitions={definitions}
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    // 初始直接点击复制应被必填校验拦截并给出清晰告警
    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("topic");
    expect(alert).toHaveTextContent("maxWords");
    expect(onCopy).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();

    // 填写必填项后放行复制
    fireEvent.change(screen.getByPlaceholderText(/topic/u), {
      target: { value: "发布公告" },
    });
    fireEvent.change(screen.getByPlaceholderText(/maxWords/u), {
      target: { value: "200" },
    });

    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("主题：发布公告，字数：200，语气：轻松");
      expect(writeText).toHaveBeenCalledWith("主题：发布公告，字数：200，语气：轻松");
    });
  });

  it("blocks premature copy while initial clipboard read is pending and prevents cross-prompt stale leakage", async () => {
    const firstRead = createDeferred<string>();
    const secondRead = createDeferred<string>();
    const readClipboardText = vi
      .fn()
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise);
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        ...originalElectron,
        readClipboardText,
      },
    });
    const onCopy = vi.fn().mockResolvedValue(true);

    const { rerender } = await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-alpha"
        userPrompt="{{prefix:甲默认}}:{{CLIPBOARD}}"
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    // 首次读取未完成时禁止抢先提交空剪贴板
    const copyButton = screen.getByRole("button", { name: /复制结果/u });
    expect(copyButton).toBeDisabled();
    fireEvent.click(copyButton);
    expect(onCopy).not.toHaveBeenCalled();

    // 完成甲的读取并手动覆写为“甲临时内容”
    await act(async () => {
      firstRead.resolve("甲剪贴板");
    });
    const clipboardInput = screen.getByLabelText("剪贴板动态内容");
    expect(clipboardInput).toHaveValue("甲剪贴板");
    fireEvent.change(clipboardInput, { target: { value: "甲临时内容" } });
    expect(clipboardInput).toHaveValue("甲临时内容");

    // 关闭后复用弹窗切换到乙，此时乙的剪贴板读取仍处于 pending
    rerender(
      <VariableInputModal
        isOpen={false}
        onClose={vi.fn()}
        promptId="prompt-alpha"
        userPrompt="{{prefix:甲默认}}:{{CLIPBOARD}}"
        mode="copy"
        onCopy={onCopy}
      />,
    );
    rerender(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-beta"
        userPrompt="{{prefix:乙默认}}:{{CLIPBOARD}}"
        mode="copy"
        onCopy={onCopy}
      />,
    );

    // 切到乙后旧值立即清空且提交受阻，绝不复制出“甲临时内容”
    expect(screen.getByLabelText("剪贴板动态内容")).toHaveValue("");
    const betaCopyButton = screen.getByRole("button", { name: /复制结果/u });
    expect(betaCopyButton).toBeDisabled();
    fireEvent.click(betaCopyButton);
    expect(onCopy).not.toHaveBeenCalled();

    // 乙读取完成后正常放行并写出乙的新内容
    await act(async () => {
      secondRead.resolve("乙剪贴板");
    });
    expect(betaCopyButton).not.toBeDisabled();
    fireEvent.click(betaCopyButton);
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("乙默认:乙剪贴板");
    });
  });

  it("preserves manual clipboard edits made while a refresh read is still in flight", async () => {
    const refreshRead = createDeferred<string>();
    const readClipboardText = vi
      .fn()
      .mockResolvedValueOnce("初次读取")
      .mockReturnValueOnce(refreshRead.promise);
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        ...originalElectron,
        readClipboardText,
      },
    });
    const onCopy = vi.fn().mockResolvedValue(true);

    await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-refresh-race"
        userPrompt="内容:{{CLIPBOARD}}"
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    const clipboardInput = screen.getByLabelText("剪贴板动态内容");
    await waitFor(() => {
      expect(clipboardInput).toHaveValue("初次读取");
    });

    // 触发刷新后立即手改，随后旧刷新响应到达不得覆盖手改内容
    fireEvent.click(screen.getByRole("button", { name: /重新读取/u }));
    fireEvent.change(clipboardInput, { target: { value: "最新手改" } });
    await act(async () => {
      refreshRead.resolve("旧读取");
    });

    expect(clipboardInput).toHaveValue("最新手改");
    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("内容:最新手改");
    });
  });

  it("forwards structured variables from PromptStoreDetailModal so store try-copy enforces required fields", async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    const storeDetail: PromptStoreEntryDetail = {
      schemaVersion: 1,
      id: "store-required-review",
      version: "1.0.0",
      promptType: "text",
      title: { zh: "代码审查模板", en: "Code Review" },
      description: { zh: "商店试用必填校验", en: "Store required check" },
      tags: ["review"],
      variableCount: 1,
      recommendedModels: [],
      author: { name: "PromptHub" },
      license: "MIT",
      trust: "curated",
      systemPrompt: { zh: "", en: "" },
      userPrompt: { zh: "Review {{module}}", en: "Review {{module}}" },
      variables: [
        {
          name: "module",
          type: "text",
          required: true,
        },
      ],
      media: {},
      safetyWarnings: [],
    };

    await renderWithI18n(
      <PromptStoreDetailModal
        isOpen
        detail={storeDetail}
        isLoading={false}
        notFound={false}
        loadError={null}
        isCollected={false}
        collectStatus="idle"
        collectErrorAsset={null}
        collectErrorMessage={null}
        canOpenInLibrary={false}
        onClose={vi.fn()}
        onCollect={vi.fn().mockResolvedValue(undefined)}
        onOpenInLibrary={vi.fn()}
      />,
      { language: "zh" },
    );

    fireEvent.click(screen.getByTestId("prompt-store-try-button"));
    const moduleInput = await screen.findByPlaceholderText(/module/u);
    expect(moduleInput.tagName).toBe("INPUT");

    // 留空直接复制应被必填拦截，不得写出 "Review module"
    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    expect(screen.getByRole("alert")).toHaveTextContent("module");
    expect(writeText).not.toHaveBeenCalled();

    // 填写后放行复制
    fireEvent.change(moduleInput, { target: { value: "auth-service" } });
    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Review auth-service");
    });
  });

  it("keeps user selections and cleared clipboard values across structurally equivalent variableDefinitions rerenders, and re-initializes on substantive changes", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const readClipboardText = vi.fn().mockResolvedValue(STORE_CLIPBOARD_ORIGINAL);
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        ...originalElectron,
        readClipboardText,
      },
    });
    const onCopy = vi.fn().mockResolvedValue(true);

    const { rerender } = await renderWithI18n(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-signature-guard"
        userPrompt="Review {{tone}} [{{CLIPBOARD}}]"
        variableDefinitions={[
          {
            name: "tone",
            type: "select",
            options: ["fast", "deep"],
            required: true,
          },
        ]}
        mode="copy"
        onCopy={onCopy}
      />,
      { language: "zh" },
    );

    const clipboardInput = screen.getByLabelText("剪贴板动态内容");
    await waitFor(() => {
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      expect(clipboardInput).toHaveValue(STORE_CLIPBOARD_ORIGINAL);
    });

    fireEvent.click(screen.getByRole("radio", { name: "deep" }));
    fireEvent.change(clipboardInput, { target: { value: "" } });
    expect(screen.getByRole("radio", { name: "deep" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(clipboardInput).toHaveValue("");

    // 父组件无关重渲染传入结构等价的新数组引用时，不得重置已选选项或重新读剪贴板
    rerender(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-signature-guard"
        userPrompt="Review {{tone}} [{{CLIPBOARD}}]"
        variableDefinitions={[
          {
            name: "tone",
            type: "select",
            options: ["fast", "deep"],
            required: true,
          },
        ]}
        mode="copy"
        onCopy={onCopy}
      />,
    );

    expect(screen.getByRole("radio", { name: "deep" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(clipboardInput).toHaveValue("");
    expect(readClipboardText).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
    await waitFor(() => {
      expect(onCopy).toHaveBeenCalledWith("Review deep []");
    });

    // 当变量定义实质变化（新增选项或切换模板）时，应正常重新初始化并读取剪贴板
    rerender(
      <VariableInputModal
        isOpen
        onClose={vi.fn()}
        promptId="prompt-signature-guard"
        userPrompt="Review {{tone}} [{{CLIPBOARD}}]"
        variableDefinitions={[
          {
            name: "tone",
            type: "select",
            options: ["fast", "deep", "ultra"],
            required: true,
          },
        ]}
        mode="copy"
        onCopy={onCopy}
      />,
    );

    await waitFor(() => {
      expect(readClipboardText).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("radio", { name: "ultra" })).toBeInTheDocument();
    });
    assertNoReactActWarnings(consoleErrorSpy);
  });

  it("preserves aiTest image attachments across structurally equivalent variableDefinitions rerenders", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error");
    const onAiTest = vi.fn();
    class ImmediateFileReader {
      result: string | null = null;
      onload: null | (() => void) = null;
      onerror: null | (() => void) = null;
      readAsDataURL(file: File): void {
        this.result = `data:${file.type};base64,ZmFrZS1pbWFnZQ==`;
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", ImmediateFileReader);

    try {
      const { rerender } = await renderWithI18n(
        <VariableInputModal
          isOpen
          onClose={vi.fn()}
          promptId="prompt-attachment-rerender-guard"
          userPrompt="Analyze {{tone}}"
          variableDefinitions={[
            {
              name: "tone",
              type: "select",
              options: ["fast", "deep"],
              required: true,
            },
          ]}
          mode="aiTest"
          onAiTest={onAiTest}
        />,
        { language: "zh" },
      );

      fireEvent.click(screen.getByRole("radio", { name: "deep" }));
      const fileInput = screen.getByLabelText(/添加图片/u);
      const imageFile = new File(["mock-image"], "sample.png", {
        type: "image/png",
      });
      await act(async () => {
        fireEvent.change(fileInput, {
          target: { files: [imageFile] },
        });
        await Promise.resolve();
      });

      expect(screen.getByText("sample.png")).toBeInTheDocument();

      // 父组件无关重渲染传入等价新数组引用，图片附件与已选选项均须保留
      rerender(
        <VariableInputModal
          isOpen
          onClose={vi.fn()}
          promptId="prompt-attachment-rerender-guard"
          userPrompt="Analyze {{tone}}"
          variableDefinitions={[
            {
              name: "tone",
              type: "select",
              options: ["fast", "deep"],
              required: true,
            },
          ]}
          mode="aiTest"
          onAiTest={onAiTest}
        />,
      );

      expect(screen.getByRole("radio", { name: "deep" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(screen.getByText("sample.png")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /AI 测试/u }));
      expect(onAiTest).toHaveBeenCalledTimes(1);
      const passedAttachments = onAiTest.mock.calls[0]?.[3] as Array<{
        name: string;
      }>;
      expect(passedAttachments).toHaveLength(1);
      expect(passedAttachments[0]?.name).toBe("sample.png");
      assertNoReactActWarnings(consoleErrorSpy);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const storeBackgroundRegressionCases: ReadonlyArray<{
    title: string;
    entryId: string;
    trigger: "collectFailure" | "latePreferences";
    clipboardNextValue: string;
    expectedCopiedText: string;
  }> = [
    {
      title:
        "preserves selected option and manual clipboard edit when collect fails during store try-out",
      entryId: "store-bg-collect-manual",
      trigger: "collectFailure",
      clipboardNextValue: STORE_CLIPBOARD_MANUAL,
      expectedCopiedText: "Review deep [MANUAL]",
    },
    {
      title:
        "preserves selected option and cleared clipboard input when collect fails during store try-out",
      entryId: "store-bg-collect-clear",
      trigger: "collectFailure",
      clipboardNextValue: "",
      expectedCopiedText: "Review deep []",
    },
    {
      title:
        "preserves selected option and manual clipboard edit when store preferences finish loading late",
      entryId: "store-bg-prefs-manual",
      trigger: "latePreferences",
      clipboardNextValue: STORE_CLIPBOARD_MANUAL,
      expectedCopiedText: "Review deep [MANUAL]",
    },
    {
      title:
        "preserves selected option and cleared clipboard input when store preferences finish loading late",
      entryId: "store-bg-prefs-clear",
      trigger: "latePreferences",
      clipboardNextValue: "",
      expectedCopiedText: "Review deep []",
    },
  ];

  for (const scenario of storeBackgroundRegressionCases) {
    it(scenario.title, async () => {
      const consoleErrorSpy = vi.spyOn(console, "error");
      const { summary, detail } = buildStoreClipboardEntry(scenario.entryId);
      const readClipboardText = vi.fn().mockResolvedValue(STORE_CLIPBOARD_ORIGINAL);
      const writeClipboardText = vi.fn().mockResolvedValue(undefined);
      const deferredInstall = createDeferred<PromptStoreInstallResult>();
      const deferredPrefs = createDeferred<MarketMirrorPreferences>();

      Object.defineProperty(window, "electron", {
        configurable: true,
        value: {
          ...originalElectron,
          readClipboardText,
        },
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: writeClipboardText,
        },
      });

      const listMock = vi.fn<() => Promise<PromptStoreListResponse>>().mockResolvedValue({
        items: [summary],
        installedIds: [],
        availableTags: ["review"],
        status: STORE_FETCH_STATUS,
      });
      const getDetailMock = vi
        .fn<() => Promise<PromptStoreEntryDetail | null>>()
        .mockResolvedValue(detail);
      const installMock = vi.fn(() => deferredInstall.promise);
      let getPreferencesMock = vi
        .fn<() => Promise<MarketMirrorPreferences>>()
        .mockResolvedValue({
          mirrorMode: "auto",
          upstreamAggregationEnabled: true,
        });
      if (scenario.trigger === "latePreferences") {
        getPreferencesMock = vi.fn(() => deferredPrefs.promise);
      }

      usePromptStore.setState({
        fetchPrompts: vi.fn().mockResolvedValue(undefined),
        selectPrompt: vi.fn(),
        returnToListView: vi.fn(),
      });

      Object.defineProperty(window, "api", {
        configurable: true,
        value: {
          promptStore: {
            list: listMock,
            search: listMock,
            getDetail: getDetailMock,
            install: installMock,
            listInstalledIds: vi.fn().mockResolvedValue([]),
          },
          market: {
            getPreferences: getPreferencesMock,
            setPreferences: vi.fn(),
            listUpstream: vi.fn(),
          },
        },
      });

      await renderWithI18n(<PromptStoreView />, {
        language: "zh",
        settleAsyncEffects: true,
      });

      const card = screen.getByTestId(`prompt-store-card-${scenario.entryId}`);
      await act(async () => {
        fireEvent.click(card);
        await Promise.resolve();
      });
      const tryButton = screen.getByTestId("prompt-store-try-button");

      if (scenario.trigger === "collectFailure") {
        fireEvent.click(screen.getByTestId("prompt-store-collect-button"));
        expect(installMock).toHaveBeenCalledTimes(1);
      }

      await act(async () => {
        fireEvent.click(tryButton);
        await Promise.resolve();
      });
      const clipboardInput = screen.getByLabelText("剪贴板动态内容");
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      expect(clipboardInput).toHaveValue(STORE_CLIPBOARD_ORIGINAL);

      const deepRadio = screen.getByRole("radio", { name: "deep" });
      fireEvent.click(deepRadio);
      fireEvent.change(clipboardInput, {
        target: { value: scenario.clipboardNextValue },
      });
      expect(deepRadio).toHaveAttribute("aria-checked", "true");
      expect(clipboardInput).toHaveValue(scenario.clipboardNextValue);
      expect(
        screen.getByText(scenario.expectedCopiedText),
      ).toBeInTheDocument();

      // 触发后台状态更新（收藏失败或偏好加载延迟返回），父组件重渲染绝不能重置表单或重读剪贴板
      if (scenario.trigger === "collectFailure") {
        await act(async () => {
          deferredInstall.reject(new Error("Network error during collect"));
          await Promise.resolve();
          await Promise.resolve();
        });
      } else {
        await act(async () => {
          deferredPrefs.resolve({
            mirrorMode: "mirror",
            upstreamAggregationEnabled: true,
          });
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      expect(screen.getByRole("radio", { name: "deep" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(screen.getByLabelText("剪贴板动态内容")).toHaveValue(
        scenario.clipboardNextValue,
      );
      expect(readClipboardText).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /复制结果/u }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(writeClipboardText).toHaveBeenCalledWith(
        scenario.expectedCopiedText,
      );
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      assertNoReactActWarnings(consoleErrorSpy);
    });
  }
});
