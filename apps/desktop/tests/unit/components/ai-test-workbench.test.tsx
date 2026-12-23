import type { FormEvent } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiTestModal } from "../../../src/renderer/components/prompt/AiTestModal";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n as renderTestI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";
import { savePromptVariableCache } from "../../../src/renderer/services/prompt-variable-cache";
import type { Prompt } from "@prompthub/shared/types";

async function renderWithI18n(
  ...args: Parameters<typeof renderTestI18n>
): Promise<Awaited<ReturnType<typeof renderTestI18n>>> {
  let result: Awaited<ReturnType<typeof renderTestI18n>>;
  await act(async () => {
    result = await renderTestI18n(...args);
  });
  return result!;
}

const publishNotificationMock = vi
  .fn()
  .mockResolvedValue({ success: true, delivery: "inApp" });
const chatCompletionMock = vi.fn();
const multiModelCompareMock = vi.fn();
const generateImageMock = vi.fn();
const DRAG_TEST_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mOYsnjHf0oww6gBowaMGjBcDAAAIk3uH0+RjJoAAAAASUVORK5CYII=";
const DRAG_TEST_TOKEN = "drag-staged://a4da8c3f-258e-421d-ab60-07bdb61a3cc2";
const SECOND_DRAG_TOKEN = "drag-staged://943b92fa-7696-46d3-8906-bca296749ef1";
const DRAG_TEST_REMOTE = "https://example.com/generated.png";
const GENERATED_DRAG_CASES = Object.freeze([
  {
    result: { url: DRAG_TEST_REMOTE },
    source: DRAG_TEST_REMOTE,
    kind: "HTTPS",
  },
  {
    result: { b64_json: DRAG_TEST_PNG },
    source: "data:image/png;base64," + DRAG_TEST_PNG,
    kind: "Base64",
  },
]);

vi.mock("../../../src/renderer/services/ai", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/renderer/services/ai")>();
  return {
    ...actual,
    chatCompletion: (...args: unknown[]) => chatCompletionMock(...args),
    multiModelCompare: (...args: unknown[]) => multiModelCompareMock(...args),
    generateImage: (...args: unknown[]) => generateImageMock(...args),
  };
});

const prompt: Prompt = {
  id: "prompt-1",
  title: "Screenshot Analyzer",
  systemPrompt: "You inspect product screenshots.",
  userPrompt: "Describe {{feature}} in the attached image.",
  variables: [],
  tags: [],
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  createdAt: new Date("2026-05-01T00:00:00.000Z").toISOString(),
  updatedAt: new Date("2026-05-01T00:00:00.000Z").toISOString(),
};

class MockFileReader {
  result: string | null = null;
  onload: null | (() => void) = null;
  onerror: null | (() => void) = null;

