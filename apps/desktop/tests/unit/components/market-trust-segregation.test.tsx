import { createRef } from "react";
import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type {
  McpMarketSource,
  McpMarketTemplate,
  PluginMarketEntry,
  RegistrySkill,
} from "@prompthub/shared/types";

import { McpMarketDetailModal } from "../../../src/renderer/components/mcp/McpMarketDetailModal";
import { McpMarketView } from "../../../src/renderer/components/mcp/McpMarketView";
import { OFFICIAL_MCP_SOURCE_ID } from "../../../src/renderer/components/mcp/mcp-market-labels";
import {
  PluginStoreCatalog,
  PluginStoreDetailModal,
} from "../../../src/renderer/components/plugin/PluginStoreViews";
import { SkillStore } from "../../../src/renderer/components/skill/SkillStore";
import { SkillStoreCatalog } from "../../../src/renderer/components/skill/SkillStoreCatalog";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import de from "../../../src/renderer/i18n/locales/de.json";
import en from "../../../src/renderer/i18n/locales/en.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import ja from "../../../src/renderer/i18n/locales/ja.json";
import zhTW from "../../../src/renderer/i18n/locales/zh-TW.json";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const ALL_LOCALES: Record<string, Record<string, unknown>> = {
  de,
  en,
  es,
  fr,
  ja,
  zh,
  "zh-TW": zhTW,
};

const COMMUNITY_SKILL: RegistrySkill = {
  slug: "community-lint",
  name: "Community Lint",
  description: "Unreviewed community linter skill",
  category: "dev",
  icon_emoji: "🔍",
  icon_background: "#fef3c7",
  author: "guest",
  source_url: "https://github.com/example/community-lint",
  source_id: "community-lint-1",
  tags: ["lint"],
  version: "1.0.0",
  content: "# Lint",
};

const MCP_REGISTRY_TEMPLATE: McpMarketTemplate = {
  id: "registry-compare",
  name: "compare",
  displayName: "Compare MCP",
  description: "Upstream MCP Registry community server",
  transport: "stdio",
  command: "npx",
  args: ["-y", "compare-mcp"],
  tags: ["compare"],
  source: {
    id: "modelcontextprotocol",
    label: "MCP Registry",
    trustLevel: "official",
  },
};

const PROMPTHUB_OFFICIAL_MCP_TEMPLATE: McpMarketTemplate = {
  id: "prompthub-curated-fs",
  name: "prompthub-fs",
  displayName: "PromptHub Curated FS",
  description: "Curated official MCP",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@prompthub/fs-mcp"],
  tags: ["files"],
  source: {
    id: OFFICIAL_MCP_SOURCE_ID,
    label: "Official Store",
    trustLevel: "official",
  },
};

const COMMUNITY_MCP_TEMPLATE: McpMarketTemplate = {
  id: "community-notes",
  name: "notes",
  displayName: "Community Notes MCP",
  description: "Unreviewed community MCP",
  transport: "stdio",
  command: "npx",
  args: ["-y", "community-notes-mcp"],
  tags: ["notes"],
  source: {
    id: "community-hub",
    label: "Community Hub",
    trustLevel: "community",
  },
};

const MCP_SOURCES: McpMarketSource[] = [
  {
    id: "modelcontextprotocol",
    label: "MCP Registry",
    url: "https://registry.modelcontextprotocol.io",
    trustLevel: "official",
  },
  {
    id: OFFICIAL_MCP_SOURCE_ID,
    label: "Official Store",
    url: "https://prompthub.local/official",
    trustLevel: "official",
  },
];

const CURATED_PLUGIN: PluginMarketEntry = {
  id: "plugin-official",
  marketplaceId: "prompthub-official",
  name: "official-kit",
  displayName: "Official Kit",
  description: "Curated plugin bundle",
  trustLevel: "official",
  source: {
    kind: "market",
    label: "Official Store",
  },
};

const CODEX_OFFICIAL_PLUGIN: PluginMarketEntry = {
  id: "plugin-codex-linear",
  marketplaceId: "openai-curated",
  name: "linear",
  displayName: "Linear Codex Plugin",
  description: "Official Codex plugin",
  trustLevel: "official",
  source: {
    kind: "market",
    label: "OpenAI Curated",
  },
};

const COMMUNITY_PLUGIN: PluginMarketEntry = {
  id: "plugin-community",
  marketplaceId: "community-feed",
  name: "community-kit",
  displayName: "Community Kit",
  description: "Unreviewed community plugin",
  trustLevel: "community",
  source: {
    kind: "market",
    label: "Community Feed",
  },
};

