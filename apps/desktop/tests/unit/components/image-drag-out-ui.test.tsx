import type { GenerationBatchManifest } from "@prompthub/shared/types";
import { makeBatch } from "../../fixtures/generation-workbench";
import { ImageGenerationReviewStage } from "../../../src/renderer/components/prompt/ImageGenerationReviewStage";
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt, PromptSummary } from "@prompthub/shared/types";

import { PromptDetailSupplement } from "../../../src/renderer/components/layout/PromptDetailSupplement";
import { PromptWorkspaceDetailProvider } from "../../../src/renderer/components/layout/PromptWorkspaceDetailContext";
import type { PromptWorkspaceDetailPaneProps } from "../../../src/renderer/components/layout/prompt-workspace-detail-types";
import { AiImageGenerationSection } from "../../../src/renderer/components/prompt/AiTestModalSections";
import { PromptDetailReferenceImages } from "../../../src/renderer/components/prompt/PromptDetailReferenceImages";
import { GalleryCard } from "../../../src/renderer/components/prompt/PromptGalleryCard";
import { PromptReferenceImages } from "../../../src/renderer/components/prompt/PromptReferenceImages";
import { PromptTableThumbnail } from "../../../src/renderer/components/prompt/PromptTableThumbnail";
import { BackgroundImageBackdrop } from "../../../src/renderer/components/ui/BackgroundImageBackdrop";
import { LocalImage } from "../../../src/renderer/components/ui/LocalImage";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { extractSafeDisplayImageName } from "../../../src/renderer/utils/image-drag-out";
import { renderWithI18n } from "../../helpers/i18n";

const SAMPLE_PROMPT_SUMMARY: PromptSummary = {
  id: "prompt-drag-1",
  title: "Cyberpunk Poster",
  promptType: "image",
  tags: ["poster"],
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  images: ["gallery-cover.png"],
  createdAt: "2026-12-21T08:00:00.000Z",
  updatedAt: "2026-12-21T08:00:00.000Z",
};

const SAMPLE_DETAIL_PROMPT: Prompt = {
  ...SAMPLE_PROMPT_SUMMARY,
  userPrompt: "Neon skyline",
  variables: [],
  images: ["supp-ref.png"],
};

