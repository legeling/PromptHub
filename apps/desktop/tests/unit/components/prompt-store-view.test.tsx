import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  MarketFetchStatus,
  MarketMirrorPreferences,
  Prompt,
  PromptStoreEntryDetail,
  PromptStoreEntrySummary,
  PromptStoreInstallResult,
  PromptStoreListQuery,
  PromptStoreListResponse,
} from "@prompthub/shared/types";
import { formatMarketIntegrityErrorMessage } from "@prompthub/shared/utils/market-security";

import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { isPromptStoreNetworkErrorWarning } from "../../../src/renderer/components/prompt-store/prompt-store-utils";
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

const IMAGE_DETAIL: PromptStoreEntryDetail = {
  ...IMAGE_SUMMARY,
  systemPrompt: {
    zh: "",
    en: "",
  },
  userPrompt: {
    zh: "拍摄一张简洁的产品静物图。",
    en: "Capture a clean studio product photograph.",
  },
  variables: [],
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
  list: ReturnType<
    typeof vi.fn<(query?: PromptStoreListQuery) => Promise<PromptStoreListResponse>>
  >;
  getDetail: ReturnType<
    typeof vi.fn<(id: string) => Promise<PromptStoreEntryDetail | null>>
  >;
  install: ReturnType<typeof vi.fn<() => Promise<PromptStoreInstallResult>>>;
  getPreferences: ReturnType<typeof vi.fn<() => Promise<MarketMirrorPreferences>>>;
  setPreferences: ReturnType<typeof vi.fn<() => Promise<MarketMirrorPreferences>>>;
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
  const list = vi.fn<
    (query?: PromptStoreListQuery) => Promise<PromptStoreListResponse>
  >();
  const getDetail = vi.fn<
    (id: string) => Promise<PromptStoreEntryDetail | null>
  >();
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
    getDetail,
    install,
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

  it("renders all prompts together with All/Curated filter, prompt risk banner, and curated-only badges", async () => {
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

    const catalogSection = await screen.findByTestId("prompt-store-catalog-section");
    expect(
      screen.queryByTestId("prompt-store-unreviewed-section"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("prompt-store-unreviewed-toggle"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("prompt-store-trust-all")).toHaveTextContent("All");
    expect(screen.getByTestId("prompt-store-trust-curated")).toHaveTextContent(
      "Curated",
    );
    expect(
      screen.queryByTestId("prompt-store-trust-upstream"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("prompt-store-trust-unreviewed"),
    ).not.toBeInTheDocument();

    expect(
      within(catalogSection).getByTestId("prompt-store-risk-banner"),
    ).toHaveAttribute("data-risk-variant", "prompt");
    expect(
      within(catalogSection).getByTestId("prompt-store-text-preview-review-checklist"),
    ).toBeInTheDocument();
    expect(
      within(catalogSection).getByTestId("prompt-store-card-trust-review-checklist"),
    ).toHaveAttribute("data-trust-level", "curated");
    expect(
      within(catalogSection).queryByTestId("prompt-store-card-trust-studio-bottle"),
    ).not.toBeInTheDocument();
    expect(
      within(catalogSection).queryByTestId("prompt-store-card-trust-community-drone"),
    ).not.toBeInTheDocument();
    expect(
      within(catalogSection).getByTestId("prompt-store-media-pill-studio-bottle"),
    ).toHaveTextContent("gpt-image-1 · 4:5");
    expect(
      within(catalogSection).getByTestId("prompt-store-collected-studio-bottle"),
    ).toBeInTheDocument();
    expect(
      within(catalogSection).getByTestId("prompt-store-duration-community-drone"),
    ).toHaveTextContent("0:05");
    expect(catalogSection.querySelector("video")).toBeNull();

    fireEvent.click(screen.getByTestId("prompt-store-trust-curated"));
    await waitFor(() => {
      const lastCall = api.list.mock.calls[api.list.mock.calls.length - 1]?.[0];
      expect(lastCall?.trust).toBe("curated");
    });
    expect(
      screen.queryByTestId("prompt-store-risk-banner"),
    ).not.toBeInTheDocument();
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
    expect(emptyBox).toHaveTextContent("Community picks are syncing");
  });

  it("shows consistent offline empty banner copy when zero items are available offline", async () => {
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      api.list.mockResolvedValue({
        items: [],
        installedIds: [],
        availableTags: [],
        status: {
          sourceLayer: "l0",
          fetchedAt: "2026-12-06T08:00:00.000Z",
          stale: true,
          mirrorUsed: false,
        },
      });

      await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: "en" },
      );

      const offlineBanner = await screen.findByTestId(
        "prompt-store-offline-banner",
      );
      expect(offlineBanner).toHaveTextContent(
        "You are offline. Refresh once connected to load curated prompts.",
      );
      expect(offlineBanner).not.toHaveTextContent(
        "Showing offline curated picks",
      );
    } finally {
      onLineSpy.mockRestore();
    }
  });

  it("supports zero-friction Fill & Copy, shows error toast on clipboard failure, and handles null detail", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });
    api.getDetail
      .mockResolvedValueOnce(TEXT_DETAIL)
      .mockResolvedValueOnce(IMAGE_DETAIL)
      .mockResolvedValueOnce(null);

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    fireEvent.click(await screen.findByTestId("prompt-store-card-review-checklist"));
    fireEvent.click(await screen.findByTestId("prompt-store-try-button"));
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

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );

    api.clipboardWrite.mockRejectedValueOnce(new Error("Clipboard denied"));
    fireEvent.click(screen.getByTestId("prompt-store-card-studio-bottle"));
    fireEvent.click(await screen.findByTestId("prompt-store-try-button"));

    expect(
      await screen.findByText("Could not copy to clipboard. Please try again."),
    ).toBeInTheDocument();

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    fireEvent.click(screen.getByTestId("prompt-store-card-studio-bottle"));
    expect(
      await screen.findByTestId("prompt-store-detail-not-found"),
    ).toBeInTheDocument();
  });

  it("isolates late collect errors and successes across switched detail modals and preserves session installs", async () => {
    let resolveStaleList: ((value: PromptStoreListResponse) => void) | null = null;
    api.list
      .mockResolvedValueOnce({
        items: [TEXT_SUMMARY, IMAGE_SUMMARY],
        installedIds: [],
        availableTags: ["code"],
        status: SAMPLE_STATUS,
      })
      .mockImplementationOnce(
        () =>
          new Promise<PromptStoreListResponse>((resolve) => {
            resolveStaleList = resolve;
          }),
      );

    api.getDetail.mockImplementation(async (id: string) => {
      if (id === TEXT_SUMMARY.id) {
        return TEXT_DETAIL;
      }

      return IMAGE_DETAIL;
    });

    let rejectCollectA: ((reason: Error) => void) | null = null;
    let resolveCollectA: ((value: PromptStoreInstallResult) => void) | null = null;
    api.install
      .mockImplementationOnce(
        () =>
          new Promise<PromptStoreInstallResult>((_resolve, reject) => {
            rejectCollectA = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<PromptStoreInstallResult>((resolve) => {
            resolveCollectA = resolve;
          }),
      );

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    // 发起 A 的收藏后切换到 B，A 迟到触发 SHA-256 失败不应污染 B 的弹窗状态。
    fireEvent.click(await screen.findByTestId("prompt-store-card-review-checklist"));
    fireEvent.click(await screen.findByTestId("prompt-store-collect-button"));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    fireEvent.click(screen.getByTestId("prompt-store-card-studio-bottle"));
    await screen.findByTestId("prompt-store-collect-button");

    rejectCollectA!(
      new Error(
        formatMarketIntegrityErrorMessage(
          "media/cover.webp",
          SAMPLE_SHA,
          ACTUAL_SHA,
        ),
      ),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("prompt-store-integrity-error"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("prompt-store-collect-button")).toBeEnabled();

    // 再次发起 A 的收藏并触发刷新，在迟到列表快照返回后 A 的已收藏态仍需保留。
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    fireEvent.click(screen.getByTestId("prompt-store-card-review-checklist"));
    fireEvent.click(await screen.findByTestId("prompt-store-collect-button"));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
    );
    fireEvent.click(screen.getByTestId("prompt-store-refresh"));

    resolveCollectA!({
      prompt: SAVED_PROMPT,
      alreadyInstalled: false,
      sourceRef: "prompthub-store:review-checklist@1.0.0",
      copiedImages: [],
      copiedVideos: [],
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("prompt-store-collected-review-checklist"),
      ).toBeInTheDocument();
    });

    resolveStaleList!({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });

    await waitFor(() => {
      expect(
        screen.getByTestId("prompt-store-collected-review-checklist"),
      ).toBeInTheDocument();
    });
  });

  it("refreshes with latest filter after mirror mode switch instead of stale closure", async () => {
    let resolveMirror: ((value: MarketMirrorPreferences) => void) | null = null;
    api.setPreferences.mockImplementationOnce(
      () =>
        new Promise<MarketMirrorPreferences>((resolve) => {
          resolveMirror = resolve;
        }),
    );
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY],
      installedIds: [],
      availableTags: ["code"],
      status: SAMPLE_STATUS,
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    await screen.findByTestId("prompt-store-card-review-checklist");

    fireEvent.click(screen.getByTestId("prompt-store-mirror-toggle"));
    fireEvent.click(screen.getByTestId("prompt-store-type-image"));

    resolveMirror!({
      mirrorMode: "mirror",
      upstreamAggregationEnabled: true,
    });

    await waitFor(() => {
      const lastCall = api.list.mock.calls[api.list.mock.calls.length - 1]?.[0];
      expect(lastCall?.promptType).toBe("image");
      expect(lastCall?.forceRefresh).toBe(true);
    });
  });

  it("reserves duration pill width only on video cards and preserves full hover titles for truncated badges", async () => {
    api.list.mockResolvedValue({
      items: [TEXT_SUMMARY, IMAGE_SUMMARY, VIDEO_UNREVIEWED_SUMMARY],
      installedIds: [],
      availableTags: ["code", "photo", "drone"],
      status: SAMPLE_STATUS,
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "en" },
    );

    const imagePill = await screen.findByTestId(
      "prompt-store-media-pill-studio-bottle",
    );
    expect(imagePill).toHaveAttribute("title", "gpt-image-1 · 4:5");
    expect(imagePill.className).not.toContain("mediaOverlayPillWithDuration");

    const videoPill = await screen.findByTestId(
      "prompt-store-media-pill-community-drone",
    );
    expect(videoPill).toHaveAttribute("title", "veo-3 · slow orbit");
    expect(videoPill.className).toContain("mediaOverlayPillWithDuration");
  });

  it("never exposes raw English fetchStatus.warning text and shows localized human copy across all 7 locales", async () => {
    const RAW_ENGLISH_WARNING =
      "All market sources failed (official: fetch failed; mirror: All market mirrors failed: fetch failed)";

    const localeExpectations: ReadonlyArray<{
      language: "zh" | "zh-TW" | "en" | "ja" | "de" | "fr" | "es";
      cachedSubstring: string;
      emptySubstring: string;
    }> = [
      {
        language: "zh",
        cachedSubstring: "暂时无法连接线上商店，当前显示已缓存内容",
        emptySubstring: "暂时无法连接商店服务",
      },
      {
        language: "zh-TW",
        cachedSubstring: "暫時無法連線至線上商店，目前顯示已快取內容",
        emptySubstring: "暫時無法連線至商店服務",
      },
      {
        language: "en",
        cachedSubstring: "Could not reach the online store. Showing cached items",
        emptySubstring: "Could not reach the store service right now",
      },
      {
        language: "ja",
        cachedSubstring: "オンラインストアに接続できないため",
        emptySubstring: "ストアサービスに接続できませんでした",
      },
      {
        language: "de",
        cachedSubstring: "Der Online-Store ist derzeit nicht erreichbar",
        emptySubstring: "Der Store-Dienst ist derzeit nicht erreichbar",
      },
      {
        language: "fr",
        cachedSubstring: "Impossible de joindre la boutique en ligne",
        emptySubstring: "Impossible de joindre le service de la boutique",
      },
      {
        language: "es",
        cachedSubstring: "No se pudo conectar con la tienda en línea",
        emptySubstring: "No se pudo conectar con el servicio de la tienda",
      },
    ];

    for (const entry of localeExpectations) {
      api.list.mockResolvedValueOnce({
        items: [TEXT_SUMMARY],
        installedIds: [],
        availableTags: ["code"],
        status: {
          sourceLayer: "cache",
          fetchedAt: "2026-12-16T00:00:00.000Z",
          stale: true,
          mirrorUsed: false,
          warning: RAW_ENGLISH_WARNING,
        },
      });

      const cachedRender = await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: entry.language },
      );

      const cachedBanner = await screen.findByTestId(
        "prompt-store-offline-banner",
      );
      expect(cachedBanner.textContent).toContain(entry.cachedSubstring);
      expect(cachedBanner.textContent).not.toContain("All market sources failed");
      expect(cachedBanner.textContent).not.toContain("fetch failed");
      expect(cachedBanner.textContent).not.toContain("`");
      cachedRender.unmount();

      api.list.mockResolvedValueOnce({
        items: [],
        installedIds: [],
        availableTags: [],
        status: {
          sourceLayer: "l0",
          fetchedAt: "1970-01-01T00:00:00.000Z",
          stale: true,
          mirrorUsed: false,
          warning: RAW_ENGLISH_WARNING,
        },
      });

      const emptyRender = await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: entry.language },
      );

      const emptyBanner = await screen.findByTestId(
        "prompt-store-offline-banner",
      );
      expect(emptyBanner.textContent).toContain(entry.emptySubstring);
      expect(emptyBanner.textContent).not.toContain("All market sources failed");
      expect(emptyBanner.textContent).not.toContain("fetch failed");
      expect(emptyBanner.textContent).not.toContain("`");
      emptyRender.unmount();
    }
  });

  it("classifies abort, DNS, proxy, TLS, and Chromium net errors as network warnings and aligns empty catalog state across all 7 locales", async () => {
    const networkWarnings = [
      "The operation was aborted",
      "AbortError: signal is aborted without reason",
      "net::ERR_NAME_NOT_RESOLVED",
      "net::ERR_CONNECTION_REFUSED",
      "net::ERR_PROXY_CONNECTION_FAILED",
      "net::ERR_TIMED_OUT",
      "net::ERR_SSL_PROTOCOL_ERROR",
      "net::ERR_NETWORK_CHANGED",
      "getaddrinfo EAI_AGAIN prompthub-market-edge.workers.dev",
      "connect EHOSTUNREACH 104.21.21.68:443",
      "connect ENETUNREACH 2606:4700::1",
    ];
    for (const warning of networkWarnings) {
      expect(isPromptStoreNetworkErrorWarning(warning)).toBe(true);
    }
    expect(isPromptStoreNetworkErrorWarning(undefined)).toBe(false);
    expect(isPromptStoreNetworkErrorWarning("")).toBe(false);
    expect(isPromptStoreNetworkErrorWarning("Catalog is empty")).toBe(false);

    const localeEmptyExpectations: ReadonlyArray<{
      language: "zh" | "zh-TW" | "en" | "ja" | "de" | "fr" | "es";
      networkEmptyTitle: string;
      syncingTitle: string;
    }> = [
      {
        language: "zh",
        networkEmptyTitle: "暂时无法连接商店服务",
        syncingTitle: "社区精选还在同步中",
      },
      {
        language: "zh-TW",
        networkEmptyTitle: "暫時無法連線至商店服務",
        syncingTitle: "社群精選仍在同步中",
      },
      {
        language: "en",
        networkEmptyTitle: "Unable to reach the Prompt Store",
        syncingTitle: "Community picks are syncing",
      },
      {
        language: "ja",
        networkEmptyTitle: "ストアサービスに接続できません",
        syncingTitle: "コミュニティ厳選を同期中です",
      },
      {
        language: "de",
        networkEmptyTitle: "Prompt-Store nicht erreichbar",
        syncingTitle: "Community-Empfehlungen werden synchronisiert",
      },
      {
        language: "fr",
        networkEmptyTitle: "Impossible de joindre la boutique",
        syncingTitle: "Synchronisation des sélections de la communauté en cours",
      },
      {
        language: "es",
        networkEmptyTitle: "No se puede conectar con la tienda",
        syncingTitle: "Las selecciones de la comunidad se están sincronizando",
      },
    ];

    for (const entry of localeEmptyExpectations) {
      api.list.mockResolvedValueOnce({
        items: [],
        installedIds: [],
        availableTags: [],
        status: {
          sourceLayer: "l0",
          fetchedAt: "1970-01-01T00:00:00.000Z",
          stale: true,
          mirrorUsed: false,
          warning: "All market sources failed (official: net::ERR_NAME_NOT_RESOLVED)",
        },
      });

      const netFailRender = await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: entry.language },
      );

      const emptyBox = await screen.findByTestId("prompt-store-empty");
      expect(emptyBox.textContent).toContain(entry.networkEmptyTitle);
      expect(emptyBox.textContent).not.toContain(entry.syncingTitle);
      expect(
        within(emptyBox).getByTestId("prompt-store-empty-share-button"),
      ).toBeInTheDocument();
      netFailRender.unmount();
    }

    // 真实断网空目录（navigator.onLine = false）：展示离线空态，不误显同步中
    const onLineDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "onLine",
    );
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => false,
    });
    try {
      api.list.mockResolvedValueOnce({
        items: [],
        installedIds: [],
        availableTags: [],
        status: {
          sourceLayer: "l0",
          fetchedAt: "1970-01-01T00:00:00.000Z",
          stale: false,
          mirrorUsed: false,
        },
      });

      const offlineRender = await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: "zh" },
      );

      const offlineEmptyBox = await screen.findByTestId("prompt-store-empty");
      expect(offlineEmptyBox.textContent).toContain("当前处于离线状态");
      expect(offlineEmptyBox.textContent).not.toContain("社区精选还在同步中");
      offlineRender.unmount();
    } finally {
      if (onLineDescriptor) {
        Object.defineProperty(navigator, "onLine", onLineDescriptor);
      } else {
        Object.defineProperty(navigator, "onLine", {
          configurable: true,
          get: () => true,
        });
      }
    }

    // 真实在线且无网络故障空目录：保留「社区精选还在同步中」
    api.list.mockResolvedValueOnce({
      items: [],
      installedIds: [],
      availableTags: [],
      status: {
        sourceLayer: "official",
        fetchedAt: "2026-12-16T00:00:00.000Z",
        stale: false,
        mirrorUsed: false,
      },
    });
    const onlineEmptyRender = await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "zh" },
    );
    const onlineEmptyBox = await screen.findByTestId("prompt-store-empty");
    expect(onlineEmptyBox.textContent).toContain("社区精选还在同步中");
    onlineEmptyRender.unmount();
  });
});
