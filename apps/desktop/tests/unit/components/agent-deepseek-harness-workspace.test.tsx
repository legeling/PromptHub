import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ManagedAgentSummary } from "@prompthub/shared/types";
import { AgentOverviewPanel } from "../../../src/renderer/components/agent/AgentOverviewPanel";
import { AgentsWorkspace } from "../../../src/renderer/components/agent/AgentsWorkspace";
import { useAgentStore } from "../../../src/renderer/stores/agent.store";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { usePluginStore } from "../../../src/renderer/stores/plugin.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

vi.mock(
  "../../../src/renderer/components/agent/AgentDeepSeekHarnessPanel",
  () => ({
    AgentDeepSeekHarnessPanel: () => (
      <div data-testid="mock-dsh-plugins-panel">DSH Plugins Panel</div>
    ),
  }),
);

vi.mock(
  "../../../src/renderer/components/agent/AgentAssetsWorkspace",
  () => ({
    AgentAssetsWorkspace: ({
      agent,
      domain,
    }: {
      agent: ManagedAgentSummary;
      domain: string;
    }) => <div data-testid={`mock-assets-panel-${domain}`}>{agent.id}:{domain}</div>,
  }),
);

vi.mock(
  "../../../src/renderer/components/agent/AgentConfigFilesPanel",
  () => ({
    AgentConfigFilesPanel: ({ agent }: { agent: ManagedAgentSummary }) => (
      <div data-testid="mock-config-files-panel">{agent.id}:configFiles</div>
    ),
  }),
);

function buildDeepSeekHarnessAgent(
  overrides: Partial<ManagedAgentSummary> = {},
): ManagedAgentSummary {
  return {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    icon: "Plug",
    isCustom: false,
    isConfigured: true,
    isDetected: true,
    isPinned: false,
    workspaceKind: "plugin-harness",
    status: "installed",
    installState: "installed",
    rootDirExists: true,
    paths: {
      root: "~/.dsh",
      skills: "~/.dsh/skills",
      profiles: "~/.dsh/profiles",
      mcp: "~/.dsh/profiles/web/cordis.patch.yml",
      rules: "~/.dsh/AGENTS.md",
      configFiles: ["~/.dsh/profiles/web/cordis.patch.yml", "~/.dsh/config.yaml", "~/.dsh/AGENTS.md"],
      configFileRelativePaths: ["profiles/web/cordis.patch.yml", "config.yaml", "AGENTS.md"],
    },
    capabilities: {
      overview: { status: "supported" },
      provider: { status: "planned", reason: "adapter-evidence-pending" },
      appearance: { status: "unsupported", reason: "appearance-adapter-unavailable" },
      assets: { status: "partial", reason: "asset-paths-only" },
      configFiles: { status: "partial", reason: "direct-file-editing" },
      sessions: { status: "planned", reason: "adapter-evidence-pending" },
      usage: { status: "planned", reason: "adapter-evidence-pending" },
      maintenance: { status: "partial", reason: "refresh-and-settings" },
    },
    ...overrides,
  };
}

