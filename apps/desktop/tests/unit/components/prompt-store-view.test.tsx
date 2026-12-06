import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  MarketFetchStatus,
  MarketMirrorPreferences,
  Prompt,
  PromptStoreEntryDetail,
  PromptStoreEntrySummary,
  PromptStoreInstallResult,
  PromptStoreListResponse,
} from "@prompthub/shared/types";
import { formatMarketIntegrityErrorMessage } from "@prompthub/shared/utils/market-security";

import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { renderWithI18n } from "../../helpers/i18n";

const SAMPLE_SHA = "a".repeat(64);
const ACTUAL_SHA = "b".repeat(64);
const SAMPLE_STATUS: MarketFetchStatus = {
  sourceLayer: "official",
  fetchedAt: "2026-12-06T08:00:00.000Z",
  stale: false,
  mirrorUsed: false,
};

const TEXT_SUMMARY: PromptStoreEntrySummary = {
  schemaVersion: 1,
  id: "review-checklist",
  version: "1.0.0",
  promptType: "text",
  title: {
    zh: "代码审查清单",
    en: "Code Review Checklist",
  },
  description: {
    zh: "按风险等级梳理变更问题",
    en: "Triage diff issues by severity",
  },
  tags: ["code", "review"],
  variableCount: 1,
  recommendedModels: ["gpt-4.1"],
  author: {
    name: "prompthub",
    url: "https://github.com/legeling",
  },
  license: "MIT",
  trust: "curated",
};

const IMAGE_SUMMARY: PromptStoreEntrySummary = {
  schemaVersion: 1,
  id: "studio-bottle",
  version: "1.0.0",
  promptType: "image",
  title: {
    zh: "棚拍产品图",
    en: "Studio Product Shot",
  },
  description: {
    zh: "电商静物柔光布光",
    en: "Soft studio lighting for product shots",
  },
  tags: ["photo"],
  variableCount: 0,
  recommendedModels: ["gpt-image-1"],
  aspectRatio: "4:5",
  coverUrl: "https://cdn.example.com/bottle.webp",
  author: {
    name: "studio",
  },
  license: "CC-BY-4.0",
  trust: "upstream",
};

const VIDEO_UNREVIEWED_SUMMARY: PromptStoreEntrySummary = {
  schemaVersion: 1,
  id: "community-drone",
  version: "1.0.0",
  promptType: "video",
  title: {
    zh: "航拍日落海湾",
    en: "Sunset Bay Drone",
  },
  description: {
    zh: "社区投稿运镜脚本",
    en: "Community camera motion script",
  },
  tags: ["drone"],
  variableCount: 0,
  recommendedModels: ["veo-3"],
  cameraMotion: "slow orbit",
  durationSec: 5,
  coverUrl: "https://cdn.example.com/bay.webp",
  author: {
    name: "guest",
  },
  license: "CC0-1.0",
  trust: "unreviewed",
};

const TEXT_DETAIL: PromptStoreEntryDetail = {
  ...TEXT_SUMMARY,
  systemPrompt: {
    zh: "",
    en: "",
  },
  userPrompt: {
    zh: "请审查 {{模块:支付模块}} 的异常边界。",
    en: "Review error handling in {{module:billing}}.",
  },
  variables: [
    {
      name: "module",
      defaultValue: "billing",
      required: true,
    },
  ],
  media: {},
  safetyWarnings: [],
};

const SAVED_PROMPT: Prompt = {
  id: "local-prompt-1",
  title: "Code Review Checklist",
  userPrompt: "Review error handling in {{module:billing}}.",
  variables: [],
  tags: ["code"],
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  source: "prompthub-store:review-checklist@1.0.0",
  createdAt: "2026-12-06T08:00:00.000Z",
  updatedAt: "2026-12-06T08:00:00.000Z",
};

