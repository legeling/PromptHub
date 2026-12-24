import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreatePromptModal } from "../../../src/renderer/components/prompt/CreatePromptModal";
import { ImagePromptReverseModal } from "../../../src/renderer/components/prompt/ImagePromptReverseModal";
import {
  detectImageGenerationMetadata,
  mergeImageMetadataNotes,
} from "../../../src/renderer/components/prompt/image-generation-metadata-format";
import { buildOfflineReverseDraft } from "../../../src/renderer/components/prompt/image-prompt-reverse-utils";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const chatCompletionMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/renderer/services/ai", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/renderer/services/ai")>();
  return {
    ...actual,
    chatCompletion: (...args: unknown[]) => chatCompletionMock(...args),
  };
});

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_IHDR_DATA = new Uint8Array([
  0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0,
]);
const PNG_MINIMAL_IDAT_DATA = new Uint8Array([120, 156, 99, 96, 0, 0, 0, 2, 0, 1]);
const PNG_CRC_PLACEHOLDER = new Uint8Array([0, 0, 0, 0]);
const COMFYUI_LARGE_SEED = "9223372036854775813";

/**
 * 构造标准 PNG 二进制数据块（Length + Type + Data + CRC）。
 * @throws {never} 本测试夹具函数不主动抛出异常
 */
function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let index = 0; index < 4; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  chunk.set(PNG_CRC_PLACEHOLDER, 8 + data.length);
  return chunk;
}

/**
 * 构造包含可选 tEXt 块的完整有效 PNG 二进制字节（含 IHDR、IDAT、IEND）。
 * @throws {never} 本测试夹具函数不主动抛出异常
 */
function buildPngWithTextChunks(
  entries: Array<{ keyword: string; text: string }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [
    PNG_SIGNATURE,
    buildPngChunk("IHDR", PNG_IHDR_DATA),
  ];

  for (const entry of entries) {
    const keywordBytes = encoder.encode(entry.keyword);
    const textBytes = encoder.encode(entry.text);
    const payload = new Uint8Array(keywordBytes.length + 1 + textBytes.length);
    payload.set(keywordBytes, 0);
    payload[keywordBytes.length] = 0;
    payload.set(textBytes, keywordBytes.length + 1);
    chunks.push(buildPngChunk("tEXt", payload));
  }

  chunks.push(buildPngChunk("IDAT", PNG_MINIMAL_IDAT_DATA));
  chunks.push(buildPngChunk("IEND", new Uint8Array(0)));

  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }

  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/**
 * 将 Uint8Array 编码为 Base64 字符串，供 FileReader 与 preload mock 使用。
 * @throws {never} 本测试夹具函数不主动抛出异常
 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return globalThis.btoa(binary);
}

/**
 * 创建带真实二进制字节和 `arrayBuffer()` 支持的测试图片 File 对象。
 * @throws {never} 本测试夹具函数不主动抛出异常
 */
function createBinaryImageFile(
  bytes: Uint8Array,
  fileName: string,
  mimeType = "image/png",
): File {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy], fileName, { type: mimeType });
  Object.defineProperty(file, "arrayBuffer", {
    configurable: true,
    value: vi.fn().mockResolvedValue(copy.buffer),
  });
  return file;
}

function buildA1111PngBytes(
  positivePrompt = "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
): Uint8Array {
  const parametersText = [
    positivePrompt,
    "Negative prompt: blurry, lowres, watermark",
    "Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 7, Seed: 123456789, Size: 1024x1536, Model: /Users/demo/models/realvisxlV40.safetensors",
  ].join("\n");
  return buildPngWithTextChunks([
    {
      keyword: "parameters",
      text: parametersText,
    },
  ]);
}

function buildComfyUiPngBytes(): Uint8Array {
  const graphJson = JSON.stringify({
    "1": {
      class_type: "CheckpointLoaderSimple",
      inputs: {
        ckpt_name: "sdxl/juggernautXL.safetensors",
      },
    },
    "2": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: "cinematic misty pine forest, golden sunrise",
        clip: ["1", 1],
      },
    },
    "3": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: "oversaturated, noise",
        clip: ["1", 1],
      },
    },
    "4": {
      class_type: "EmptyLatentImage",
      inputs: {
        width: 1152,
        height: 896,
      },
    },
    "5": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["2", 0],
        negative: ["3", 0],
        latent_image: ["4", 0],
        seed: 0,
        steps: 30,
        cfg: 6.5,
        sampler_name: "euler",
        scheduler: "normal",
      },
    },
  }).replace('"seed":0', `"seed":${COMFYUI_LARGE_SEED}`);

  return buildPngWithTextChunks([
    {
      keyword: "prompt",
      text: graphJson,
    },
  ]);
}