/**
 * 递归提取嵌套对象的所有点分叶子键路径，用于校验 7 语言文案全覆盖。
 *
 * @param {Record<string, unknown>} obj 目标语言对象
 * @param {string} prefix 当前路径前缀
 * @returns {string[]} 排序后的叶子键路径列表
 * @throws {Error} 本函数不主动抛出异常
 */
function collectLeafKeys(
  obj: Record<string, unknown>,
  prefix: string,
): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const nextPath = `${prefix}.${key}`;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      keys.push(...collectLeafKeys(value as Record<string, unknown>, nextPath));
    } else {
      keys.push(nextPath);
    }
  }

  return keys.sort();
}

describe("Four-in-one market curated badges and community risk notices", () => {
  it("renders community skills directly with an executable risk banner and omits non-curated trust badges", async () => {
    const scrollRef = createRef<HTMLDivElement>();

    await renderWithI18n(
      <div ref={scrollRef}>
        <SkillStoreCatalog
          availableLabel="Available"
          batchMode={false}
          hasPotentialUpdate={() => false}
          importedLabel="Imported"
          installed={[]}
          installingSourceIds={{}}
          isSkillInstalled={() => false}
          onOpenSkillDetail={vi.fn()}
          onQuickInstall={vi.fn()}
          onSelectSkill={vi.fn()}
          onToggleBatchSelection={vi.fn()}
          recommended={[COMMUNITY_SKILL]}
          scrollRef={scrollRef}
          selectedSourceIds={new Set()}
          storeLabel="Community Store"
          storeTone="community"
        />
      </div>,
      { language: "en" },
    );

    expect(
      screen.queryByTestId("skill-store-unreviewed-section"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-store-unreviewed-toggle"),
    ).not.toBeInTheDocument();

    const riskBanner = screen.getByTestId("skill-store-risk-banner");
    expect(riskBanner).toHaveAttribute("data-risk-variant", "executable");
    expect(screen.getByText("Community Lint")).toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-store-card-trust-community-lint"),
    ).not.toBeInTheDocument();
  });

  it("shows ClawHub scroll-load continuation pill and risk banner immediately without unreviewed collapse", async () => {
    installWindowMocks({
      api: {
        settings: {
          get: vi.fn().mockResolvedValue({ device: { storeAutoSync: false } }),
        },
        skill: {
          fetchRemoteContent: vi.fn().mockResolvedValue("{}"),
        },
      },
    });
    useSettingsStore.setState({
      device: {
        storeAutoSync: false,
        storeSyncCadence: "1d",
      },
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    useSkillStore.setState({
      skills: [],
      selectedSkillId: null,
      isLoading: false,
      error: null,
      storeView: "store",
      registrySkills: [],
      isLoadingRegistry: false,
      storeCategory: "all",
      storeSearchQuery: "",
      selectedRegistrySlug: null,
      customStoreSources: [],
      selectedStoreSourceId: "clawhub",
      remoteStoreEntries: {
        clawhub: {
          skills: [COMMUNITY_SKILL],
          loadedAt: Date.now(),
          query: "recommended",
          pageSize: 24,
          nextCursor: "cursor-page-2",
          totalCount: 48,
        },
      },
      translationCache: {},
    });

    await renderWithI18n(
      <ToastProvider>
        <SkillStore />
      </ToastProvider>,
      { language: "en" },
    );

    expect(screen.getByTestId("skill-store-risk-banner")).toBeInTheDocument();
    expect(screen.getByText("Community Lint")).toBeInTheDocument();
    expect(screen.getByText("Scroll down to load more")).toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-store-unreviewed-toggle"),
    ).not.toBeInTheDocument();
  });

  it("renders all MCP templates in a unified grid with executable risk banners and curated-only trust badges", async () => {
    await renderWithI18n(
      <>
        <McpMarketView
          templates={[PROMPTHUB_OFFICIAL_MCP_TEMPLATE]}
          remoteTemplates={[MCP_REGISTRY_TEMPLATE, COMMUNITY_MCP_TEMPLATE]}
          sources={MCP_SOURCES}
          selectedSourceId="modelcontextprotocol"
          installedServers={[]}
          onInstall={vi.fn().mockResolvedValue(undefined)}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
        <McpMarketDetailModal
          template={COMMUNITY_MCP_TEMPLATE}
          onClose={vi.fn()}
          onInstall={vi.fn().mockResolvedValue(undefined)}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
        <McpMarketDetailModal
          template={PROMPTHUB_OFFICIAL_MCP_TEMPLATE}
          onClose={vi.fn()}
          onInstall={vi.fn().mockResolvedValue(undefined)}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </>,
      { language: "en" },
    );

    const catalog = screen.getByTestId("mcp-store-catalog-section");
    expect(
      screen.queryByTestId("mcp-store-unreviewed-section"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("mcp-store-risk-banner")).toHaveAttribute(
      "data-risk-variant",
      "executable",
    );
    expect(within(catalog).getByText("Compare MCP")).toBeInTheDocument();
    expect(within(catalog).getByText("Community Notes MCP")).toBeInTheDocument();
    expect(
      within(catalog).queryByTestId("mcp-store-card-trust-registry-compare"),
    ).not.toBeInTheDocument();
    expect(
      within(catalog).queryByTestId("mcp-store-card-trust-community-notes"),
    ).not.toBeInTheDocument();

    const detailRiskBanners = screen.getAllByTestId("mcp-detail-risk-banner");
    expect(detailRiskBanners).toHaveLength(2);
    expect(detailRiskBanners[0]).toHaveAttribute(
      "data-risk-variant",
      "executable",
    );
    const detailTrustBadges = screen.getAllByTestId("mcp-detail-trust-badge");
    expect(detailTrustBadges).toHaveLength(1);
    expect(detailTrustBadges[0]).toHaveAttribute("data-trust-level", "curated");
  });

  it("renders all plugins in a unified grid with executable risk banners and shows curated badges only for curated items", async () => {
    const scrollRef = createRef<HTMLDivElement>();

    await renderWithI18n(
      <div ref={scrollRef}>
        <PluginStoreCatalog
          availableEntries={[
            CURATED_PLUGIN,
            CODEX_OFFICIAL_PLUGIN,
            COMMUNITY_PLUGIN,
          ]}
          batchMode={false}
          installedEntries={[]}
          marketPreviews={{}}
          onOpenDetail={vi.fn()}
          onToggleSelection={vi.fn()}
          scrollRef={scrollRef}
          selectedEntryIds={new Set()}
        />
        <PluginStoreDetailModal
          entry={COMMUNITY_PLUGIN}
          installed={false}
          installing={false}
          previewing={false}
          onClose={vi.fn()}
          onCopyCodexLink={vi.fn()}
          onInstall={vi.fn()}
        />
      </div>,
      { language: "en" },
    );

    const catalog = screen.getByTestId("plugin-store-catalog-section");
    expect(
      screen.queryByTestId("plugin-store-unreviewed-section"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("plugin-store-risk-banner")).toHaveAttribute(
      "data-risk-variant",
      "executable",
    );

    expect(within(catalog).getByText("Official Kit")).toBeInTheDocument();
    expect(within(catalog).getByText("Linear Codex Plugin")).toBeInTheDocument();
    expect(within(catalog).getByText("Community Kit")).toBeInTheDocument();
    expect(
      within(catalog).getByTestId("plugin-store-card-trust-plugin-official"),
    ).toHaveAttribute("data-trust-level", "curated");
    expect(
      within(catalog).getByTestId("plugin-store-card-trust-plugin-codex-linear"),
    ).toHaveAttribute("data-trust-level", "curated");
    expect(
      within(catalog).queryByTestId("plugin-store-card-trust-plugin-community"),
    ).not.toBeInTheDocument();

    expect(screen.getByTestId("plugin-detail-risk-banner")).toHaveAttribute(
      "data-risk-variant",
      "executable",
    );
  });

  it("keeps promptStore, marketTrust, and nav.promptStore keys aligned across all 7 locales with zero unreviewed-tier copy", () => {
    const enMarketTrust = collectLeafKeys(en.marketTrust, "marketTrust");
    const enPromptStore = collectLeafKeys(en.promptStore, "promptStore");
    const forbiddenUnreviewedPattern =
      /社区未审|社群未審|Community Unreviewed|コミュニティ未審査|Community ungeprüft|Comunidad sin revisar|Communauté non vérifiée/;

    for (const [localeName, bundle] of Object.entries(ALL_LOCALES)) {
      const nav = bundle.nav as Record<string, unknown>;
      expect(typeof nav.promptStore, `${localeName}: nav.promptStore`).toBe("string");
      expect(String(nav.promptStore).trim().length).toBeGreaterThan(0);

      const trustKeys = collectLeafKeys(
        bundle.marketTrust as Record<string, unknown>,
        "marketTrust",
      );
      const storeKeys = collectLeafKeys(
        bundle.promptStore as Record<string, unknown>,
        "promptStore",
      );

      expect(trustKeys, `${localeName}: marketTrust keys`).toEqual(enMarketTrust);
      expect(storeKeys, `${localeName}: promptStore keys`).toEqual(enPromptStore);
      expect(
        JSON.stringify(bundle),
        `${localeName}: must not contain legacy unreviewed-tier wording`,
      ).not.toMatch(forbiddenUnreviewedPattern);
    }
  });
});