interface MockStoreApi {
  list: ReturnType<typeof vi.fn>;
  search: ReturnType<typeof vi.fn>;
  getDetail: ReturnType<typeof vi.fn>;
  install: ReturnType<typeof vi.fn>;
  listInstalledIds: ReturnType<typeof vi.fn>;
  getPreferences: ReturnType<typeof vi.fn>;
  setPreferences: ReturnType<typeof vi.fn>;
  clipboardWrite: ReturnType<typeof vi.fn>;
  fetchPrompts: ReturnType<typeof vi.fn>;
}

/**
 * 安装强类型 `window.api.promptStore`、`window.api.market` 与剪贴板桩，隔离 Electron IPC 边界。
 *
 * @returns {MockStoreApi} 各模拟方法句柄
 * @throws {Error} 本函数不主动抛出异常
 */
function setupMockStoreApi(): MockStoreApi {
  const list = vi.fn<() => Promise<PromptStoreListResponse>>();
  const getDetail = vi.fn<() => Promise<PromptStoreEntryDetail | null>>();
  const install = vi.fn<() => Promise<PromptStoreInstallResult>>();
  const listInstalledIds = vi.fn<() => Promise<string[]>>().mockResolvedValue([]);
  const getPreferences = vi
    .fn<() => Promise<MarketMirrorPreferences>>()
    .mockResolvedValue({
      mirrorMode: "auto",
      upstreamAggregationEnabled: true,
    });
  const setPreferences = vi
    .fn<() => Promise<MarketMirrorPreferences>>()
    .mockResolvedValue({
      mirrorMode: "mirror",
      upstreamAggregationEnabled: true,
    });
  const clipboardWrite = vi.fn().mockResolvedValue(undefined);
  const fetchPrompts = vi.fn().mockResolvedValue(undefined);

  usePromptStore.setState({
    fetchPrompts,
    selectPrompt: vi.fn(),
    returnToListView: vi.fn(),
  });

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: clipboardWrite,
    },
  });

  Object.defineProperty(window, "api", {
    configurable: true,
    value: {
      promptStore: {
        list,
        search: list,
        getDetail,
        install,
        listInstalledIds,
      },
      market: {
        getPreferences,
        setPreferences,
        listUpstream: vi.fn(),
      },
    },
  });

  return {
    list,
    search: list,
    getDetail,
    install,
    listInstalledIds,
    getPreferences,
    setPreferences,
    clipboardWrite,
    fetchPrompts,
  };
}