function buildSwarmUiPngBytes(): Uint8Array {
  const swarmJson = JSON.stringify({
    sui_image_params: {
      prompt: "isometric cozy tea house, warm lantern light",
      negativeprompt: "harsh shadows, clutter",
      model: "flux/flux1-dev.safetensors",
      steps: 24,
      cfgscale: 5.5,
      seed: 987654321,
      width: 1024,
      height: 1024,
      sampler: "euler",
      scheduler: "simple",
    },
  });
  return buildPngWithTextChunks([
    {
      keyword: "parameters",
      text: swarmJson,
    },
  ]);
}

function buildOrdinaryPngBytes(): Uint8Array {
  return buildPngWithTextChunks([]);
}

function buildTruncatedMalformedPngBytes(): Uint8Array {
  const full = buildA1111PngBytes();
  return full.slice(0, full.length - 20);
}

function resetStoresWithoutVisionKey(): void {
  installWindowMocks();
  window.electron.saveImageBase64 = vi.fn().mockResolvedValue(true);
  window.electron.saveImageBuffer = vi
    .fn()
    .mockResolvedValue("saved-meta-image.png");
  useFolderStore.setState({
    folders: [],
    selectedFolderId: null,
    expandedIds: new Set(),
    unlockedFolderIds: new Set(),
  } as Partial<ReturnType<typeof useFolderStore.getState>>);
  usePromptStore.setState({
    prompts: [],
    selectedId: null,
    selectedIds: [],
  } as Partial<ReturnType<typeof usePromptStore.getState>>);
  useSettingsStore.setState({
    aiModels: [],
    aiApiKey: "",
    aiApiUrl: "",
    aiModel: "",
    scenarioModelDefaults: {},
    modelRouteDefaults: {},
    promptTagCatalog: [],
    sourceHistory: [],
    imageReverseAttachReferenceByDefault: true,
    enableNotifications: false,
  } as Partial<ReturnType<typeof useSettingsStore.getState>>);
}

