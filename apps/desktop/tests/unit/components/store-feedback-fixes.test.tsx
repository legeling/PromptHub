import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { Sidebar } from "../../../src/renderer/components/layout/Sidebar";
import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { SkillStore } from "../../../src/renderer/components/skill/SkillStore";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { mergePersistedSkillState } from "../../../src/renderer/stores/skill/skill-store-persistence";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

describe("Feedback #18 & #19: Prompt Store offline/jargon and Skill Store default/zero badges", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUIStore.setState({
      appModule: "skill",
      isSidebarCollapsed: false,
    });
  });

  it("Feedback #18: never cries offline when online on l0 empty catalog and eliminates jargon", async () => {
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    try {
      installWindowMocks({
        api: {
          promptStore: {
            list: vi.fn().mockResolvedValue({
              items: [],
              installedIds: [],
              availableTags: [],
              status: {
                sourceLayer: "l0",
                fetchedAt: "2026-12-07T04:00:00.000Z",
                stale: true,
                mirrorUsed: false,
              },
            }),
          },
          market: {
            getPreferences: vi.fn().mockResolvedValue({ mode: "auto" }),
          },
        },
      });

      await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: "zh" },
      );

      const emptyBox = await screen.findByTestId("prompt-store-empty");
      expect(emptyBox).toHaveTextContent("社区精选还在同步中");
      expect(
        screen.queryByTestId("prompt-store-offline-banner"),
      ).not.toBeInTheDocument();

      const mirrorButton = screen.getByTestId("prompt-store-mirror-toggle");
      expect(mirrorButton).toHaveTextContent("默认线路");
      expect(mirrorButton).not.toHaveTextContent("离线快照");
      expect(mirrorButton).not.toHaveTextContent("自动选路");

      const allTrustPill = screen.getByTestId("prompt-store-trust-all");
      const curatedTrustPill = screen.getByTestId("prompt-store-trust-curated");
      expect(allTrustPill).toHaveTextContent("全部");
      expect(curatedTrustPill).toHaveTextContent("精选");
      expect(
        screen.queryByTestId("prompt-store-trust-upstream"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("prompt-store-trust-unreviewed"),
      ).not.toBeInTheDocument();

      expect(
        screen.queryByText(
          /重新联网|离线快照|上游注册表|自动选路|官方直连|社区未审|公开目录|精选与公开推荐/,
        ),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("prompt-store-empty-share-button"),
      ).toBeInTheDocument();
    } finally {
      onLineSpy.mockRestore();
    }
  });

  it("Feedback #18: shows network error banner with Refresh action when warning is a real network timeout", async () => {
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    try {
      installWindowMocks({
        api: {
          promptStore: {
            list: vi.fn().mockResolvedValue({
              items: [],
              installedIds: [],
              availableTags: [],
              status: {
                sourceLayer: "l0",
                fetchedAt: "2026-12-07T04:00:00.000Z",
                stale: true,
                mirrorUsed: false,
                warning: "Network timeout while fetching catalog",
              },
            }),
          },
          market: {
            getPreferences: vi.fn().mockResolvedValue({ mode: "auto" }),
          },
        },
      });

      await renderWithI18n(
        <ToastProvider>
          <PromptStoreView />
        </ToastProvider>,
        { language: "zh" },
      );

      const banner = await screen.findByTestId("prompt-store-offline-banner");
      expect(banner).toHaveTextContent(
        "暂时无法连接商店服务，请检查网络或代理设置后点击刷新重试。",
      );
      expect(banner).not.toHaveTextContent("Network timeout while fetching catalog");
      expect(within(banner).getByRole("button", { name: "刷新" })).toBeInTheDocument();
      expect(within(banner).queryByRole("button", { name: "重新联网" })).not.toBeInTheDocument();
    } finally {
      onLineSpy.mockRestore();
    }
  });

  it("Feedback #19: hides 0 badges for unloaded Skill store sources and shows positive counts only", async () => {
    installWindowMocks();
    useSkillStore.setState({
      storeView: "store",
      selectedStoreSourceId: "community",
      remoteStoreEntries: {
        community: {
          loadedAt: Date.now(),
          error: null,
          totalCount: 42,
          skills: [],
        },
      },
      customStoreSources: [],
    } as never);

    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <Sidebar currentPage="home" onNavigate={vi.fn()} />
        </ToastProvider>,
        { language: "zh" },
      );
    });

    const officialBtn = screen.getByRole("button", { name: /PromptHub 社区商店/ });
    const claudeBtn = screen.getByRole("button", { name: /Claude Code/ });
    const skillsShBtn = screen.getByRole("button", { name: /skills\.sh/ });

    expect(within(officialBtn).queryByText(/\d/)).not.toBeInTheDocument();
    expect(within(claudeBtn).queryByText(/\d/)).not.toBeInTheDocument();
    expect(within(skillsShBtn).getByText("42")).toBeInTheDocument();
  });

  it("Feedback #19: defaults new and migrated users to skills.sh and triggers remote fetch", async () => {
    const fetchRemoteContent = vi.fn().mockResolvedValue("<html></html>");
    installWindowMocks({
      api: {
        skill: { fetchRemoteContent },
        settings: {
          get: vi.fn().mockResolvedValue({
            device: { storeAutoSync: false, storeSyncCadence: "1d" },
          }),
        },
      },
    });

    const baseState = useSkillStore.getState();
    const migrated = mergePersistedSkillState(
      { selectedStoreSourceId: "official", remoteStoreEntries: {} },
      baseState,
    );
    expect(migrated.selectedStoreSourceId).toBe("community");

    const explicitOfficial = mergePersistedSkillState(
      {
        selectedStoreSourceId: "official",
        hasExplicitStoreSourceSelection: true,
        remoteStoreEntries: {},
      },
      baseState,
    );
    expect(explicitOfficial.selectedStoreSourceId).toBe("official");

    useSkillStore.setState({
      selectedStoreSourceId: "community",
      hasExplicitStoreSourceSelection: false,
      remoteStoreEntries: {},
      danglingSkillIds: new Set<string>(),
    });

    await renderWithI18n(
      <ToastProvider>
        <SkillStore />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByRole("heading", { level: 2, name: "skills.sh" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(fetchRemoteContent).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId("skill-store-share-trigger"));
    expect(
      await screen.findByTestId("community-share-asset-picker"),
    ).toBeInTheDocument();
  });
});