describe("PromptStoreView", () => {
  let api: MockStoreApi;

  beforeEach(() => {
    vi.clearAllMocks();
    api = setupMockStoreApi();
  });

  it("renders multimodal cards and segregates unreviewed entries with warning banner", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY, VIDEO_UNREVIEWED_SUMMARY],
      installedIds: ["studio-bottle"],
      availableTags: ["code", "photo", "drone"],
      status: SAMPLE_STATUS,
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    const trustedSection = await screen.findByTestId("prompt-store-trusted-section");
    const unreviewedSection = await screen.findByTestId(
      "prompt-store-unreviewed-section",
    );

    expect(
      within(trustedSection).getByTestId("prompt-store-text-preview-review-checklist"),
    ).toBeInTheDocument();
    expect(
      within(trustedSection).getByTestId("prompt-store-media-pill-studio-bottle"),
    ).toHaveTextContent("gpt-image-1 · 4:5");
    expect(
      within(trustedSection).getByTestId("prompt-store-collected-studio-bottle"),
    ).toBeInTheDocument();
    expect(
      within(trustedSection).queryByTestId("prompt-store-card-community-drone"),
    ).not.toBeInTheDocument();

    expect(
      within(unreviewedSection).getByTestId("prompt-store-unreviewed-banner"),
    ).toBeInTheDocument();
    expect(
      within(unreviewedSection).getByTestId("prompt-store-duration-community-drone"),
    ).toHaveTextContent("0:05");
    expect(unreviewedSection.querySelector("video")).toBeNull();
  });

  it("renders clean empty state when the store returns no items", async () => {
    api.list.mockResolvedValue({
      items: [],
      installedIds: [],
      availableTags: [],
      status: SAMPLE_STATUS,
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    const emptyBox = await screen.findByTestId("prompt-store-empty");
    expect(emptyBox).toHaveTextContent("No prompts in the store yet");
  });

  it("supports zero-friction Fill & Copy without writing to library and handles missing detail", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });
    api.getDetail.mockResolvedValueOnce(TEXT_DETAIL).mockResolvedValueOnce(null);

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(await screen.findByTestId("prompt-store-card-review-checklist"));
    const tryButton = await screen.findByTestId("prompt-store-try-button");
    expect(tryButton).toHaveTextContent("Fill & Copy");
    fireEvent.click(tryButton);

    const input = await screen.findByDisplayValue("billing");
    fireEvent.change(input, {
      target: {
        value: "checkout",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /copy result/i }));

    await waitFor(() => {
      expect(api.clipboardWrite).toHaveBeenCalledWith(
        "Review error handling in checkout.",
      );
    });
    expect(api.install).not.toHaveBeenCalled();
    expect(api.fetchPrompts).not.toHaveBeenCalled();

    const detailDialog = screen.getByRole("dialog");
    fireEvent.click(within(detailDialog).getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByTestId("prompt-store-card-studio-bottle"));
    expect(
      await screen.findByTestId("prompt-store-detail-not-found"),
    ).toBeInTheDocument();
  });

  it("handles collecting loading state, SHA-256 mismatch alert, newly collected, and idempotent states", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });
    api.getDetail.mockResolvedValue(TEXT_DETAIL);

    let resolvePendingInstall:
      | ((value: PromptStoreInstallResult) => void)
      | null = null;
    const pendingInstall = new Promise<PromptStoreInstallResult>((resolve) => {
      resolvePendingInstall = resolve;
    });

    api.install
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'prompt-store:install': Error: ${formatMarketIntegrityErrorMessage(
            "media/cover.webp",
            SAMPLE_SHA,
            ACTUAL_SHA,
          )}`,
        ),
      )
      .mockReturnValueOnce(pendingInstall)
      .mockResolvedValueOnce({
        prompt: SAVED_PROMPT,
        alreadyInstalled: true,
        sourceRef: "prompthub-store:review-checklist@1.0.0",
        copiedImages: [],
        copiedVideos: [],
      });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(await screen.findByTestId("prompt-store-card-review-checklist"));
    const collectButton = await screen.findByTestId("prompt-store-collect-button");
    fireEvent.click(collectButton);

    const integrityAlert = await screen.findByTestId("prompt-store-integrity-error");
    expect(integrityAlert).toHaveTextContent("cover.webp");
    expect(screen.getByTestId("prompt-store-collect-button")).toBeEnabled();

    fireEvent.click(screen.getByTestId("prompt-store-collect-button"));
    expect(screen.getByTestId("prompt-store-collect-button")).toBeDisabled();
    expect(screen.getByTestId("prompt-store-collect-button")).toHaveTextContent(
      "Checking & saving...",
    );

    resolvePendingInstall!({
      prompt: SAVED_PROMPT,
      alreadyInstalled: false,
      sourceRef: "prompthub-store:review-checklist@1.0.0",
      copiedImages: [],
      copiedVideos: [],
    });

    expect(
      await screen.findByTestId("prompt-store-detail-collected"),
    ).toBeInTheDocument();
    expect(api.fetchPrompts).toHaveBeenCalledTimes(1);
  });

  it("handles alreadyInstalled idempotent response without refetching local prompts", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });
    api.getDetail.mockResolvedValue(TEXT_DETAIL);
    api.install.mockResolvedValueOnce({
      prompt: SAVED_PROMPT,
      alreadyInstalled: true,
      sourceRef: "prompthub-store:review-checklist@1.0.0",
      copiedImages: [],
      copiedVideos: [],
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(await screen.findByTestId("prompt-store-card-review-checklist"));
    fireEvent.click(await screen.findByTestId("prompt-store-collect-button"));

    expect(
      await screen.findByTestId("prompt-store-detail-collected"),
    ).toBeInTheDocument();
    expect(api.fetchPrompts).not.toHaveBeenCalled();
  });
});
