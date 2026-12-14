import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareListItem,
  CommunitySharePackageRemoteDetail,
  PluginMarketEntry,
  RegistrySkill,
  Skill,
} from "@prompthub/shared/types";

import { CommunitySkillDetailPanel } from "../../../src/renderer/components/skill/CommunitySkillDetailPanel";
import { SkillStore } from "../../../src/renderer/components/skill/SkillStore";
import { McpMarketView } from "../../../src/renderer/components/mcp/McpMarketView";
import { PluginStoreDetailModal } from "../../../src/renderer/components/plugin/PluginStoreViews";
import {
  buildCommunitySkillSourceId,
  loadCommunitySkillStoreItems,
  mapCommunityShareToRegistrySkill,
} from "../../../src/renderer/services/skill-community-store";
import {
  buildCommunityPluginSourceId,
  loadCommunityPluginMarketEntries,
  mapCommunityShareToPluginMarketEntry,
} from "../../../src/renderer/services/plugin-community-store";
import { findInstalledRegistrySkill } from "../../../src/renderer/services/skill-store-update";
import { usePluginStore } from "../../../src/renderer/stores/plugin.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createCommunitySkillListItem(): CommunityShareListItem {
  return {
    shareId: "sk12ab34cd56",
    kind: "skill",
    version: 1,
    title: "Deploy Helper",
    description: "Community deployment skill",
    author: "alice",
    license: "MIT",
    tags: ["deploy"],
    trust: "unreviewed",
    uses: 12,
    likes: 5,
    shareUrl: "https://market.example.com/s/skill/sk12ab34cd56",
    deepLinkUrl: "prompthub://share/skill/sk12ab34cd56",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    packageName: "deploy-helper",
    packageSourceMode: "zip",
    packageFileCount: 3,
    packageTotalBytes: 4096,
    packageSha256: "a".repeat(64),
    packageBytes: 2048,
    packageSafetySummary: "Static safety check passed",
  };
}

function createCommunityPluginListItem(): CommunityShareListItem {
  return {
    shareId: "pl12ab34cd56",
    kind: "plugin",
    version: 1,
    title: "Ops Bundle",
    description: "Community ops plugin",
    author: "bob",
    license: "MIT",
    tags: ["ops"],
    trust: "unreviewed",
    uses: 9,
    likes: 4,
    shareUrl: "https://market.example.com/s/plugin/pl12ab34cd56",
    deepLinkUrl: "prompthub://share/plugin/pl12ab34cd56",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    packageName: "ops-bundle",
    packageSourceMode: "github",
    packageFileCount: 5,
    packageTotalBytes: 8192,
    packageGithubRepoUrl: "https://github.com/acme/ops-bundle",
    packageGithubRef: "main",
    packageSafetySummary: "GitHub source verified",
  };
}