describe("image-generation-metadata formatting & desktop UI integration", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    chatCompletionMock.mockReset();
    resetStoresWithoutVisionKey();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:mock-preview"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: originalCreateObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: originalRevokeObjectURL,
    });
    vi.restoreAllMocks();
  });

  it("formats A1111, ComfyUI, and SwarmUI metadata cleanly without leaking local paths and returns null for ordinary or malformed images", () => {
    const a1111 = detectImageGenerationMetadata(
      buildA1111PngBytes(),
      "a1111.png",
    );
    expect(a1111).not.toBeNull();
    expect(a1111?.sourceLabel).toBe("A1111");
    expect(a1111?.formattedNotes).not.toContain("/Users/demo");
    expect(a1111?.formattedNotes).toContain("realvisxlV40.safetensors");
    expect(a1111?.formattedNotes).toContain(
      "Negative Prompt: blurry, lowres, watermark",
    );
    expect(a1111?.summaryItems.some((item) => item.key === "lora")).toBe(true);

    const comfy = detectImageGenerationMetadata(
      buildComfyUiPngBytes(),
      "comfy.png",
    );
    expect(comfy).not.toBeNull();
    expect(comfy?.sourceLabel).toBe("ComfyUI");
    expect(comfy?.formattedNotes).toContain(COMFYUI_LARGE_SEED);

    const swarm = detectImageGenerationMetadata(
      buildSwarmUiPngBytes(),
      "swarm.png",
    );
    expect(swarm).not.toBeNull();
    expect(swarm?.sourceLabel).toBe("SwarmUI");
    expect(swarm?.formattedNotes).toContain("flux1-dev.safetensors");

    const draft = buildOfflineReverseDraft(swarm!, "New Prompt");
    expect(draft.title).toBe("isometric cozy tea house");
    expect(draft.userPrompt).toBe(
      "isometric cozy tea house, warm lantern light",
    );

    const merged = mergeImageMetadataNotes("Existing note", swarm!.formattedNotes);
    expect(merged).toContain("Existing note");
    expect(merged).toContain("Source: SwarmUI");
    expect(mergeImageMetadataNotes(merged, swarm!.formattedNotes)).toBe(merged);

    expect(
      detectImageGenerationMetadata(buildOrdinaryPngBytes(), "plain.png"),
    ).toBeNull();
    expect(
      detectImageGenerationMetadata(
        buildTruncatedMalformedPngBytes(),
        "broken.png",
      ),
    ).toBeNull();
  });

  it("fills CreatePromptModal prompt, notes, and image type from dropped A1111/SwarmUI images and ComfyUI selected image", async () => {
    const onCreate = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "en" },
    );

    const modalBody = screen.getByRole("textbox", { name: /User Prompt/ }).closest(".space-y-5");
    expect(modalBody).not.toBeNull();

    const a1111File = createBinaryImageFile(buildA1111PngBytes(), "a1111.png");
    fireEvent.drop(modalBody!, {
      dataTransfer: { files: [a1111File] },
    });

    const banner = await screen.findByTestId("image-metadata-detected-banner");
    expect(banner).toHaveTextContent("A1111");
    expect(banner).toHaveTextContent("realvisxlV40.safetensors");
    expect(banner).toHaveTextContent("DPM++ 2M / Karras");

    fireEvent.click(screen.getByRole("button", { name: "Fill form" }));

    expect(screen.getByRole("textbox", { name: /User Prompt/ })).toHaveValue(
      "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
    );
    expect(screen.getByRole("button", { name: "Image" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), {
      target: { value: "Cyberpunk Street" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Cyberpunk Street",
        promptType: "image",
        userPrompt:
          "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
        notes: expect.stringContaining("Negative Prompt: blurry, lowres, watermark"),
      }),
    );
  });

  it("detects ComfyUI metadata on native image selection in CreatePromptModal", async () => {
    const comfyBytes = buildComfyUiPngBytes();
    window.electron.selectImage = vi.fn().mockResolvedValue(["/tmp/comfy.png"]);
    window.electron.saveImage = vi.fn().mockResolvedValue(["managed-comfy.png"]);
    window.electron.readImageBase64 = vi
      .fn()
      .mockResolvedValue(bytesToBase64(comfyBytes));

    const onCreate = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.click(screen.getByRole("button", { name: "Upload/Paste/URL" }));

    const banner = await screen.findByTestId("image-metadata-detected-banner");
    expect(banner).toHaveTextContent("ComfyUI");
    expect(banner).toHaveTextContent(COMFYUI_LARGE_SEED);

    fireEvent.click(screen.getByRole("button", { name: "Fill form" }));
    expect(screen.getByRole("textbox", { name: /User Prompt/ })).toHaveValue(
      "cinematic misty pine forest, golden sunrise",
    );
  });

  it("never silently overwrites non-empty prompt body and always preserves existing notes in CreatePromptModal", async () => {
    const onCreate = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), {
      target: { value: "Protected Draft" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /User Prompt/ }), {
      target: { value: "Keep my existing prompt body" },
    });

    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.change(screen.getByLabelText(/Notes/i), {
      target: { value: "Existing user note" },
    });

    const modalBody = screen.getByRole("textbox", { name: /User Prompt/ }).closest(".space-y-5");
    const swarmFile = createBinaryImageFile(buildSwarmUiPngBytes(), "swarm.png");
    fireEvent.drop(modalBody!, {
      dataTransfer: { files: [swarmFile] },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "Fill form" }));

    expect(
      screen.getByTestId("image-metadata-overwrite-choice"),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /User Prompt/ })).toHaveValue(
      "Keep my existing prompt body",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Append parameters to notes only" }),
    );
    expect(screen.getByRole("textbox", { name: /User Prompt/ })).toHaveValue(
      "Keep my existing prompt body",
    );

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        userPrompt: "Keep my existing prompt body",
        promptType: "image",
        notes: expect.stringContaining("Existing user note"),
      }),
    );
    const submittedPayload = onCreate.mock.calls[0][0] as { notes?: string };
    expect(submittedPayload.notes).toContain("Source: SwarmUI");
    expect(submittedPayload.notes).toContain("flux1-dev.safetensors");
  });

  it("allows explicit overwrite while preserving existing notes in CreatePromptModal", async () => {
    const onCreate = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), {
      target: { value: "Explicit Overwrite" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /User Prompt/ }), {
      target: { value: "Old draft body" },
    });
    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.change(screen.getByLabelText(/Notes/i), {
      target: { value: "Keep this note" },
    });

    const modalBody = screen.getByRole("textbox", { name: /User Prompt/ }).closest(".space-y-5");
    fireEvent.drop(modalBody!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildSwarmUiPngBytes(), "swarm.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "Fill form" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Replace prompt & append notes" }),
    );

    expect(screen.getByRole("textbox", { name: /User Prompt/ })).toHaveValue(
      "isometric cozy tea house, warm lantern light",
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    const submittedPayload = onCreate.mock.calls[0][0] as { notes?: string };
    expect(submittedPayload.notes).toContain("Keep this note");
    expect(submittedPayload.notes).toContain("Source: SwarmUI");
  });

  it("ignores ordinary and malformed images in CreatePromptModal without showing errors", async () => {
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={vi.fn()} />
      </ToastProvider>,
      { language: "en" },
    );

    const modalBody = screen.getByRole("textbox", { name: /User Prompt/ }).closest(".space-y-5");
    fireEvent.drop(modalBody!, {
      dataTransfer: {
        files: [
          createBinaryImageFile(buildOrdinaryPngBytes(), "ordinary.png"),
          createBinaryImageFile(buildTruncatedMalformedPngBytes(), "broken.png"),
        ],
      },
    });

    await waitFor(() => {
      expect(window.electron.saveImageBase64).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();
  });

  it("adopts offline metadata and saves prompt in ImagePromptReverseModal without any vision API key", async () => {
    const onCreate = vi.fn().mockResolvedValue({ id: "offline-created-1" });
    const onClose = vi.fn();

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={onClose}
          onCreate={onCreate}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    expect(dropZone).not.toBeNull();

    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "cyberpunk.png")],
      },
    });

    const banner = await screen.findByTestId("image-metadata-detected-banner");
    expect(banner).toHaveTextContent(
      "已离线提取真实生成参数，无需消耗视觉模型额度。",
    );
    expect(banner).toHaveTextContent("A1111");

    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));

    expect(
      screen.getByRole("button", { name: "使用视觉 AI 重新反推" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
    );
    const notesInput = screen.getByRole("textbox", {
      name: "生成参数与备注",
    }) as HTMLTextAreaElement;
    expect(notesInput.value).toContain(
      "Negative Prompt: blurry, lowres, watermark",
    );

    fireEvent.click(screen.getByRole("button", { name: "创建提示词" }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          promptType: "image",
          userPrompt:
            "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
          images: ["saved-meta-image.png"],
          notes: expect.stringContaining("realvisxlV40.safetensors"),
          variables: [
            expect.objectContaining({
              name: "subject",
              type: "text",
            }),
          ],
        }),
      );
    });
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("drops stale metadata results when switching images rapidly in ImagePromptReverseModal", async () => {
    let resolveSlowSave: ((fileName: string) => void) | null = null;
    const saveBufferMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSlowSave = resolve;
          }),
      )
      .mockResolvedValueOnce("fast-comfy.png");
    window.electron.saveImageBuffer = saveBufferMock;

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const dropZone = screen
      .getByText("Drop an image, paste a screenshot, or click to choose")
      .closest('[role="button"]');

    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "slow-a1111.png")],
      },
    });
    await waitFor(() => {
      expect(saveBufferMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildComfyUiPngBytes(), "fast-comfy.png")],
      },
    });

    const banner = await screen.findByTestId("image-metadata-detected-banner");
    expect(banner).toHaveTextContent("ComfyUI");
    expect(screen.getByText("fast-comfy.png")).toBeInTheDocument();

    await act(async () => {
      if (resolveSlowSave) {
        resolveSlowSave("slow-a1111.png");
      }
      await Promise.resolve();
    });

    expect(
      screen.getByTestId("image-metadata-detected-banner"),
    ).toHaveTextContent("ComfyUI");
    expect(screen.getByText("fast-comfy.png")).toBeInTheDocument();
  });

  it("keeps ImagePromptReverseModal graceful for ordinary and malformed images", async () => {
    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const dropZone = screen
      .getByText("Drop an image, paste a screenshot, or click to choose")
      .closest('[role="button"]');

    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildOrdinaryPngBytes(), "plain.png")],
      },
    });
    expect(await screen.findByText("plain.png")).toBeInTheDocument();
    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();

    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [
          createBinaryImageFile(buildTruncatedMalformedPngBytes(), "broken.png"),
        ],
      },
    });
    expect(await screen.findByText("broken.png")).toBeInTheDocument();
    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();
  });

  it("ignores delayed old image metadata in CreatePromptModal after replacing with a newer image", async () => {
    let resolveSlowRead: ((value: string | null) => void) | null = null;
    window.electron.selectImage = vi
      .fn()
      .mockResolvedValue(["/tmp/automatic.png"]);
    window.electron.saveImage = vi
      .fn()
      .mockResolvedValue(["managed-automatic.png"]);
    window.electron.readImageBase64 = vi.fn().mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSlowRead = resolve;
        }),
    );

    const onCreate = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.click(screen.getByRole("button", { name: "Upload/Paste/URL" }));

    await waitFor(() => {
      expect(screen.getByAltText("preview-0")).toHaveAttribute(
        "src",
        "local-image://managed-automatic.png",
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Remove reference image 1" }),
    );
    expect(screen.queryByAltText("preview-0")).not.toBeInTheDocument();

    const modalBody = screen
      .getByRole("textbox", { name: /User Prompt/ })
      .closest(".space-y-5");
    fireEvent.drop(modalBody!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildSwarmUiPngBytes(), "swarm.png")],
      },
    });

    const banner = await screen.findByTestId("image-metadata-detected-banner");
    expect(banner).toHaveTextContent("SwarmUI");

    await act(async () => {
      if (resolveSlowRead) {
        resolveSlowRead(bytesToBase64(buildA1111PngBytes("stale lighthouse")));
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.getByTestId("image-metadata-detected-banner"),
    ).toHaveTextContent("SwarmUI");
    expect(
      screen.getByTestId("image-metadata-detected-banner"),
    ).not.toHaveTextContent("A1111");

    fireEvent.click(screen.getByRole("button", { name: "Fill form" }));
    fireEvent.change(screen.getByRole("textbox", { name: /Title/ }), {
      target: { value: "Swarm Prompt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        userPrompt: "isometric cozy tea house, warm lantern light",
        notes: expect.stringContaining("Source: SwarmUI"),
      }),
    );
  });

  it("ignores delayed old image metadata in CreatePromptModal after removing image without replacement", async () => {
    let resolveSlowRead: ((value: string | null) => void) | null = null;
    window.electron.selectImage = vi
      .fn()
      .mockResolvedValue(["/tmp/automatic.png"]);
    window.electron.saveImage = vi
      .fn()
      .mockResolvedValue(["managed-automatic.png"]);
    window.electron.readImageBase64 = vi.fn().mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSlowRead = resolve;
        }),
    );

    await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={vi.fn()} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.click(screen.getByRole("button", { name: "Upload/Paste/URL" }));
    await waitFor(() => {
      expect(screen.getByAltText("preview-0")).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Remove reference image 1" }),
    );

    await act(async () => {
      if (resolveSlowRead) {
        resolveSlowRead(bytesToBase64(buildA1111PngBytes("removed prompt")));
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();
  });

  it("ignores delayed old image metadata in CreatePromptModal after closing and reopening the modal", async () => {
    let resolveSlowRead: ((value: string | null) => void) | null = null;
    window.electron.selectImage = vi
      .fn()
      .mockResolvedValue(["/tmp/automatic.png"]);
    window.electron.saveImage = vi
      .fn()
      .mockResolvedValue(["managed-automatic.png"]);
    window.electron.readImageBase64 = vi.fn().mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSlowRead = resolve;
        }),
    );

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={vi.fn()} />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(screen.getByRole("button", { name: /More Settings/ }));
    fireEvent.click(screen.getByRole("button", { name: "Upload/Paste/URL" }));
    await waitFor(() => {
      expect(screen.getByAltText("preview-0")).toBeInTheDocument();
    });

    rerender(
      <ToastProvider>
        <CreatePromptModal isOpen={false} onClose={vi.fn()} onCreate={vi.fn()} />
      </ToastProvider>,
    );
    rerender(
      <ToastProvider>
        <CreatePromptModal isOpen onClose={vi.fn()} onCreate={vi.fn()} />
      </ToastProvider>,
    );

    await act(async () => {
      if (resolveSlowRead) {
        resolveSlowRead(bytesToBase64(buildA1111PngBytes("old session prompt")));
      }
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();
  });

  it("preserves edited offline draft in ImagePromptReverseModal when typing guidance, confirms re-apply, and keeps draft on Vision AI failure", async () => {
    useSettingsStore.setState({
      aiModels: [
        {
          id: "vision-chat",
          type: "chat",
          provider: "openai",
          apiProtocol: "openai",
          apiKey: "test-key",
          apiUrl: "https://vision.example.com/v1",
          model: "gpt-4o-vision",
          capabilities: { vision: true },
        },
      ],
      scenarioModelDefaults: {
        imageReverse: "vision-chat",
      },
      modelRouteDefaults: {
        visionText: "vision-chat",
      },
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    chatCompletionMock.mockRejectedValueOnce(new Error("Vision API failed"));

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "forge.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));

    const promptInput = screen.getByRole("textbox", { name: "生成提示词" });
    const notesInput = screen.getByRole("textbox", { name: "生成参数与备注" });
    fireEvent.change(promptInput, {
      target: { value: "手工编辑后的正向词" },
    });
    fireEvent.change(notesInput, {
      target: { value: "手工编辑后的参数备注" },
    });

    fireEvent.change(screen.getByRole("textbox", { name: "补充说明（可选）" }), {
      target: { value: "想" },
    });

    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "手工编辑后的正向词",
    );
    expect(screen.getByRole("textbox", { name: "生成参数与备注" })).toHaveValue(
      "手工编辑后的参数备注",
    );
    expect(
      screen.getByRole("button", { name: "创建提示词" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    const confirmDialog = screen.getByRole("alertdialog");
    expect(confirmDialog).toBeInTheDocument();
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "手工编辑后的正向词",
    );
    expect(screen.getByRole("textbox", { name: "生成参数与备注" })).toHaveValue(
      "手工编辑后的参数备注",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "使用视觉 AI 重新反推" }),
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "继续反推" }));

    await waitFor(() => {
      expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "手工编辑后的正向词",
    );
    expect(screen.getByRole("textbox", { name: "生成参数与备注" })).toHaveValue(
      "手工编辑后的参数备注",
    );

    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "覆盖草稿" }));

    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "masterpiece, cyberpunk neon street, {{subject}}, <lora:detail_tweaker:0.8>",
    );
  });

  it("confirms before replacing an edited draft when pasting the exact same PNG and preserves draft on cancel for saving", async () => {
    const onCreate = vi.fn().mockResolvedValue({ id: "saved-after-cancel" });
    const onClose = vi.fn();
    const samePngBytes = buildA1111PngBytes();

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={onClose}
          onCreate={onCreate}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(samePngBytes, "forge.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));

    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "手写正文 {{角色}}" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "生成参数与备注" }), {
      target: { value: "手写备注内容" },
    });

    const pastedSameFile = createBinaryImageFile(samePngBytes, "forge.png");
    fireEvent.paste(window, {
      clipboardData: {
        items: [
          {
            type: "image/png",
            getAsFile: () => pastedSameFile,
          },
        ],
      },
    });

    const confirmDialog = screen.getByRole("alertdialog");
    expect(confirmDialog).toBeInTheDocument();
    expect(window.electron.saveImageBuffer).toHaveBeenCalledTimes(1);

    fireEvent.click(within(confirmDialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "手写正文 {{角色}}",
    );
    expect(screen.getByRole("textbox", { name: "生成参数与备注" })).toHaveValue(
      "手写备注内容",
    );

    fireEvent.click(screen.getByRole("button", { name: "创建提示词" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          userPrompt: "手写正文 {{角色}}",
          notes: "手写备注内容",
          images: ["saved-meta-image.png"],
          variables: [
            expect.objectContaining({
              name: "角色",
            }),
          ],
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores background paste and drop while a draft confirmation dialog is open", async () => {
    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "forge.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "确认框开启前的手写正文" },
    });

    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    const confirmDialog = screen.getByRole("alertdialog");
    expect(
      within(confirmDialog).getByRole("button", { name: "覆盖草稿" }),
    ).toBeInTheDocument();

    const pastedOrdinaryFile = createBinaryImageFile(
      buildOrdinaryPngBytes(),
      "plain.png",
    );
    fireEvent.paste(window, {
      clipboardData: {
        items: [
          {
            type: "image/png",
            getAsFile: () => pastedOrdinaryFile,
          },
        ],
      },
    });
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildComfyUiPngBytes(), "comfy.png")],
      },
    });

    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "覆盖草稿",
      }),
    ).toBeInTheDocument();
    expect(window.electron.saveImageBuffer).toHaveBeenCalledTimes(1);

    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "取消",
      }),
    );
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "确认框开启前的手写正文",
    );
  });

  it("confirms on drop, file pick, and remove when draft is dirty and preserves image and draft on cancel", async () => {
    window.electron.selectImage = vi.fn().mockResolvedValue(["/tmp/next.png"]);

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "forge.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "受保护的手工草稿" },
    });

    // 1. 拖入新图 -> 取消保留
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildComfyUiPngBytes(), "comfy.png")],
      },
    });
    let dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByRole("button", { name: "替换图片" }),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "受保护的手工草稿",
    );

    // 2. 点击选图 -> 取消前不打开系统选择器并保留原稿
    fireEvent.click(dropZone!);
    dialog = screen.getByRole("alertdialog");
    expect(window.electron.selectImage).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "受保护的手工草稿",
    );

    // 3. 点击移除 -> 取消保留原图与原稿
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByRole("button", { name: "移除图片" }),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue(
      "受保护的手工草稿",
    );
  });

  it("switches image or removes image cleanly and clears old draft after user confirms", async () => {
    window.electron.saveImageBuffer = vi
      .fn()
      .mockResolvedValueOnce("first-forge.png")
      .mockResolvedValueOnce("second-comfy.png");

    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal
          isOpen
          onClose={vi.fn()}
          onCreate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]');
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildA1111PngBytes(), "forge.png")],
      },
    });

    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "将被替换的旧草稿" },
    });

    // 确认替换图片 -> 切换到 ComfyUI 并清理旧草稿
    fireEvent.drop(dropZone!, {
      dataTransfer: {
        files: [createBinaryImageFile(buildComfyUiPngBytes(), "comfy.png")],
      },
    });
    const replaceDialog = screen.getByRole("alertdialog");
    fireEvent.click(
      within(replaceDialog).getByRole("button", { name: "替换图片" }),
    );

    await waitFor(() => {
      expect(screen.getByText("comfy.png")).toBeInTheDocument();
    });
    expect(
      screen.getByTestId("image-metadata-detected-banner"),
    ).toHaveTextContent("ComfyUI");
    expect(
      screen.queryByRole("textbox", { name: "生成提示词" }),
    ).not.toBeInTheDocument();

    // 再次采用并编辑 -> 确认移除图片 -> 图片、提示条与草稿一并清空
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "将被移除的草稿" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    const removeDialog = screen.getByRole("alertdialog");
    fireEvent.click(
      within(removeDialog).getByRole("button", { name: "移除图片" }),
    );

    expect(screen.queryByText("comfy.png")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("image-metadata-detected-banner"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "生成提示词" }),
    ).not.toBeInTheDocument();
  });

  async function renderReverseModalWithOfflineDraft(
    onCreate = vi.fn().mockResolvedValue({ id: "saved-race-prompt" }),
  ) {
    await renderWithI18n(
      <ToastProvider>
        <ImagePromptReverseModal isOpen onClose={vi.fn()} onCreate={onCreate} />
      </ToastProvider>,
      { language: "zh" },
    );
    const dropZone = screen
      .getByText("拖入图片、粘贴截图，或点击选择")
      .closest('[role="button"]')!;
    fireEvent.drop(dropZone, {
      dataTransfer: { files: [createBinaryImageFile(buildA1111PngBytes(), "forge.png")] },
    });
    await screen.findByTestId("image-metadata-detected-banner");
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    return { dropZone, onCreate };
  }

  it("discards late select-image result when user edits prompt and notes during slow read", async () => {
    let resolveSlowRead: ((value: string | null) => void) | null = null;
    window.electron.selectImage = vi.fn().mockResolvedValue(["/tmp/swarm-seed.webp"]);
    window.electron.saveImage = vi.fn().mockResolvedValue(["managed-swarm.webp"]);
    window.electron.readImageBase64 = vi.fn(
      () => new Promise<string | null>((resolve) => { resolveSlowRead = resolve; }),
    );
    const { dropZone, onCreate } = await renderReverseModalWithOfflineDraft();

    fireEvent.click(dropZone);
    await waitFor(() => expect(window.electron.readImageBase64).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "手写稿 {{山川}}" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "生成参数与备注" }), {
      target: { value: "慢读期间手写备注" },
    });

    await act(async () => {
      resolveSlowRead?.(bytesToBase64(buildSwarmUiPngBytes()));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.queryByText("managed-swarm.webp")).not.toBeInTheDocument();
    expect(screen.getByTestId("image-metadata-detected-banner")).toHaveTextContent("A1111");
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue("手写稿 {{山川}}");
    expect(screen.getByRole("textbox", { name: "生成参数与备注" })).toHaveValue("慢读期间手写备注");

    fireEvent.click(screen.getByRole("button", { name: "创建提示词" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          userPrompt: "手写稿 {{山川}}",
          notes: "慢读期间手写备注",
          images: ["saved-meta-image.png"],
          variables: [expect.objectContaining({ name: "山川" })],
        }),
      );
    });
  });

  it("discards late drop result without closing remove confirmation dialog and preserves draft for saving after cancel", async () => {
    let resolveSlowDropSave: ((fileName: string) => void) | null = null;
    window.electron.saveImageBuffer = vi
      .fn()
      .mockResolvedValueOnce("first-forge.png")
      .mockImplementationOnce(
        () => new Promise<string>((resolve) => { resolveSlowDropSave = resolve; }),
      );
    const { dropZone, onCreate } = await renderReverseModalWithOfflineDraft();

    fireEvent.drop(dropZone, {
      dataTransfer: {
        files: [createBinaryImageFile(buildSwarmUiPngBytes(), "swarm-seed.webp")],
      },
    });
    await waitFor(() => expect(window.electron.saveImageBuffer).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "拖图慢读手写稿 {{山川}}" },
    });
    fireEvent.click(screen.getByRole("button", { name: "移除" }));
    expect(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "移除图片" }),
    ).toBeInTheDocument();

    await act(async () => {
      resolveSlowDropSave?.("late-swarm.webp");
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "移除图片" })).toBeInTheDocument();
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByTestId("image-metadata-detected-banner")).toHaveTextContent("A1111");

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue("拖图慢读手写稿 {{山川}}");

    fireEvent.click(screen.getByRole("button", { name: "创建提示词" }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          userPrompt: "拖图慢读手写稿 {{山川}}",
          images: ["first-forge.png"],
          variables: [expect.objectContaining({ name: "山川" })],
        }),
      );
    });
  });

  it("discards late paste result and keeps replace-draft confirmation dialog open", async () => {
    let resolveSlowPasteSave: ((fileName: string) => void) | null = null;
    window.electron.saveImageBuffer = vi
      .fn()
      .mockResolvedValueOnce("first-forge.png")
      .mockImplementationOnce(
        () => new Promise<string>((resolve) => { resolveSlowPasteSave = resolve; }),
      );
    await renderReverseModalWithOfflineDraft();

    const pastedSwarmFile = createBinaryImageFile(buildSwarmUiPngBytes(), "swarm-seed.webp");
    fireEvent.paste(window, {
      clipboardData: { items: [{ type: "image/png", getAsFile: () => pastedSwarmFile }] },
    });
    await waitFor(() => expect(window.electron.saveImageBuffer).toHaveBeenCalledTimes(2));

    fireEvent.change(screen.getByRole("textbox", { name: "生成提示词" }), {
      target: { value: "慢读期间编辑触发覆盖确认" },
    });
    fireEvent.click(screen.getByRole("button", { name: "直接采用离线参数" }));
    expect(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "覆盖草稿" }),
    ).toBeInTheDocument();

    await act(async () => {
      resolveSlowPasteSave?.("late-paste-swarm.webp");
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "覆盖草稿" })).toBeInTheDocument();
    expect(screen.getByText("forge.png")).toBeInTheDocument();
    expect(screen.getByTestId("image-metadata-detected-banner")).toHaveTextContent("A1111");

    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "生成提示词" })).toHaveValue("慢读期间编辑触发覆盖确认");
  });
});