describe("DeepSeek Harness plugin-harness workspace union", () => {
  beforeEach(() => {
    const installedDsh = buildDeepSeekHarnessAgent();
    installWindowMocks({
      api: {
        agent: {
          listConfigFiles: vi.fn().mockResolvedValue([
            {
              path: "~/.dsh/profiles/web/cordis.patch.yml",
              relativePath: "profiles/web/cordis.patch.yml",
              isDirectory: false,
            },
            {
              path: "~/.dsh/AGENTS.md",
              relativePath: "AGENTS.md",
              isDirectory: false,
            },
          ]),
        },
      },
    });
    useAgentStore.setState({
      agents: [installedDsh],
      selectedAgentId: installedDsh.id,
      searchQuery: "",
      pinnedAgentIds: [],
      isLoading: false,
      hasLoaded: true,
      error: null,
    });
    useSkillStore.setState({
      skills: [],
      agentScanState: {},
      loadSkills: vi.fn().mockResolvedValue(undefined),
      scanAgentPlatformSkills: vi.fn().mockResolvedValue(null),
    });
    useMcpStore.setState({
      hasLoadedTargetInventory: true,
      isLoadingTargetInventory: false,
      targetInventoryError: null,
      targetPresets: [],
      targetStatus: [],
      loadTargetInventory: vi.fn().mockResolvedValue(undefined),
    });
    useRulesStore.setState({
      files: [],
      availableFiles: [],
      hasLoadedFiles: true,
      isLoading: false,
      error: null,
      loadFiles: vi.fn().mockResolvedValue(undefined),
    });
    usePluginStore.setState({
      hasLoadedTargetInventory: true,
      isLoadingTargetInventory: false,
      targetInventoryError: null,
      targetMatrix: [],
      loadTargetInventory: vi.fn().mockResolvedValue(undefined),
    });
    useSettingsStore.setState({
      builtinAgentOverrides: {},
      customAgents: [],
      disabledPlatformIds: [],
    });
  });

  it("renders all supported overview cards, paths, and collapsed unavailable capabilities", async () => {
    const onNavigate = vi.fn();
    const dsh = buildDeepSeekHarnessAgent();

    await renderWithI18n(
      <AgentOverviewPanel agent={dsh} onNavigate={onNavigate} />,
      { settleAsyncEffects: true },
    );

    const enabledGrid = screen.getByTestId("agent-overview-enabled-grid");
    expect(within(enabledGrid).getAllByRole("button")).toHaveLength(5);

    const skillsCard = within(enabledGrid).getByRole("button", { name: /skills/i });
    const mcpCard = within(enabledGrid).getByRole("button", { name: /mcp/i });
    const rulesCard = within(enabledGrid).getByRole("button", { name: /rules/i });
    const pluginsCard = within(enabledGrid).getByRole("button", { name: /plugins/i });
    const configFilesCard = within(enabledGrid).getByRole("button", { name: /config files/i });

    await waitFor(() => {
      expect(configFilesCard).toHaveTextContent("2");
    });

    fireEvent.click(skillsCard);
    fireEvent.click(mcpCard);
    fireEvent.click(rulesCard);
    fireEvent.click(pluginsCard);
    fireEvent.click(configFilesCard);
    expect(onNavigate.mock.calls.map((call) => call[0])).toEqual([
      "skills",
      "mcp",
      "rules",
      "plugins",
      "configFiles",
    ]);

    const unavailableSection = screen.getByTestId(
      "agent-overview-unavailable-section",
    );
    const toggle = within(unavailableSection).getByRole("button", {
      name: /unsupported capabilities \(3\)/i,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const unavailableList = screen.getByTestId(
      "agent-overview-unavailable-list",
    );
    expect(unavailableList).not.toBeVisible();

    fireEvent.click(toggle);
    expect(unavailableList).toBeVisible();
    expect(within(unavailableList).getAllByRole("listitem")).toHaveLength(3);
    expect(unavailableList).toHaveTextContent(/sessions/i);
    expect(unavailableList).toHaveTextContent(/provider & model/i);
    expect(unavailableList).toHaveTextContent(/appearance/i);

    expect(screen.getByText("~/.dsh/skills")).toBeVisible();
    expect(screen.getByText("~/.dsh/profiles/web/cordis.patch.yml")).toBeVisible();
    expect(screen.getByText("~/.dsh/AGENTS.md")).toBeVisible();
    expect(screen.getByText("~/.dsh/profiles")).toBeVisible();
  });

  it("enables Skills, MCP, Rules, Plugins, and Config Files tabs and mounts their panels", async () => {
    await renderWithI18n(<AgentsWorkspace />, { settleAsyncEffects: true });

    const tablist = screen.getByRole("tablist");
    for (const label of [
      /^overview$/i,
      /^skills$/i,
      /^mcp$/i,
      /^plugins$/i,
      /^rules$/i,
      /^config files$/i,
    ]) {
      expect(within(tablist).getByRole("tab", { name: label })).toBeEnabled();
    }
    for (const label of [/^provider & model$/i, /^appearance$/i, /^sessions$/i]) {
      expect(within(tablist).getByRole("tab", { name: label })).toBeDisabled();
    }

    fireEvent.click(within(tablist).getByRole("tab", { name: /^skills$/i }));
    expect(await screen.findByTestId("mock-assets-panel-skills")).toBeVisible();

    fireEvent.click(within(tablist).getByRole("tab", { name: /^mcp$/i }));
    expect(await screen.findByTestId("mock-assets-panel-mcp")).toBeVisible();

    fireEvent.click(within(tablist).getByRole("tab", { name: /^rules$/i }));
    expect(await screen.findByTestId("mock-assets-panel-rules")).toBeVisible();

    fireEvent.click(within(tablist).getByRole("tab", { name: /^plugins$/i }));
    expect(await screen.findByTestId("mock-dsh-plugins-panel")).toBeVisible();

    fireEvent.click(
      within(tablist).getByRole("tab", { name: /^config files$/i }),
    );
    expect(await screen.findByTestId("mock-config-files-panel")).toBeVisible();
  });

  it("keeps cli-only status, missing-dir notice, enabled cards, and collapsed unavailable list aligned", async () => {
    const cliOnlyDsh = buildDeepSeekHarnessAgent({
      installState: "cli-only",
      rootDirExists: false,
    });
    useAgentStore.setState({
      agents: [cliOnlyDsh],
      selectedAgentId: cliOnlyDsh.id,
    });

    await renderWithI18n(<AgentsWorkspace />, { settleAsyncEffects: true });

    expect(screen.getByTestId("agent-status-cli-only")).toBeVisible();
    expect(screen.getByTestId("agent-root-dir-missing-notice")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /open root folder/i }),
    ).toBeDisabled();
    expect(
      within(screen.getByTestId("agent-overview-enabled-grid")).getAllByRole(
        "button",
      ),
    ).toHaveLength(5);
    expect(
      screen.getByTestId("agent-overview-unavailable-section"),
    ).toBeVisible();
  });
});