describe("Skill & Plugin Community Store integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installWindowMocks();
  });

  it("never matches a same-name manual Skill to a community Skill in findInstalledRegistrySkill", () => {
    const communitySkill: RegistrySkill = mapCommunityShareToRegistrySkill(
      createCommunitySkillListItem(),
    );
    const manualSkill: Skill = {
      id: "manual-skill-1",
      name: "deploy-helper",
      description: "My manual skill",
      content: "# Manual",
      protocol_type: "skill",
      version: "1.0.0",
      author: "me",
      tags: [],
      is_favorite: false,
      source_id: undefined,
      source_url: undefined,
      registry_slug: "community-sk12ab34cd56",
      created_at: Date.now(),
      updated_at: Date.now(),
    };

    expect(findInstalledRegistrySkill([manualSkill], communitySkill)).toBeNull();

    const linkedSkill: Skill = {
      ...manualSkill,
      id: "community-skill-1",
      source_id: buildCommunitySkillSourceId("sk12ab34cd56"),
    };
    expect(
      findInstalledRegistrySkill([manualSkill, linkedSkill], communitySkill)?.id,
    ).toBe("community-skill-1");
  });

  it("degrades gracefully when community catalog endpoints are offline or reject", async () => {
    window.api.communityShare.listCommunityShares = vi
      .fn()
      .mockRejectedValue(new Error("Network offline"));

    expect(await loadCommunitySkillStoreItems()).toEqual([]);
    expect(await loadCommunityPluginMarketEntries()).toEqual([]);
  });

  it("merges community plugins into prompthub-official without curated trust and preserves official plugins on community failure", async () => {
    const officialEntry: PluginMarketEntry = {
      id: "prompthub-official:curated-demo",
      marketplaceId: "prompthub-official",
      name: "curated-demo",
      displayName: "Curated Demo",
      description: "Official curated plugin",
      trustLevel: "official",
      source: { kind: "market", sourceId: "prompthub-official" },
      tags: ["demo"],
    };

    window.api.plugin.getLibrary = vi.fn().mockResolvedValue({
      version: 1,
      updatedAt: "2026-12-14T00:00:00.000Z",
      plugins: [],
    });
    window.api.plugin.getTargetMatrix = vi.fn().mockResolvedValue([]);
    window.api.plugin.listMarketSources = vi.fn().mockResolvedValue([
      {
        id: "prompthub-official",
        displayName: "PromptHub Store",
        repository: "legeling/prompthub-market",
        marketplaceFile: "plugins.json",
        rawJsonUrl: "https://example.com/plugins.json",
        trustLevel: "official",
      },
    ]);
    window.api.plugin.listMarket = vi.fn().mockResolvedValue([officialEntry]);
    window.api.communityShare.listCommunityShares = vi.fn().mockResolvedValue({
      kind: "plugin",
      items: [createCommunityPluginListItem()],
      page: 1,
      pageSize: 50,
      total: 1,
      hasMore: false,
    });

    await usePluginStore.getState().load({ force: true });
    const entries = usePluginStore.getState().marketEntries;
    expect(entries).toHaveLength(2);
    const communityEntry = entries.find(
      (entry) => entry.communityShareId === "pl12ab34cd56",
    )!;
    expect(communityEntry.trustLevel).toBe("community");
    expect(communityEntry.id).toBe(buildCommunityPluginSourceId("pl12ab34cd56"));

    // Community API failure still leaves official entries intact with no market error
    window.api.communityShare.listCommunityShares = vi
      .fn()
      .mockRejectedValue(new Error("Edge timeout"));
    await usePluginStore.getState().load({ force: true });
    expect(usePluginStore.getState().marketEntries).toHaveLength(1);
    expect(usePluginStore.getState().marketErrors).toEqual({});
  });

  it("renders CommunitySkillDetailPanel with metadata, engagement bar, and requires risk confirmation before install", async () => {
    const skillItem = createCommunitySkillListItem();
    const skill = mapCommunityShareToRegistrySkill(skillItem);
    const detail: CommunitySharePackageRemoteDetail = {
      shareId: skillItem.shareId,
      kind: "skill",
      version: 1,
      title: skillItem.title,
      description: skillItem.description,
      author: skillItem.author,
      license: "MIT",
      visibility: "public",
      tags: ["deploy"],
      trust: "unreviewed",
      shareUrl: skillItem.shareUrl,
      deepLinkUrl: skillItem.deepLinkUrl,
      payload: {
        kind: "skill",
        sourceMode: "zip",
        name: "deploy-helper",
        tags: ["deploy"],
        fileCount: 3,
        totalBytes: 4096,
        safetySummary: "Static safety check passed",
        packageArchive: {
          sha256: "a".repeat(64),
          byteSize: 2048,
          fileCount: 3,
        },
        readmeExcerpt: "# Deploy Helper README",
      },
      packageSha256: "a".repeat(64),
      packageBytes: 2048,
      downloadUrl: "https://market.example.com/v1/community/shares/package/skill/sk12ab34cd56",
      uses: 12,
      likes: 5,
      createdAt: skillItem.createdAt,
      updatedAt: skillItem.updatedAt,
    };

    window.api.communityShare.fetchPackageShareDetail = vi
      .fn()
      .mockResolvedValue(detail);
    const installMock = vi.fn().mockResolvedValue({
      kind: "skill",
      shareId: skillItem.shareId,
      assetId: "installed-skill-id",
      name: "deploy-helper",
      version: 1,
      sourceMode: "zip",
      mode: "create",
    });
    window.api.communityShare.installCommunityPackage = installMock;
    const loadSkillsSpy = vi.spyOn(useSkillStore.getState(), "loadSkills").mockResolvedValue();

    await renderWithI18n(
      <ToastProvider>
        <CommunitySkillDetailPanel
          skill={skill}
          installedSkill={null}
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByText(/# Deploy Helper README/),
    ).toBeVisible();
    expect(screen.getByTestId("community-share-engagement-bar")).toBeVisible();
    expect(screen.getByTestId("skill-detail-risk-banner")).toBeVisible();

    // Clicking install opens risk confirmation dialog first (does NOT install immediately)
    fireEvent.click(screen.getByTestId("community-skill-install-button"));
    expect(installMock).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole("button", {
      name: /Confirm & install/i,
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(installMock).toHaveBeenCalledWith({
        kind: "skill",
        shareId: "sk12ab34cd56",
        confirmedRisk: true,
        mode: "create",
        targetAssetId: undefined,
      });
    });
    expect(loadSkillsSpy).toHaveBeenCalled();
  });

  it("renders PluginStoreDetailModal for community plugin with engagement bar & risk confirmation dialog", async () => {
    const entry = mapCommunityShareToPluginMarketEntry(
      createCommunityPluginListItem(),
    );
    expect(entry.version).toBe("1");
    const onInstall = vi.fn();
    window.api.communityShare.fetchPackageShareDetail = vi
      .fn()
      .mockResolvedValue({
        shareId: "pl12ab34cd56",
        kind: "plugin",
        version: 1,
        title: "Ops Bundle",
        description: "Community ops plugin",
        author: "bob",
        license: "MIT",
        visibility: "public",
        tags: ["ops"],
        trust: "unreviewed",
        shareUrl: "https://market.example.com/s/plugin/pl12ab34cd56",
        deepLinkUrl: "prompthub://share/plugin/pl12ab34cd56",
        payload: {
          kind: "plugin",
          sourceMode: "github",
          name: "ops-bundle",
          tags: ["ops"],
          fileCount: 5,
          totalBytes: 8192,
          safetySummary: "GitHub source verified",
          github: {
            repoUrl: "https://github.com/acme/ops-bundle",
            owner: "acme",
            repo: "ops-bundle",
            ref: "main",
          },
        },
        uses: 9,
        likes: 4,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      });

    await renderWithI18n(
      <ToastProvider>
        <PluginStoreDetailModal
          entry={entry}
          installed={false}
          installing={false}
          previewing={false}
          onClose={vi.fn()}
          onCopyCodexLink={vi.fn()}
          onInstall={onInstall}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-plugin-detail-meta"),
    ).toBeVisible();
    expect(screen.getByText("v1")).toBeVisible();
    expect(screen.queryByText("vv1")).not.toBeInTheDocument();
    expect(screen.getByTestId("community-share-engagement-bar")).toBeVisible();

    fireEvent.click(screen.getByTestId("plugin-detail-install-button"));
    expect(onInstall).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole("button", {
      name: /Confirm & install/i,
    });
    fireEvent.click(confirmBtn);
    expect(onInstall).toHaveBeenCalledWith(entry);
  });

  it("includes community skills in official SkillStore count, hides empty box when community items exist, and prevents header button wrapping", async () => {
    const communityItem = createCommunitySkillListItem();
    window.api.communityShare.listCommunityShares = vi.fn().mockResolvedValue({
      kind: "skill",
      items: [communityItem],
      page: 1,
      pageSize: 50,
      total: 1,
      hasMore: false,
    });
    useSkillStore.setState({
      skills: [],
      selectedStoreSourceId: "official",
      remoteStoreEntries: {},
      customStoreSources: [],
      storeCategory: "all",
      storeSearchQuery: "",
      selectedRegistrySlug: null,
    });

    await renderWithI18n(
      <ToastProvider>
        <SkillStore />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(await screen.findByText("Deploy Helper")).toBeVisible();
    expect(screen.getByText("1 个 Skill")).toBeVisible();
    expect(screen.queryByText("0 个 Skill")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-community-store-empty"),
    ).not.toBeInTheDocument();

    // Header action buttons stay single-line and non-shrinking on narrow viewports
    expect(screen.getByTestId("skill-store-share-trigger")).toHaveClass(
      "whitespace-nowrap",
      "shrink-0",
    );
    const batchButton = screen.getByRole("button", { name: "批量管理商店" });
    expect(batchButton).toHaveClass("whitespace-nowrap", "shrink-0");

    // Switching to Curated excludes unreviewed community uploads
    fireEvent.click(screen.getByTestId("skill-store-trust-curated"));
    expect(await screen.findByText("0 个 Skill")).toBeVisible();
    expect(screen.queryByText("Deploy Helper")).not.toBeInTheDocument();
  });

  it("renders McpMarketView header with wrapping responsive controls and non-wrapping action buttons", async () => {
    await renderWithI18n(
      <ToastProvider>
        <McpMarketView
          templates={[]}
          remoteTemplates={[]}
          sources={[
            {
              id: "prompthub-official",
              label: "PromptHub 社区商店",
              url: "https://market.example.com",
              description: "社区共建的 MCP 目录",
              trustLevel: "official",
            },
          ]}
          selectedSourceId="prompthub-official"
          installedServers={[]}
          onInstall={vi.fn().mockResolvedValue(undefined)}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByTestId("mcp-store-share-trigger")).toHaveClass(
      "whitespace-nowrap",
      "shrink-0",
    );
    expect(screen.getByTestId("mcp-store-trust-all")).toHaveClass(
      "whitespace-nowrap",
      "shrink-0",
    );
    expect(screen.getByTestId("mcp-store-trust-curated")).toHaveClass(
      "whitespace-nowrap",
      "shrink-0",
    );
    const searchInput = screen.getByRole("textbox");
    expect(searchInput.closest("form")).toHaveClass("flex-1", "min-w-48");
    expect(searchInput.closest("form")).not.toHaveClass("min-w-[21rem]");
  });
});
