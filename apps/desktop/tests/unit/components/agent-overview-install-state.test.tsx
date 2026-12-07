import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ManagedAgentSummary } from "@prompthub/shared/types";
import { AgentOverviewPanel } from "../../../src/renderer/components/agent/AgentOverviewPanel";
import { AgentsSidebarPanel } from "../../../src/renderer/components/agent/AgentsSidebarPanel";
import { AgentsWorkspace } from "../../../src/renderer/components/agent/AgentsWorkspace";
import {
  isAgentRootDirMissing,
  resolveAgentInstallDisplayState,
} from "../../../src/renderer/components/agent/agent-install-display";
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

function buildBaseAgent(
  overrides: Partial<ManagedAgentSummary> = {},
): ManagedAgentSummary {
  return {
    id: "qwen",
    name: "Qwen Code",
    icon: "Terminal",
    isCustom: false,
    isConfigured: true,
    isDetected: true,
    isPinned: false,
    status: "installed",
    paths: {
      root: "~/.qwen",
      skills: "~/.qwen/skills",
      configFiles: [],
      configFileRelativePaths: [],
    },
    capabilities: {
      overview: { status: "supported" },
      provider: { status: "planned", reason: "adapter-pending" },
      appearance: {
        status: "unsupported",
        reason: "appearance-adapter-unavailable",
      },
      assets: { status: "partial", reason: "asset-paths-only" },
      configFiles: { status: "unsupported", reason: "no-verified-config-path" },
      sessions: { status: "supported" },
      usage: { status: "planned", reason: "adapter-pending" },
      maintenance: { status: "partial", reason: "refresh-and-settings" },
    },
    ...overrides,
  };
}

const cliOnlyAgent: ManagedAgentSummary = buildBaseAgent({
  installState: "cli-only",
  rootDirExists: false,
});

const legacyInstalledAgent: ManagedAgentSummary = buildBaseAgent({
  id: "claude",
  name: "Claude Code",
  paths: {
    root: "~/.claude",
    skills: "~/.claude/skills",
    mcp: "~/.claude.json",
    plugins: "~/.claude/plugins",
    rules: "~/.claude/CLAUDE.md",
    configFiles: ["~/.claude/settings.json"],
    configFileRelativePaths: ["settings.json"],
  },
});