  readAsDataURL(file: File) {
    this.result = `data:${file.type};base64,ZmFrZS1pbWFnZQ==`;
    this.onload?.();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

function expectButtonIconsHidden(button: HTMLElement) {
  for (const icon of button.querySelectorAll("svg")) {
    expect(
      icon.getAttribute("aria-hidden") === "true" ||
        Boolean(icon.closest("[aria-hidden='true']")),
    ).toBe(true);
  }
}

function expectRenderedButtonsNonSubmit() {
  for (const button of screen.getAllByRole("button")) {
    expect(button).toHaveAttribute("type", "button");
    expectButtonIconsHidden(button);
  }
}

describe("AiTestModal workbench", () => {
  it("remembers edited variables on reopen, shares modes, and isolates prompts", async () => {
    savePromptVariableCache("remember-a", { feature: "Previous value" });
    const view = (id: string, isOpen = true) => (
      <ToastProvider>
        <AiTestModal
          isOpen={isOpen}
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id,
            userPrompt: "Describe {{feature:Default value}}",
          }}
        />
      </ToastProvider>
    );
    const { rerender } = await renderWithI18n(view("remember-a"), {
      language: "en",
    });
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Previous value",
    );
    fireEvent.change(screen.getByRole("textbox", { name: "{{feature}}" }), {
      target: { value: "Edited $& value" },
    });
    fireEvent.click(screen.getByRole("tab", { name: "Multi-Model Compare" }));
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Edited $& value",
    );
    rerender(view("remember-a", false));
    rerender(view("remember-a"));
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Edited $& value",
    );
    rerender(view("remember-b"));
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Default value",
    );
    rerender(view("remember-a"));
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Edited $& value",
    );
    fireEvent.click(screen.getByRole("tab", { name: "AI Test" }));
    fireEvent.click(screen.getByRole("button", { name: "AI Test" }));
    await waitFor(() =>
      expect(chatCompletionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([
          { role: "user", content: "Describe Edited $& value" },
        ]),
        expect.anything(),
      ),
    );
  });

  it("keeps variable input usable and reports a cache write failure", async () => {
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    fireEvent.change(screen.getByRole("textbox", { name: "{{feature}}" }), {
      target: { value: "Unsaved input" },
    });
    expect(screen.getByRole("textbox", { name: "{{feature}}" })).toHaveValue(
      "Unsaved input",
    );
    expect(
      screen.getByText(
        "Could not remember variable values. You can still run this test.",
      ),
    ).toBeInTheDocument();
  });
  it.each(["JSON Mode", "JSON Schema"])(
    "uses %s for comparison and saves its history snapshot",
    async (format) => {
      await renderWithI18n(
        <ToastProvider>
          <AiTestModal
            isOpen
            onClose={vi.fn()}
            prompt={prompt}
            initialMode="compare"
          />
        </ToastProvider>,
        { language: "en" },
      );
      fireEvent.click(screen.getByRole("button", { name: format }));
      const schema =
        '{"type":"object","properties":{"answer":{"type":"string"}}}';
      if (format === "JSON Schema") {
        fireEvent.change(screen.getByLabelText("Schema Name"), {
          target: { value: "answer" },
        });
        fireEvent.change(screen.getByLabelText("Schema Definition"), {
          target: { value: schema },
        });
      }
      fireEvent.click(screen.getByRole("button", { name: "gpt-4o-mini" }));
      fireEvent.click(screen.getByRole("button", { name: "claude-sonnet" }));
      fireEvent.click(screen.getByRole("button", { name: "Run Comparison" }));
      await waitFor(() => expect(multiModelCompareMock).toHaveBeenCalled());
      const responseFormat =
        format === "JSON Mode"
          ? { type: "json_object" }
          : {
              type: "json_schema",
              jsonSchema: {
                name: "answer",
                strict: true,
                schema: JSON.parse(schema),
              },
            };
      expect(multiModelCompareMock.mock.calls[0][2]).toMatchObject({
        stream: true,
        responseFormat,
      });
      await waitFor(() =>
        expect(window.api.prompt.testHistory.add).toHaveBeenCalledWith(
          expect.objectContaining({
            mode: "compare",
            outputFormat:
              format === "JSON Mode"
                ? "json_object"
                : `json_schema: answer\n${schema}`,
          }),
        ),
      );
    },
  );
  it("keeps current results while browsing the independent history tab", async () => {
    const run = {
      id: "run-1",
      promptId: prompt.id,
      promptVersion: 1,
      createdAt: Date.parse("2026-10-17T06:32:00Z"),
      mode: "single" as const,
      systemPrompt: "Saved system",
      userPrompt: "Saved input",
      outputFormat: "text",
      attachmentNames: [],
      results: [
        {
          model: "saved-model",
          provider: "openai",
          success: true,
          response: "Saved response",
          thinkingContent: "",
          error: "",
          latency: 25,
        },
      ],
    };
    vi.mocked(window.api.prompt.testHistory.list).mockResolvedValue({
      ok: true,
      data: [
        {
          id: run.id,
          createdAt: run.createdAt,
          mode: "single",
          models: ["saved-model"],
          resultCount: 1,
          successCount: 1,
        },
      ],
    });
    vi.mocked(window.api.prompt.testHistory.get).mockResolvedValue({
      ok: true,
      data: run,
    });
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "AI Test" }).at(-1)!);
    await waitFor(() =>
      expect(screen.getByText("analysis done")).toBeVisible(),
    );
    expect(
      screen.queryByRole("navigation", { name: "Test history" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Test history" }));
    fireEvent.click(await screen.findByRole("button", { name: /saved-model/ }));
    expect(await screen.findByText("Saved response")).toBeVisible();
    expect(screen.getByRole("tab", { name: "Test history" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(screen.getByRole("tab", { name: "AI Test" }));
    expect(screen.getByText("analysis done")).toBeVisible();
    expect(chatCompletionMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the successful response visible when history storage fails", async () => {
    vi.mocked(window.api.prompt.testHistory.add).mockResolvedValue({
      ok: false,
      error: "Storage unavailable",
    });
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "AI Test" }).at(-1)!);
    await waitFor(() =>
      expect(screen.getByText("analysis done")).toBeInTheDocument(),
    );
    expect(
      screen.getByText("Test result could not be saved to history."),
    ).toBeInTheDocument();
    expect(window.api.prompt.testHistory.add).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    publishNotificationMock.mockResolvedValue({
      success: true,
      delivery: "inApp",
    });
    installWindowMocks({
      electron: {
        applicationNotifications: {
          publish: publishNotificationMock,
          onFeedback: vi.fn(() => () => undefined),
        },
        readImageBase64: vi.fn().mockResolvedValue("c2F2ZWQtcmVmZXJlbmNl"),
      },
    });

    vi.stubGlobal("FileReader", MockFileReader as unknown as typeof FileReader);

    useSettingsStore.setState({
      aiProvider: "openai",
      aiApiProtocol: "openai",
      aiApiKey: "legacy-key",
      aiApiUrl: "https://example.com/v1",
      aiModel: "legacy-chat",
      aiProviders: [
        {
          id: "provider-image",
          name: "我的生图供应商",
          provider: "openai",
          apiProtocol: "openai",
          apiKey: "image-key",
          apiUrl: "https://example.com/v1",
        },
      ],
      aiModels: [
        {
          id: "chat-default",
          type: "chat",
          provider: "openai",
          apiProtocol: "openai",
          apiKey: "chat-key",
          apiUrl: "https://example.com/v1",
          model: "gpt-4o-mini",
          isDefault: true,
        },
        {
          id: "chat-compare",
          type: "chat",
          provider: "openai",
          apiProtocol: "openai",
          apiKey: "chat-key-2",
          apiUrl: "https://example.com/v1",
          model: "claude-sonnet",
        },
        {
          id: "image-default",
          type: "image",
          provider: "openai",
          apiProtocol: "openai",
          apiKey: "image-key",
          apiUrl: "https://example.com/v1",
          model: "gpt-image-1",
          isDefault: true,
        },
      ],
      scenarioModelDefaults: {
        promptTest: "chat-default",
        imageTest: "image-default",
      },
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    chatCompletionMock.mockResolvedValue({
      content: "analysis done",
      thinkingContent: "",
    });
    multiModelCompareMock.mockResolvedValue({
      messages: [],
      results: [
        {
          id: "chat-default",
          success: true,
          response: "result-a",
          thinkingContent: "",
          latency: 10,
          model: "gpt-4o-mini",
          provider: "openai",
        },
        {
          id: "chat-compare",
          success: true,
          response: "result-b",
          thinkingContent: "",
          latency: 12,
          model: "claude-sonnet",
          provider: "openai",
        },
      ],
      totalTime: 22,
    });
    generateImageMock.mockResolvedValue({
      data: [{ url: "https://example.com/generated.png" }],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("renders compare mode and attachment entry for text prompts", async () => {
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="compare"
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(screen.getByText("Screenshot Analyzer")).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "Multi-Model Compare" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Test Attachments")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add Images" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Test Image" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("{{feature}}")).toBeInTheDocument();
    expect(document.querySelector("aside")).toHaveClass("animate-in");
    expect(document.querySelector("aside")).toHaveClass(
      "slide-in-from-right-8",
    );
  });

  it("keeps AI test actions non-submit with decorative icons hidden", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });

    const { unmount } = await renderWithI18n(
      <ToastProvider>
        <form onSubmit={onSubmit}>
          <AiTestModal
            isOpen
            onClose={vi.fn()}
            prompt={prompt}
            initialMode="single"
          />
        </form>
      </ToastProvider>,
      { language: "en" },
    );

    expectRenderedButtonsNonSubmit();

    await user.click(screen.getByRole("tab", { name: "Multi-Model Compare" }));
    expect(
      screen.getByRole("tab", { name: "Multi-Model Compare" }),
    ).toHaveAttribute("aria-selected", "true");
    expectRenderedButtonsNonSubmit();

    unmount();

    await renderWithI18n(
      <ToastProvider>
        <form onSubmit={onSubmit}>
          <AiTestModal
            isOpen
            onClose={vi.fn()}
            onAddImage={vi.fn()}
            prompt={{
              ...prompt,
              id: "image-prompt-actions",
              promptType: "image",
              images: ["reference.png"],
            }}
          />
        </form>
      </ToastProvider>,
      { language: "en" },
    );

    expectRenderedButtonsNonSubmit();
    const selectedReferenceButton = screen.getByRole("button", {
      name: "Deselect reference image reference.png",
    });
    expect(selectedReferenceButton).toHaveAttribute("aria-pressed", "true");

    await user.click(selectedReferenceButton);

    expect(
      screen.getByRole("button", {
        name: "Select reference image reference.png",
      }),
    ).toHaveAttribute("aria-pressed", "false");

    await user.click(
      screen.getAllByRole("button", { name: "Test Image" }).at(-1)!,
    );
    expect(
      await screen.findByRole("img", { name: "Generated 1" }),
    ).toBeInTheDocument();
    expectRenderedButtonsNonSubmit();

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("renders unsafe AI response markdown links as text", async () => {
    const user = userEvent.setup();
    chatCompletionMock.mockResolvedValueOnce({
      content:
        "[bad](javascript:alert(1)) [file](file:///etc/passwd) [ok](https://example.com/docs)",
      thinkingContent: "",
    });

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="single"
        />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);

    await waitFor(() => {
      expect(screen.getByText("bad")).toBeInTheDocument();
    });

    expect(screen.getByText("bad").closest("a")).toBeNull();
    expect(screen.getByText("file").closest("a")).toBeNull();
    expect(screen.getByRole("link", { name: "ok" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    );
  });

  it("shows image-only workbench controls for image prompts", async () => {
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-1",
            promptType: "image",
            images: ["reference.png"],
          }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(screen.getByRole("tab", { name: "Test Image" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("button", { name: "Test Image" })).toBeVisible();
    expect(
      screen.queryByRole("tab", { name: "Multi-Model Compare" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Reference Images")).toBeInTheDocument();
    expect(
      screen.getByText("Select existing reference images"),
    ).toBeInTheDocument();
    expect(screen.getByText("Selected")).toBeInTheDocument();
  });

  it("uses localized prompt labels in zh interface", async () => {
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-zh",
            promptType: "image",
            images: ["reference.png"],
          }}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByText("用户提示词")).toBeInTheDocument();
    expect(screen.getByText("参考图片")).toBeInTheDocument();
    expect(screen.getByText("已选择")).toBeInTheDocument();
    expect(screen.getByText("模型: gpt-image-1")).toBeInTheDocument();
    expect(screen.getByText("服务提供商: 我的生图供应商")).toBeInTheDocument();
  });

  it("renders generated images in the image test panel", async () => {
    const user = userEvent.setup();

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-success",
            promptType: "image",
          }}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await user.click(
      screen.getAllByRole("button", { name: "测试生图" }).at(-1)!,
    );

    const generatedImage = await screen.findByRole("img", {
      name: "Generated 1",
    });
    expect(generatedImage).toHaveAttribute(
      "src",
      "https://example.com/generated.png",
    );
  });

  it("filters unsafe generated image URLs before rendering", async () => {
    const user = userEvent.setup();
    generateImageMock.mockResolvedValue({
      data: [{ url: "javascript:alert(1)" }, { url: "file:///tmp/image.png" }],
    });

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-unsafe-url",
            promptType: "image",
          }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(
      screen.getAllByRole("button", { name: "Test Image" }).at(-1)!,
    );

    expect(
      await screen.findByText(
        "The image generation endpoint returned no image",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("img", { name: "Generated 1" }),
    ).not.toBeInTheDocument();
  });

  it("downloads safe generated image URLs before adding them to the prompt", async () => {
    const user = userEvent.setup();
    const onAddImage = vi.fn();
    const downloadImage = vi.fn().mockResolvedValue("generated-local.png");
    window.electron.downloadImage = downloadImage;

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          onAddImage={onAddImage}
          prompt={{
            ...prompt,
            id: "image-prompt-add-safe-url",
            promptType: "image",
          }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(
      screen.getAllByRole("button", { name: "Test Image" }).at(-1)!,
    );
    expect(
      await screen.findByRole("img", { name: "Generated 1" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add to Prompt" }));

    expect(downloadImage).toHaveBeenCalledWith(
      "https://example.com/generated.png",
    );
    expect(onAddImage).toHaveBeenCalledWith("generated-local.png");
  });

  /**
   * 挂载完整弹窗并走真实生成入口，避免直接构造子组件的本地文件绕过上游筛选。
   * @throws {Error} 生成按钮或预览未渲染时断言失败。
   */
  async function mountDragResult() {
    const add = vi.fn();
    const drag = vi.fn();
    window.electron.startImageDrag = drag;
    window.electron.downloadImage = vi.fn().mockResolvedValue("saved.png");
    window.electron.saveImageBase64 = vi.fn().mockResolvedValue(true);
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          onAddImage={add}
          prompt={{ ...prompt, promptType: "image" }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const run = screen.getAllByRole("button", { name: "Test Image" }).at(-1)!;
    await act(async () => {
      fireEvent.click(run);
    });
    const image = screen.getByRole("img", { name: "Generated 1" });
    return { add, drag, image, run };
  }

  it.each(GENERATED_DRAG_CASES)(
    "$kind 生图仅在暂存完成后允许拖出，添加到提示词仍使用原始结果",
    async ({ result, source, kind }) => {
      const pending = createDeferred<string | null>();
      const stage = vi.fn().mockReturnValue(pending.promise);
      window.electron.stageImageDrag = stage;
      generateImageMock.mockResolvedValue({ data: [result] });
      const { add, drag, image } = await mountDragResult();
      expect(stage).toHaveBeenCalledWith(source);
      expect(image).toHaveAttribute("src", source);
      expect(image).toHaveAttribute("draggable", "false");
      fireEvent.dragStart(image);
      expect(drag).not.toHaveBeenCalled();

      await act(async () => pending.resolve(DRAG_TEST_TOKEN));
      expect(image).toHaveAttribute("draggable", "true");
      expect(fireEvent.dragStart(image)).toBe(false);
      expect(drag).toHaveBeenCalledWith(DRAG_TEST_TOKEN);
      expect(window.electron.downloadImage).not.toHaveBeenCalled();
      expect(window.electron.saveImageBase64).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Add to Prompt" }));
      });
      expect(add).toHaveBeenCalledTimes(1);
      if (kind === "HTTPS") {
        expect(window.electron.downloadImage).toHaveBeenCalledWith(source);
        expect(add).toHaveBeenCalledWith("saved.png");
      } else {
        expect(window.electron.saveImageBase64).toHaveBeenCalledWith(
          add.mock.calls[0][0],
          DRAG_TEST_PNG,
        );
      }
      expect(stage).toHaveBeenCalledTimes(1);
      fireEvent.error(image);
      expect(image).toHaveAttribute("draggable", "false");
      fireEvent.dragStart(image);
      expect(drag).toHaveBeenCalledTimes(1);
    },
  );

  it.each(GENERATED_DRAG_CASES)(
    "$kind 暂存被拒或出错不开放原地址，仍可保存",
    async ({ result, kind }) => {
      const stage = vi.fn().mockResolvedValue(null);
      if (kind === "HTTPS") {
        stage.mockRejectedValue(new Error("staging unavailable"));
      }
      window.electron.stageImageDrag = stage;
      generateImageMock.mockResolvedValue({ data: [result] });
      const { add, drag, image } = await mountDragResult();
      expect(stage).toHaveBeenCalledTimes(1);
      expect(image).toHaveAttribute("draggable", "false");
      fireEvent.dragStart(image);
      expect(drag).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Add to Prompt" }));
      });
      expect(add).toHaveBeenCalledTimes(1);
    },
  );

  it("多图暂存逆序完成时只启用各自已就绪的令牌", async () => {
    const first = createDeferred<string | null>();
    const second = createDeferred<string | null>();
    const stage = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    window.electron.stageImageDrag = stage;
    generateImageMock.mockResolvedValue({
      data: GENERATED_DRAG_CASES.map(({ result }) => result),
    });

    const { image, drag } = await mountDragResult();
    const next = screen.getByRole("img", { name: "Generated 2" });
    expect(stage).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(SECOND_DRAG_TOKEN));
    expect(image).toHaveAttribute("draggable", "false");
    expect(next).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(next);
    expect(drag).toHaveBeenLastCalledWith(SECOND_DRAG_TOKEN);

    await act(async () => first.resolve(DRAG_TEST_TOKEN));
    fireEvent.dragStart(image);
    expect(drag).toHaveBeenLastCalledWith(DRAG_TEST_TOKEN);
    fireEvent.dragStart(next);
    expect(drag).toHaveBeenLastCalledWith(SECOND_DRAG_TOKEN);
  });

  it("重新生图时忽略上一轮迟到的暂存令牌，即便结果地址相同", async () => {
    const stale = createDeferred<string | null>();
    const stage = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(null);
    window.electron.stageImageDrag = stage;
    const { run, drag } = await mountDragResult();
    await act(async () => {
      fireEvent.click(run);
    });
    expect(stage).toHaveBeenCalledTimes(2);
    await act(async () => stale.resolve(DRAG_TEST_TOKEN));
    const next = screen.getByRole("img", { name: "Generated 1" });
    expect(next).toHaveAttribute("draggable", "false");
    fireEvent.dragStart(next);
    expect(drag).not.toHaveBeenCalled();
  });

  it("已选和未选的缺图按钮只读出安全文件名或序号", async () => {
    const images = [
      "/fixture/private-dir/lost.png",
      "C:\\private-dir\\",
      "data:image/png;base64,YQ==",
    ];
    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{ ...prompt, promptType: "image", images }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    for (const name of ["lost.png", "#2", "#3"]) {
      const button = screen.getByRole("button", {
        name: "Deselect reference image " + name,
      });
      fireEvent.error(button.querySelector("img")!);
      expect(button).toHaveAttribute("aria-pressed", "true");
      expect(button.outerHTML).not.toContain("private-dir");
      fireEvent.click(button);
      expect(button).toHaveAttribute("aria-label", "Select reference image " + name);
      expect(button).toHaveAttribute("aria-pressed", "false");
    }
  });

  it("cleans up generated image download links when the browser click fails", async () => {
    const user = userEvent.setup();
    const blob = new Blob(["image"], { type: "image/png" });
    const fetchMock = vi.fn().mockResolvedValue({
      blob: vi.fn().mockResolvedValue(blob),
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn().mockReturnValue("blob:ai-generated-image"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
      throw new Error("blocked download click");
    });

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-download-cleanup",
            promptType: "image",
          }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(
      screen.getAllByRole("button", { name: "Test Image" }).at(-1)!,
    );
    expect(
      await screen.findByRole("img", { name: "Generated 1" }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Download" }));

    await waitFor(() => {
      expect(screen.getByText("Download failed")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith("https://example.com/generated.png");
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:ai-generated-image");
    expect(
      document.querySelectorAll("a[download='generated-image-1.png']"),
    ).toHaveLength(0);
  });

  it("keeps image generation failure details visible in the image test panel", async () => {
    const user = userEvent.setup();
    generateImageMock.mockRejectedValue(new Error("Failed to fetch"));

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "image-prompt-error",
            promptType: "image",
          }}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await user.click(
      screen.getAllByRole("button", { name: "测试生图" }).at(-1)!,
    );

    expect(await screen.findByText("生图失败")).toBeInTheDocument();
    expect(screen.getByText("Failed to fetch")).toBeInTheDocument();
  });

  it("passes uploaded chat attachments to single-model tests for text prompts", async () => {
    const user = userEvent.setup();

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );

    const input = screen.getByLabelText("Add Images") as HTMLInputElement;
    const file = new File(["fake-image"], "diagram.png", { type: "image/png" });
    await user.upload(input, file);

    await waitFor(() => {
      expect(screen.getByText("diagram.png")).toBeInTheDocument();
    });

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);

    await waitFor(() => {
      expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    });

    await waitFor(() =>
      expect(publishNotificationMock).toHaveBeenCalledWith(
        expect.objectContaining({ category: "promptTest", outcome: "success" }),
      ),
    );
    const messages = chatCompletionMock.mock.calls[0][1] as Array<{
      role: string;
      content: unknown;
    }>;
    const userMessage = messages.find((message) => message.role === "user");

    expect(Array.isArray(userMessage?.content)).toBe(true);
    expect(userMessage?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({
          type: "image_url",
          image_url: expect.objectContaining({
            url: expect.stringContaining(
              "data:image/png;base64,ZmFrZS1pbWFnZQ==",
            ),
          }),
        }),
      ]),
    );
  });

  it("normalizes default-value variables before running a single-model test", async () => {
    const user = userEvent.setup();

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={{
            ...prompt,
            id: "prompt-default-variable",
            userPrompt: "Describe {{feature:checkout flow}} in detail.",
          }}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(screen.getByText("{{feature}}")).toBeInTheDocument();
    expect(
      screen.getByText("Describe checkout flow in detail."),
    ).toBeInTheDocument();

    await user.clear(screen.getByDisplayValue("checkout flow"));
    await user.type(
      screen.getByPlaceholderText("Enter value"),
      "settings panel",
    );

    expect(
      screen.getByText("Describe settings panel in detail."),
    ).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);

    await waitFor(() => {
      expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    });

    const messages = chatCompletionMock.mock.calls[0][1] as Array<{
      role: string;
      content: string;
    }>;

    expect(messages.find((message) => message.role === "user")?.content).toBe(
      "Describe settings panel in detail.",
    );
  });

  it("ignores stale single-model responses after close and reopen", async () => {
    const user = userEvent.setup();
    const singleResponse = createDeferred<{
      content: string;
      thinkingContent: string;
    }>();
    const handleSaveResponse = vi.fn();
    chatCompletionMock.mockReturnValue(singleResponse.promise);

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          onSaveResponse={handleSaveResponse}
          prompt={prompt}
        />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);

    await waitFor(() => {
      expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    });

    rerender(
      <ToastProvider>
        <AiTestModal
          isOpen={false}
          onClose={vi.fn()}
          onSaveResponse={handleSaveResponse}
          prompt={prompt}
        />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          onSaveResponse={handleSaveResponse}
          prompt={prompt}
        />
      </ToastProvider>,
    );

    await act(async () => {
      singleResponse.resolve({
        content: "stale single-model answer",
        thinkingContent: "",
      });
      await Promise.resolve();
    });

    expect(
      screen.queryByText("stale single-model answer"),
    ).not.toBeInTheDocument();
    expect(window.api.prompt.testHistory.add).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: prompt.id,
        results: [
          expect.objectContaining({
            response: "stale single-model answer",
            success: true,
          }),
        ],
      }),
    );
    expect(handleSaveResponse).not.toHaveBeenCalled();
    expect(publishNotificationMock).not.toHaveBeenCalled();
  });

  it("clears the copy response feedback timer when unmounted after copying", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const user = userEvent.setup();

    const { unmount } = await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);
    await waitFor(() => {
      expect(screen.getByText("analysis done")).toBeInTheDocument();
    });

    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Response" }));
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("analysis done");
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2000);

    clearTimeoutSpy.mockClear();
    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(expect.anything());
  });

  it("does not schedule copy feedback when closed before clipboard write finishes", async () => {
    const clipboardWrite = createDeferred<void>();
    vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(
      clipboardWrite.promise,
    );
    const user = userEvent.setup();

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
      { language: "en" },
    );

    await user.click(screen.getAllByRole("button", { name: "AI Test" })[0]);
    await waitFor(() => {
      expect(screen.getByText("analysis done")).toBeInTheDocument();
    });

    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");

    fireEvent.click(screen.getByRole("button", { name: "Copy Response" }));

    rerender(
      <ToastProvider>
        <AiTestModal isOpen={false} onClose={vi.fn()} prompt={prompt} />
      </ToastProvider>,
    );

    await act(async () => {
      clipboardWrite.resolve();
      await Promise.resolve();
    });

    expect(
      setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 2000),
    ).toHaveLength(0);
  });

  it("passes uploaded chat attachments to compare mode for text prompts", async () => {
    const user = userEvent.setup();

    await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="compare"
        />
      </ToastProvider>,
      { language: "en" },
    );

    const input = screen.getByLabelText("Add Images") as HTMLInputElement;
    const file = new File(["fake-image"], "diagram.png", { type: "image/png" });
    await user.upload(input, file);

    await waitFor(() => {
      expect(screen.getByText("diagram.png")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "gpt-4o-mini" }));
    await user.click(screen.getByRole("button", { name: "claude-sonnet" }));
    await user.click(screen.getByRole("button", { name: "Run Comparison" }));

    await waitFor(() => {
      expect(multiModelCompareMock).toHaveBeenCalledTimes(1);
    });

    const messages = multiModelCompareMock.mock.calls[0][1] as Array<{
      role: string;
      content: unknown;
    }>;
    const userMessage = messages.find((message) => message.role === "user");

    expect(Array.isArray(userMessage?.content)).toBe(true);
    expect(userMessage?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text" }),
        expect.objectContaining({
          type: "image_url",
          image_url: expect.objectContaining({
            url: expect.stringContaining(
              "data:image/png;base64,ZmFrZS1pbWFnZQ==",
            ),
          }),
        }),
      ]),
    );
  }, 30000);

  it("ignores stale compare results after close and reopen", async () => {
    const compareResponse = createDeferred<{
      messages: unknown[];
      results: Array<{
        id: string;
        success: boolean;
        response: string;
        thinkingContent: string;
        latency: number;
        model: string;
        provider: string;
      }>;
      totalTime: number;
    }>();
    multiModelCompareMock.mockReturnValue(compareResponse.promise);

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="compare"
        />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: "gpt-4o-mini" }));
    fireEvent.click(screen.getByRole("button", { name: "claude-sonnet" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run Comparison" }));
      await Promise.resolve();
    });
    expect(multiModelCompareMock).toHaveBeenCalledTimes(1);

    rerender(
      <ToastProvider>
        <AiTestModal
          isOpen={false}
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="compare"
        />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <AiTestModal
          isOpen
          onClose={vi.fn()}
          prompt={prompt}
          initialMode="compare"
        />
      </ToastProvider>,
    );

    await act(async () => {
      compareResponse.resolve({
        messages: [],
        results: [
          {
            id: "chat-default",
            success: true,
            response: "stale compare answer",
            thinkingContent: "",
            latency: 10,
            model: "gpt-4o-mini",
            provider: "openai",
          },
        ],
        totalTime: 10,
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("stale compare answer")).not.toBeInTheDocument();
    expect(window.api.prompt.testHistory.add).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: prompt.id,
        mode: "compare",
        results: [
          expect.objectContaining({
            response: "stale compare answer",
            success: true,
          }),
        ],
      }),
    );
  });

  it("ignores stale generated images after close and reopen", async () => {
    const imageResponse = createDeferred<{
      data: Array<{ url?: string; b64_json?: string }>;
    }>();
    generateImageMock.mockReturnValue(imageResponse.promise);

    const imagePrompt: Prompt = {
      ...prompt,
      id: "image-prompt-stale-result",
      promptType: "image",
    };

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={imagePrompt} />
      </ToastProvider>,
      { language: "zh" },
    );

    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", { name: "测试生图" }).at(-1)!,
      );
      await Promise.resolve();
    });
    expect(generateImageMock).toHaveBeenCalledTimes(1);

    rerender(
      <ToastProvider>
        <AiTestModal isOpen={false} onClose={vi.fn()} prompt={imagePrompt} />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <AiTestModal isOpen onClose={vi.fn()} prompt={imagePrompt} />
      </ToastProvider>,
    );

    await act(async () => {
      imageResponse.resolve({
        data: [{ url: "https://example.com/stale-generated.png" }],
      });
      await Promise.resolve();
    });

    expect(
      screen.queryByRole("img", { name: "Generated 1" }),
    ).not.toBeInTheDocument();
  });
});