describe("OS native image drag-out and missing-media fallback (#DRAG-OUT-MEDIA-072)", () => {
  const originalElectron = window.electron;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: originalElectron,
    });
    vi.restoreAllMocks();
  });

  function installStartImageDragMock() {
    const startImageDrag = vi.fn();
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        ...originalElectron,
        startImageDrag,
      },
    });
    return startImageDrag;
  }

  it("extracts only safe basenames and never leaks host directories, query strings, or data URIs", () => {
    expect(extractSafeDisplayImageName("concept-01.png")).toBe("concept-01.png");
    expect(
      extractSafeDisplayImageName("local-image://my%20shot.webp"),
    ).toBe("my shot.webp");
    expect(
      extractSafeDisplayImageName(
        "/Users/alice/Library/Application Support/PromptHub/data/assets/images/secret.png",
      ),
    ).toBe("secret.png");
    expect(
      extractSafeDisplayImageName(
        "C:\\Users\\bob\\AppData\\Roaming\\PromptHub\\images\\win-shot.jpg",
      ),
    ).toBe("win-shot.jpg");
    expect(
      extractSafeDisplayImageName("file:///Users/alice/Desktop/cover.gif"),
    ).toBe("cover.gif");
    expect(
      extractSafeDisplayImageName(
        "https://cdn.example.com/private/dir/banner.png?token=abc#v1",
      ),
    ).toBe("banner.png");
    expect(
      extractSafeDisplayImageName("data:image/png;base64,iVBORw0KGgo="),
    ).toBe("");
    expect(extractSafeDisplayImageName("blob:http://localhost/1234")).toBe("");
    expect(extractSafeDisplayImageName("/Users/alice/only-dir/")).toBe("");
    expect(extractSafeDisplayImageName("A%20B.png")).toBe("A%20B.png");
    expect(extractSafeDisplayImageName("private%2Fsecret.png")).toBe("");
    expect(extractSafeDisplayImageName("local-image://private%5Csecret.png")).toBe("");
  });

  it.each([
    ["A%20B.png", "local-image://A%2520B.png"],
    ["A B.png", "local-image://A%20B.png"],
    ["local-image://A%2520B.png", "local-image://A%2520B.png"],
    [" A%20B.png", "local-image://%20A%2520B.png"],
    ["50%off.png", "local-image://50%25off.png"],
  ])("原生拖出和预览使用同一协议地址 %s", async (source, expected) => {
    const start = installStartImageDragMock();
    await renderWithI18n(<LocalImage src={source} alt="preview" enableNativeDrag />);
    const image = screen.getByAltText("preview");
    expect(image).toHaveAttribute("src", expected);
    fireEvent.dragStart(image);
    expect(start).toHaveBeenCalledWith(image.getAttribute("src"));
  });

  it("工作台大图与缩略图拖出各自的批次图片，加载失败后禁拖，点击仍可预览", async () => {
    const start = installStartImageDragMock();
    const onOpen = vi.fn();
    const batch = makeBatch() as unknown as GenerationBatchManifest;
    batch.slots[0].output!.fileName = "A%20B.png";

    await renderWithI18n(
      <ImageGenerationReviewStage
        batch={batch}
        focusedOutputId="output-1"
        selectedOutputKeys={new Set()}
        canAttach
        onFocus={vi.fn()}
        onOpen={onOpen}
        onToggleSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onDownload={vi.fn()}
        onCopyPrompt={vi.fn()}
        onAttach={vi.fn()}
        onContinue={vi.fn()}
      />,
      { language: "en" },
    );

    const large = screen.getByTestId("generation-primary-preview").querySelector("img")!;
    const thumbs = screen.getAllByTestId("generation-review-thumbnail");
    const small = thumbs[1].querySelector("img")!;
    expect(large).toHaveAttribute("src", "local-generation-image://batch-1/A%2520B.png");
    expect(small).toHaveAttribute("src", "local-generation-image://batch-1/output-2.png");
    for (const image of [large, small]) {
      expect(image).toHaveAttribute("draggable", "true");
      expect(fireEvent.dragStart(image)).toBe(false);
      expect(start).toHaveBeenLastCalledWith(image.getAttribute("src"));
      fireEvent.error(image);
      expect(image).toHaveAttribute("draggable", "false");
      fireEvent.dragStart(image);
    }
    expect(start).toHaveBeenCalledTimes(2);
    fireEvent.click(large);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("renders strikethrough safe basename and localized missing hint on LocalImage error, and blocks drag-out", async () => {
    const startImageDrag = installStartImageDragMock();
    const hostPathSrc =
      "/Users/alice/Library/Application Support/PromptHub/data/assets/images/lost-hero.png";

    await renderWithI18n(
      <LocalImage src={hostPathSrc} alt="Lost Hero" enableNativeDrag />,
      { language: "zh" },
    );

    const img = screen.getByAltText("Lost Hero");
    fireEvent.error(img);

    const fallbackNode = document.querySelector("[data-missing-image='true']");
    expect(fallbackNode).not.toBeNull();
    expect(fallbackNode).toHaveAttribute("draggable", "false");
    expect(fallbackNode?.textContent).toContain("lost-hero.png");
    expect(fallbackNode?.textContent).toContain("图片文件缺失");
    expect(fallbackNode?.textContent).not.toContain("/Users/alice");
    expect(fallbackNode?.textContent).not.toContain("Application Support");
    expect(fallbackNode).toHaveAttribute(
      "title",
      "图片文件缺失: lost-hero.png",
    );

    const dragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    fallbackNode!.dispatchEvent(dragEvent);
    expect(startImageDrag).not.toHaveBeenCalled();
  });

  it("renders compact fallback for PromptTableThumbnail with icon-only layout and hover/aria tooltip, without drag-out", async () => {
    const startImageDrag = installStartImageDragMock();
    const promptWithMissingThumb: PromptSummary = {
      ...SAMPLE_PROMPT_SUMMARY,
      images: ["missing-thumb.png"],
    };

    await renderWithI18n(
      <PromptTableThumbnail prompt={promptWithMissingThumb} />,
      { language: "en" },
    );

    const previewButton = screen.getByRole("button", { name: "Preview" });
    expect(previewButton).toHaveAttribute("draggable", "false");
    fireEvent.dragStart(previewButton);
    expect(startImageDrag).not.toHaveBeenCalled();

    const thumbImg = previewButton.querySelector("img");
    expect(thumbImg).not.toBeNull();
    fireEvent.error(thumbImg!);

    const compactFallback = document.querySelector(
      "[data-compact-fallback='true']",
    );
    expect(compactFallback).not.toBeNull();
    expect(compactFallback?.textContent).toBe("");
    expect(compactFallback).toHaveAttribute(
      "title",
      "Image file missing: missing-thumb.png",
    );
    expect(
      screen.getByRole("button", {
        name: "Image file missing: missing-thumb.png",
      }),
    ).toHaveAttribute("draggable", "false");
    expect(startImageDrag).not.toHaveBeenCalled();
  });

  it("never enables drag-out for BackgroundImageBackdrop or external remote URLs", async () => {
    const startImageDrag = installStartImageDragMock();

    const { container } = await renderWithI18n(
      <>
        <BackgroundImageBackdrop
          src="wallpaper.png"
          opacity={0.7}
          blur={4}
          alt="Wallpaper"
        />
        <LocalImage
          src="https://example.com/remote-pic.png"
          alt="Remote Pic"
          enableNativeDrag
        />
      </>,
      { language: "en" },
    );

    const wallpaperImg = container.querySelector("img[alt='Wallpaper']");
    const remoteImg = screen.getByAltText("Remote Pic");
    expect(wallpaperImg).toHaveAttribute("draggable", "false");
    expect(remoteImg).toHaveAttribute("draggable", "false");

    const bgEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    wallpaperImg!.dispatchEvent(bgEvent);
    expect(bgEvent.defaultPrevented).toBe(false);

    const remoteEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    remoteImg.dispatchEvent(remoteEvent);
    expect(remoteEvent.defaultPrevented).toBe(false);

    expect(startImageDrag).not.toHaveBeenCalled();
  });

  it("starts native drag-out with preventDefault on PromptDetailReferenceImages, PromptDetailSupplement, and PromptReferenceImages", async () => {
    const startImageDrag = installStartImageDragMock();
    const onPreview = vi.fn();
    const onSetPreview = vi.fn();

    await renderWithI18n(
      <ToastProvider>
        <PromptDetailReferenceImages
          images={["detail-ref.png", "https://example.com/ext.png"]}
          onPreview={onPreview}
        />
        <PromptWorkspaceDetailProvider
          value={
            {
              selectedPrompt: SAMPLE_DETAIL_PROMPT,
              filterTags: [],
              isTagDropActive: false,
              setPreviewImage: onSetPreview,
              handleTagFilterClick: vi.fn(),
              handleDetailRemoveTag: vi.fn().mockResolvedValue(undefined),
              handleDetailTagDragOver: vi.fn(),
              handleDetailTagDrop: vi.fn(),
              handleDetailTagDragLeave: vi.fn(),
            } as unknown as PromptWorkspaceDetailPaneProps
          }
        >
          <PromptDetailSupplement />
        </PromptWorkspaceDetailProvider>
        <PromptReferenceImages
          images={["form-ref.png"]}
          onRemove={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    // 1. PromptDetailReferenceImages: local managed image drags out; remote image does not
    const detailLocalBtn = screen.getAllByRole("button", {
      name: "Preview reference image 1",
    })[0];
    const detailRemoteBtn = screen.getByRole("button", {
      name: "Preview reference image 2",
    });
    expect(detailLocalBtn).toHaveAttribute("draggable", "true");
    expect(detailRemoteBtn).toHaveAttribute("draggable", "false");

    const detailDragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    detailLocalBtn.querySelector("img")!.dispatchEvent(detailDragEvent);
    expect(detailDragEvent.defaultPrevented).toBe(true);
    expect(startImageDrag).toHaveBeenCalledWith("local-image://detail-ref.png");

    fireEvent.dragStart(detailRemoteBtn.querySelector("img")!);
    expect(startImageDrag).toHaveBeenCalledTimes(1);

    // 2. PromptDetailSupplement
    const supplementBtn = screen.getAllByRole("button", {
      name: "Preview reference image 1",
    })[1];
    expect(supplementBtn).toHaveAttribute("draggable", "true");
    const suppDragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    supplementBtn.querySelector("img")!.dispatchEvent(suppDragEvent);
    expect(suppDragEvent.defaultPrevented).toBe(true);
    expect(startImageDrag).toHaveBeenCalledWith("local-image://supp-ref.png");

    // 3. PromptReferenceImages: drags out when valid, disables drag-out once broken
    const formImg = screen.getByAltText("preview-0");
    expect(formImg).toHaveAttribute("draggable", "true");
    const formDragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    formImg.dispatchEvent(formDragEvent);
    expect(formDragEvent.defaultPrevented).toBe(true);
    expect(startImageDrag).toHaveBeenCalledWith("local-image://form-ref.png");
    expect(startImageDrag).toHaveBeenCalledTimes(3);

    fireEvent.error(formImg);
    const formMissing = document.querySelector("[data-missing-image='true']");
    expect(formMissing).not.toBeNull();
    expect(formMissing).toHaveAttribute("draggable", "false");
    fireEvent.dragStart(formMissing!);
    expect(startImageDrag).toHaveBeenCalledTimes(3);
  });

  it("enables native drag-out for local generated images in AiImageGenerationSection and GalleryCard without breaking click or batch selection", async () => {
    const startImageDrag = installStartImageDragMock();
    const onSelect = vi.fn();

    const { rerender, i18n } = await renderWithI18n(
      <>
        <AiImageGenerationSection
          defaultImageModel={null}
          generatedImages={[
            "local-image://gen-1.png",
            "https://example.com/remote-gen.png",
            "data:image/png;base64,iVBORw0KGgo=",
          ]}
          imageGenerationError={null}
          isLoading={false}
          onDownloadImage={vi.fn()}
          onRun={vi.fn()}
          providerName={null}
          t={((key: string, fallback?: string) => fallback ?? key) as never}
        />
        <GalleryCard
          prompt={SAMPLE_PROMPT_SUMMARY}
          onSelect={onSelect}
          onToggleFavorite={vi.fn()}
          highlightTerms={[]}
          videoLabel="Video"
          titleClassName="text-sm"
          selectable={false}
          selected={false}
          onToggleSelect={vi.fn()}
        />
      </>,
      { language: "en" },
    );

    const localGenImg = screen.getByAltText("Generated 1");
    const remoteGenImg = screen.getByAltText("Generated 2");
    const dataGenImg = screen.getByAltText("Generated 3");

    expect(localGenImg).toHaveAttribute("draggable", "true");
    expect(remoteGenImg).toHaveAttribute("draggable", "false");
    expect(dataGenImg).toHaveAttribute("draggable", "false");

    const genDragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    localGenImg.dispatchEvent(genDragEvent);
    expect(genDragEvent.defaultPrevented).toBe(true);
    expect(startImageDrag).toHaveBeenCalledWith("local-image://gen-1.png");

    fireEvent.dragStart(remoteGenImg);
    fireEvent.dragStart(dataGenImg);
    expect(startImageDrag).toHaveBeenCalledTimes(1);

    // GalleryCard image drags out cleanly and clicking card still invokes onSelect
    const galleryImg = screen.getByAltText("Cyberpunk Poster");
    expect(galleryImg).toHaveAttribute("draggable", "true");
    const galleryDragEvent = new Event("dragstart", {
      bubbles: true,
      cancelable: true,
    });
    galleryImg.dispatchEvent(galleryDragEvent);
    expect(galleryDragEvent.defaultPrevented).toBe(true);
    expect(startImageDrag).toHaveBeenCalledWith("local-image://gallery-cover.png");
    expect(startImageDrag).toHaveBeenCalledTimes(2);

    fireEvent.click(galleryImg);
    expect(onSelect).toHaveBeenCalledTimes(1);

    // Batch selection mode disables gallery image drag-out
    rerender(
      <GalleryCard
        prompt={SAMPLE_PROMPT_SUMMARY}
        onSelect={onSelect}
        onToggleFavorite={vi.fn()}
        highlightTerms={[]}
        videoLabel="Video"
        titleClassName="text-sm"
        selectable
        selected={false}
        onToggleSelect={vi.fn()}
      />,
    );
    expect(i18n.language).toBe("en");
    expect(screen.getByAltText("Cyberpunk Poster")).toHaveAttribute(
      "draggable",
      "false",
    );
  });
});