describe("Agent install state and overview capability governance", () => {
  beforeEach(() => {
    installWindowMocks({
      api: {
        agent: {
          listSessions: vi.fn().mockResolvedValue({
            sessions: [],
            total: 0,
            hasMore: false,
          }),
          getModelConfig: vi.fn().mockResolvedValue({
            agentId: "qwen",
            provider: null,
            model: null,
            endpoint: null,
            credentialStatus: "missing",
            configFiles: [],
            sourcePath: null,
          }),
          listConfigFiles: vi.fn().mockResolvedValue([]),
        },
      },
    });

    useAgentStore.setState({
      agents: [cliOnlyAgent, legacyInstalledAgent],
      selectedAgentId: cliOnlyAgent.id,
      searchQuery: "",
      pinnedAgentIds: [],
      isLoading: false,
      hasLoaded: true,
      error: null,
    });
    useSkillStore.setState({
      skills: [],
      loadSkills: vi.fn().mockResolvedValue(undefined),
      scanAgentPlatformSkills: vi.fn().mockResolvedValue(null),
    });
    useMcpStore.setState({
      loadTargetInventory: vi.fn().mockResolvedValue(undefined),
    });
    useRulesStore.setState({
      files: [],
      hasLoadedFiles: true,
      loadFiles: vi.fn().mockResolvedValue(undefined),
    });
    usePluginStore.setState({
      loadTargetInventory: vi.fn().mockResolvedValue(undefined),
    });
    useSettingsStore.setState({
      builtinAgentOverrides: {},
      customAgents: [],
      disabledPlatformIds: [],
    });
  });

  it("resolves install display state and missing rootDir with legacy fallback", () => {
    expect(resolveAgentInstallDisplayState(cliOnlyAgent)).toBe("cli-only");
    expect(isAgentRootDirMissing(cliOnlyAgent)).toBe(true);

    expect(resolveAgentInstallDisplayState(legacyInstalledAgent)).toBe(
      "installed",
    );
    expect(isAgentRootDirMissing(legacyInstalledAgent)).toBe(false);

    const configuredFallback = buildBaseAgent({
      status: "configured",
      installState: "not-installed",
    });
    expect(resolveAgentInstallDisplayState(configuredFallback)).toBe(
      "configured",
    );
  });

  it("renders amber cli-only badge in header and sidebar instead of green installed", async () => {
    await renderWithI18n(
      <>
        <AgentsSidebarPanel />
        <AgentsWorkspace />
      </>,
      { settleAsyncEffects: true },
    );

    const headerBadge = screen.getByTestId("agent-status-cli-only");
    expect(headerBadge).toHaveTextContent("CLI installed · Not initialized");
    expect(headerBadge.className).toContain("bg-amber-500/12");
    expect(headerBadge.className).not.toContain("emerald");

    const sidebarButton = screen.getByRole("button", { name: /qwen code/i });
    expect(sidebarButton).toHaveTextContent("CLI installed · Not initialized");
    const statusDot = sidebarButton.querySelector("span.rounded-full");
    expect(statusDot?.className).toContain("bg-amber-500");
    expect(statusDot?.className).not.toContain("bg-emerald-500");
  });

  it("shows missing rootDir notice and disables open-folder buttons when rootDirExists is false", async () => {
    const openPath = vi.mocked(window.electron.openPath);

    await renderWithI18n(
      <AgentOverviewPanel agent={cliOnlyAgent} onNavigate={vi.fn()} />,
      { settleAsyncEffects: true },
    );

    const notice = screen.getByTestId("agent-root-dir-missing-notice");
    expect(notice).toBeVisible();
    expect(notice.className).not.toContain("border-l-");
    expect(notice.className).not.toContain("border-dashed");

    const openRootButton = screen.getByRole("button", {
      name: /open root folder/i,
    });
    expect(openRootButton).toBeDisabled();
    fireEvent.click(openRootButton);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("keeps only enabled capabilities in main grid and collapses unavailable ones", async () => {
    await renderWithI18n(
      <AgentOverviewPanel agent={cliOnlyAgent} onNavigate={vi.fn()} />,
      { settleAsyncEffects: true },
    );

    const enabledGrid = screen.getByTestId("agent-overview-enabled-grid");
    expect(within(enabledGrid).getAllByRole("button")).toHaveLength(2);
    expect(
      within(enabledGrid).getByRole("button", { name: /skills/i }),
    ).toBeVisible();
    expect(
      within(enabledGrid).getByRole("button", { name: /sessions/i }),
    ).toBeVisible();
    expect(enabledGrid.querySelectorAll('[aria-disabled="true"]')).toHaveLength(
      0,
    );

    const unavailableSection = screen.getByTestId(
      "agent-overview-unavailable-section",
    );
    const toggle = within(unavailableSection).getByRole("button", {
      name: /unsupported capabilities \(6\)/i,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const unavailableList = screen.getByTestId(
      "agent-overview-unavailable-list",
    );
    expect(unavailableList).not.toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(unavailableList).toBeVisible();
    expect(within(unavailableList).getAllByRole("listitem")).toHaveLength(6);
    expect(unavailableList).toHaveTextContent(/provider & model/i);
    expect(unavailableList).toHaveTextContent(/appearance/i);
  });

  it("preserves installed badge and open-folder actions for normal/legacy agents", async () => {
    useAgentStore.setState({ selectedAgentId: legacyInstalledAgent.id });
    const openPath = vi.mocked(window.electron.openPath);

    await renderWithI18n(<AgentsWorkspace />, { settleAsyncEffects: true });

    await waitFor(() => {
      expect(screen.getByText("Installed")).toBeVisible();
    });
    expect(
      screen.queryByTestId("agent-status-cli-only"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("agent-root-dir-missing-notice"),
    ).not.toBeInTheDocument();

    const openRootButton = screen.getByRole("button", {
      name: /open root folder/i,
    });
    expect(openRootButton).toBeEnabled();
    fireEvent.click(openRootButton);
    expect(openPath).toHaveBeenCalledWith("~/.claude");
  });
});
