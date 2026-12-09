import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilityKey,
  AgentCapabilityStatus,
  ManagedAgentSummary,
} from "@prompthub/shared/types";
import { AgentOverviewPanel } from "../../../src/renderer/components/agent/AgentOverviewPanel";
import { AgentsSidebarPanel } from "../../../src/renderer/components/agent/AgentsSidebarPanel";
import { isSkillsOnlyAgent } from "../../../src/renderer/components/agent/agent-workspace-tabs";
import { useAgentStore } from "../../../src/renderer/stores/agent.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 80,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        size: 80,
        start: index * 80,
        key: index,
      })),
  }),
}));

vi.mock("../../../src/renderer/components/agent/AgentUsageBanner", () => ({
  AgentUsageBanner: () => null,
}));

vi.mock("../../../src/renderer/components/agent/use-agent-asset-domain", () => ({
  useAgentAssetInventoryMap: () => ({
    skills: { items: [], loadState: "ready", status: "ok" },
    mcp: { items: [], loadState: "ready", status: "ok" },
    rules: { items: [], loadState: "ready", status: "ok" },
    plugins: { items: [], loadState: "ready", status: "ok" },
  }),
}));

function buildCapabilities(
  overrides: Partial<Record<AgentCapabilityKey, AgentCapabilityStatus>> = {},
): ManagedAgentSummary["capabilities"] {
  const defaults: Record<AgentCapabilityKey, AgentCapabilityStatus> = {
    overview: "supported",
    provider: "planned",
    appearance: "unsupported",
    assets: "partial",
    configFiles: "unsupported",
    sessions: "planned",
    usage: "planned",
    maintenance: "planned",
  };
  const merged = {
    ...defaults,
    ...overrides,
  };
  return {
    overview: { status: merged.overview },
    provider: { status: merged.provider },
    appearance: { status: merged.appearance },
    assets: { status: merged.assets },
    configFiles: { status: merged.configFiles },
    sessions: { status: merged.sessions },
    usage: { status: merged.usage },
    maintenance: { status: merged.maintenance },
  };
}

function buildAgent(
  overrides: Partial<ManagedAgentSummary> = {},
): ManagedAgentSummary {
  return {
    id: "doubao",
    name: "Doubao Work",
    icon: "Bot",
    isCustom: false,
    isConfigured: true,
    isDetected: true,
    isPinned: false,
    status: "installed",
    installState: "installed",
    rootDirExists: true,
    paths: {
      root: "~/.doubao",
      skills: "~/.doubao/.user_skills",
      configFiles: [],
      configFileRelativePaths: [],
    },
    capabilities: buildCapabilities(),
    ...overrides,
  };
}

describe("skills-only lightweight agent detection and badges", () => {
  beforeEach(() => {
    installWindowMocks({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dynamically identifies skills-only agents without hardcoding platform IDs", () => {
    const doubao = buildAgent({ id: "doubao", name: "Doubao Work" });
    const qoderwork = buildAgent({ id: "qoderwork", name: "QoderWork" });
    const customSkillsOnly = buildAgent({
      id: "custom-lightweight-agent",
      name: "Custom Lightweight",
      isCustom: true,
    });

    expect(isSkillsOnlyAgent(doubao)).toBe(true);
    expect(isSkillsOnlyAgent(qoderwork)).toBe(true);
    expect(isSkillsOnlyAgent(customSkillsOnly)).toBe(true);

    const withRules = buildAgent({
      id: "qclaw",
      name: "QClaw",
      paths: {
        root: "~/.qclaw",
        skills: "~/.qclaw/skills",
        rules: "~/.qclaw/workspace/SOUL.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const withProjectRules = buildAgent({
      paths: {
        root: "~/.agent",
        skills: "~/.agent/skills",
        projectRules: "AGENTS.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const withMcp = buildAgent({
      paths: {
        root: "~/.agent",
        skills: "~/.agent/skills",
        mcp: "~/.agent/mcp.json",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const withPlugins = buildAgent({
      paths: {
        root: "~/.agent",
        skills: "~/.agent/skills",
        plugins: "~/.agent/plugins",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const withProvider = buildAgent({
      capabilities: buildCapabilities({ provider: "partial" }),
    });
    const withSessions = buildAgent({
      capabilities: buildCapabilities({ sessions: "supported" }),
    });
    const withUsage = buildAgent({
      capabilities: buildCapabilities({ usage: "supported" }),
    });
    const withConfigFiles = buildAgent({
      capabilities: buildCapabilities({ configFiles: "partial" }),
    });
    const withDefinitions = buildAgent({
      id: "qwen",
      name: "Qwen Code",
    });
    const withoutSkills = buildAgent({
      paths: {
        root: "~/.empty",
        skills: "",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    expect(isSkillsOnlyAgent(withRules)).toBe(false);
    expect(isSkillsOnlyAgent(withProjectRules)).toBe(false);
    expect(isSkillsOnlyAgent(withMcp)).toBe(false);
    expect(isSkillsOnlyAgent(withPlugins)).toBe(false);
    expect(isSkillsOnlyAgent(withProvider)).toBe(false);
    expect(isSkillsOnlyAgent(withSessions)).toBe(false);
    expect(isSkillsOnlyAgent(withUsage)).toBe(false);
    expect(isSkillsOnlyAgent(withConfigFiles)).toBe(false);
    expect(isSkillsOnlyAgent(withDefinitions)).toBe(false);
    expect(isSkillsOnlyAgent(withoutSkills)).toBe(false);
  });

  it("shows the Skills-only pill in AgentsSidebarPanel only for skills-only agents", async () => {
    const skillsOnlyAgent = buildAgent({
      id: "doubao",
      name: "Doubao Work",
    });
    const multiCapAgent = buildAgent({
      id: "qclaw",
      name: "QClaw",
      paths: {
        root: "~/.qclaw",
        skills: "~/.qclaw/skills",
        rules: "~/.qclaw/workspace/SOUL.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    useAgentStore.setState({
      agents: [skillsOnlyAgent, multiCapAgent],
      selectedAgentId: skillsOnlyAgent.id,
      searchQuery: "",
      isLoading: false,
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    await renderWithI18n(<AgentsSidebarPanel />, { language: "zh" });

    expect(
      screen.getByTestId("agent-sidebar-skills-only-doubao"),
    ).toHaveTextContent("仅支持 Skills");
    expect(
      screen.queryByTestId("agent-sidebar-skills-only-qclaw"),
    ).not.toBeInTheDocument();
  });

  it("renders the Skills-only expectation banner in AgentOverviewPanel and hides it when other capabilities exist", async () => {
    const skillsOnlyAgent = buildAgent({
      id: "trae-work",
      name: "Trae Work",
    });

    const rendered = await renderWithI18n(
      <AgentOverviewPanel agent={skillsOnlyAgent} onNavigate={vi.fn()} />,
      { language: "zh" },
    );

    const banner = screen.getByTestId("agent-overview-skills-only-banner");
    expect(banner).toHaveTextContent("仅支持 Skills");
    expect(banner).toHaveTextContent("暂未提供更多本地配置接口");

    rendered.unmount();

    const fullAgent = buildAgent({
      id: "qclaw",
      name: "QClaw",
      paths: {
        root: "~/.qclaw",
        skills: "~/.qclaw/skills",
        rules: "~/.qclaw/workspace/SOUL.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    await renderWithI18n(
      <AgentOverviewPanel agent={fullAgent} onNavigate={vi.fn()} />,
      { language: "zh" },
    );

    expect(
      screen.queryByTestId("agent-overview-skills-only-banner"),
    ).not.toBeInTheDocument();
  });
});
