import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { SkillStore } from "../../../src/renderer/components/skill/SkillStore";
import { MarketTrustBadge } from "../../../src/renderer/components/ui/MarketTrustBadge";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

describe("Community store de-officialization and share launchers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installWindowMocks({
      api: {
        promptStore: {
          list: vi.fn().mockResolvedValue({
            items: [],
            total: 0,
            status: {
              sourceLayer: "official",
              fetchedAt: "2026-12-07T00:00:00.000Z",
              stale: false,
              mirrorUsed: false,
            },
          }),
        },
        settings: {
          get: vi.fn().mockResolvedValue({
            device: { storeAutoSync: false, storeSyncCadence: "1d" },
          }),
        },
      },
    });
    window.api.communityShare = {
      listLocalRecords: vi.fn().mockResolvedValue([]),
      prepareShare: vi.fn(),
      publishShare: vi.fn(),
      updateShare: vi.fn(),
      publishPackageShare: vi.fn(),
      updatePackageShare: vi.fn(),
      unpublishShare: vi.fn(),
      inspectPackageForShare: vi.fn(),
      exportSubmissionBundle: vi.fn(),
      fetchSharePreview: vi.fn(),
      fetchPackageShareDetail: vi.fn(),
      importShare: vi.fn(),
      installCommunityPackage: vi.fn(),
      listCommunityShares: vi.fn(),
      likeShare: vi.fn(),
      reportShare: vi.fn(),
      onShareDeepLink: vi.fn().mockReturnValue(() => undefined),
    };
  });

  it("renders MarketTrustBadge only for curated tier as 精选/Curated and returns null for non-curated tiers", async () => {
    const zhView = await renderWithI18n(<MarketTrustBadge trust="curated" />, {
      language: "zh",
    });
    expect(screen.getByText("精选")).toBeInTheDocument();
    expect(screen.queryByText("官方精选")).not.toBeInTheDocument();
    zhView.unmount();

    const enView = await renderWithI18n(<MarketTrustBadge trust="curated" />, {
      language: "en",
    });
    expect(screen.getByText("Curated")).toBeInTheDocument();
    expect(screen.queryByText("Official Curated")).not.toBeInTheDocument();
    enView.unmount();

    const upstreamView = await renderWithI18n(
      <MarketTrustBadge trust="upstream" />,
      { language: "zh" },
    );
    expect(upstreamView.container).toBeEmptyDOMElement();
    upstreamView.unmount();

    const unreviewedView = await renderWithI18n(
      <MarketTrustBadge trust="unreviewed" />,
      { language: "zh" },
    );
    expect(unreviewedView.container).toBeEmptyDOMElement();
  });

  it("shows PromptHub Community Store and Share my Prompt launcher in PromptStoreView", async () => {
    usePromptStore.setState({
      prompts: [
        {
          id: "prompt-1",
          title: "Release Notes Writer",
          description: "Summarizes PRs",
          promptType: "text",
          tags: ["release"],
          isFavorite: false,
          isPinned: false,
          usageCount: 0,
          version: 1,
          currentVersion: 1,
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByRole("heading", { name: "PromptHub 社区商店" }),
    ).toBeInTheDocument();
    const headerShareButton = screen.getByTestId("prompt-store-share-trigger");
    expect(headerShareButton).toHaveTextContent("分享我的提示词");
    expect(
      await screen.findByTestId("prompt-store-empty-share-button"),
    ).toBeInTheDocument();

    fireEvent.click(headerShareButton);
    expect(
      await screen.findByTestId("community-share-asset-picker"),
    ).toBeInTheDocument();
    expect(screen.getByText("Release Notes Writer")).toBeInTheDocument();
  });

  it("replaces official coming-soon placeholder with community empty state and opens picker", async () => {
    useSkillStore.setState({
      selectedStoreSourceId: "official",
      skills: [
        {
          id: "skill-1",
          name: "Code Reviewer",
          description: "Reviews git diffs",
          folderPath: "/tmp/code-reviewer",
          sourceType: "local",
          enabled: true,
          tags: [],
          createdAt: 1,
          updatedAt: 1,
        } as never,
      ],
      danglingSkillIds: new Set<string>(),
    });

    await renderWithI18n(
      <ToastProvider>
        <SkillStore />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByRole("heading", { name: "PromptHub 社区商店" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/官方商店暂未开放/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("skill-store-empty-share-button"));
    await waitFor(() => {
      expect(
        screen.getByTestId("community-share-asset-picker"),
      ).toBeInTheDocument();
    });
    expect(screen.getByText("Code Reviewer")).toBeInTheDocument();
  });
});
