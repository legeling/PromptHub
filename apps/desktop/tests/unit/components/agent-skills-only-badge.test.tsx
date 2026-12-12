import fs from "node:fs";
import path from "node:path";

import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_DEFINITIONS } from "@prompthub/shared/constants/agent-definitions";
import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import type {
  AgentCapabilityKey,
  AgentCapabilityStatus,
  ManagedAgentSummary,
} from "@prompthub/shared/types";
import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";
import { AgentOverviewPanel } from "../../../src/renderer/components/agent/AgentOverviewPanel";
import { AgentsSidebarPanel } from "../../../src/renderer/components/agent/AgentsSidebarPanel";
import { isSkillsOnlyAgent } from "../../../src/renderer/components/agent/agent-workspace-tabs";
import { useAgentStore } from "../../../src/renderer/stores/agent.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const EXPECTED_BUILTIN_AGENT_COUNT = 54;
const EXPECTED_REAL_SKILLS_ONLY_IDS = [
  "autoclaw",
  "doubao",
  "qoderwork",
  "trae-work",
  "trae-work-cn",
];
const REAL_SKILLS_PLUS_SESSIONS_IDS = ["cherry-studio", "copaw", "nanoclaw"];
const REAL_FLAGSHIP_NON_SKILLS_ONLY_IDS = [
  "qclaw",
  "claude",
  "claude-desktop",
  "codex",
  "cursor",
  "zed",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "minimax-code",
  "vibe",
  "deveco",
  "stepcode",
  "pi-desktop",
  "gemini",
  "qwen",
  "kimi",
  "grok",
  "grok-app",
  "copilot",
  "qoder",
  "qoder-cn",
  "hermes",
  "cline",
  "pi",
  "deepseek-harness",
];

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
    configFiles: "partial",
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

function joinMockPath(root: string, relativePath?: string): string | undefined {
  if (!relativePath || !relativePath.trim()) {
    return undefined;
  }
  return `${root}/${relativePath.trim()}`;
}

/**
 * 使用真实内建平台定义与 `getAgentPlatformCapabilityInventory` 构建与主进程查询一致的 `ManagedAgentSummary`。
 *
 * @param definition - 真实内建 Agent 平台定义
 * @returns 与主进程能力矩阵对齐的托管 Agent 摘要
 * @throws {never} 本函数不主动抛出异常
 */
function buildRealBuiltinSummary(
  definition: AgentPlatformDefinition,
): ManagedAgentSummary {
  const platform = definition.platform;
  const inventory = getAgentPlatformCapabilityInventory(platform);
  const root = platform.rootDir.darwin;
  let workspaceKind: ManagedAgentSummary["workspaceKind"] = "standard";
  if (platform.assetModel === "plugin-harness") {
    workspaceKind = "plugin-harness";
  }

  let skillsPath = root;
  if (platform.skillsRelativePath.trim().length > 0) {
    skillsPath = `${root}/${platform.skillsRelativePath.trim()}`;
  } else if (platform.assetModel === "plugin-harness") {
    skillsPath = "";
  }

  let configFilesStatus: AgentCapabilityStatus = "unsupported";
  if (inventory.configFiles.status === "partial") {
    configFilesStatus = "partial";
  }

  let profilesPath: string | undefined;
  if (platform.assetModel === "plugin-harness") {
    profilesPath = joinMockPath(root, "profiles");
  }

  return {
    id: platform.id,
    name: platform.name,
    icon: platform.icon,
    isCustom: false,
    isConfigured: true,
    isDetected: true,
    isPinned: false,
    status: "installed",
    installState: "installed",
    rootDirExists: true,
    workspaceKind,
    paths: {
      root,
      skills: skillsPath,
      profiles: profilesPath,
      mcp: joinMockPath(root, platform.mcpRelativePath),
      plugins: joinMockPath(root, platform.pluginsRelativePath),
      rules: joinMockPath(root, platform.globalRuleFile),
      projectRules: platform.projectRuleFile,
      projectRuleKind: platform.projectRuleKind,
      configFiles: [],
      configFileRelativePaths: platform.configFiles ?? [],
    },
    capabilities: {
      overview: { status: "supported" },
      provider: { status: inventory.providerModel.status },
      appearance: { status: inventory.appearance.status },
      assets: { status: "partial" },
      configFiles: { status: configFilesStatus },
      sessions: { status: inventory.sessions.status },
      usage: { status: inventory.usage.status },
      maintenance: { status: inventory.maintenanceCli.status },
    },
  };
}

describe("skills-only lightweight agent detection and badges", () => {
  beforeEach(() => {
    installWindowMocks({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("matches exact skills-only built-in agents across all 41 real platform definitions", () => {
    expect(AGENT_DEFINITIONS).toHaveLength(EXPECTED_BUILTIN_AGENT_COUNT);

    const summariesById = new Map<string, ManagedAgentSummary>();
    const matchedIds: string[] = [];

    for (const definition of AGENT_DEFINITIONS) {
      const summary = buildRealBuiltinSummary(definition);
      summariesById.set(summary.id, summary);
      if (isSkillsOnlyAgent(summary)) {
        matchedIds.push(summary.id);
      }
    }

    matchedIds.sort();
    expect(matchedIds).toEqual(EXPECTED_REAL_SKILLS_ONLY_IDS);

    for (const sessionsAgentId of REAL_SKILLS_PLUS_SESSIONS_IDS) {
      const summary = summariesById.get(sessionsAgentId);
      expect(summary).toBeDefined();
      expect(summary?.capabilities.sessions.status).toMatch(
        /^(supported|partial)$/,
      );
      expect(isSkillsOnlyAgent(summary!)).toBe(false);
    }

    for (const flagshipId of REAL_FLAGSHIP_NON_SKILLS_ONLY_IDS) {
      const summary = summariesById.get(flagshipId);
      expect(summary).toBeDefined();
      expect(isSkillsOnlyAgent(summary!)).toBe(false);
    }
  });

  it("ignores universal configFiles:partial while excluding every dedicated non-Skills integration", () => {
    const customSkillsOnlyWithConfigFiles = buildAgent({
      id: "custom-lightweight-agent",
      name: "Custom Lightweight",
      isCustom: true,
      capabilities: buildCapabilities({ configFiles: "partial" }),
    });
    expect(isSkillsOnlyAgent(customSkillsOnlyWithConfigFiles)).toBe(true);

    const withRules = buildAgent({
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
    const withAppearance = buildAgent({
      capabilities: buildCapabilities({ appearance: "supported" }),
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
    expect(isSkillsOnlyAgent(withAppearance)).toBe(false);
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

    const badge = screen.getByTestId("agent-sidebar-skills-only-doubao");
    const nameRow = screen.getByTestId("agent-sidebar-name-doubao");
    const metaRow = screen.getByTestId("agent-sidebar-meta-doubao");
    const statusRow = screen.getByTestId("agent-sidebar-status-doubao");

    expect(badge).toHaveTextContent("仅支持 Skills");
    expect(badge).toHaveAttribute("title", "仅支持 Skills");
    expect(badge).toHaveClass("min-w-0", "truncate");
    expect(badge).not.toHaveClass("shrink-0");
    expect(statusRow).toHaveTextContent("已安装");
    expect(statusRow).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(nameRow).toHaveTextContent("Doubao Work");
    expect(nameRow).toHaveAttribute("title", "Doubao Work");
    expect(nameRow).not.toContainElement(badge);
    expect(metaRow).toContainElement(statusRow);
    expect(metaRow).toContainElement(badge);
    expect(
      screen.queryByTestId("agent-sidebar-skills-only-qclaw"),
    ).not.toBeInTheDocument();
  });

  it("keeps AutoClaw installed status non-shrinking while allowing the Skills-only pill to truncate in narrow sidebars", async () => {
    const autoClawAgent = buildAgent({
      id: "autoclaw",
      name: "AutoClaw",
      paths: {
        root: "~/.autoclaw",
        skills: "~/.autoclaw/skills",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    useAgentStore.setState({
      agents: [autoClawAgent],
      selectedAgentId: autoClawAgent.id,
      searchQuery: "",
      isLoading: false,
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    const zhRender = await renderWithI18n(<AgentsSidebarPanel />, {
      language: "zh",
    });

    const zhContainer = screen.getByTestId("agents-sidebar-container");
    const zhButton = screen.getByRole("button", { name: "AutoClaw" });
    const zhMeta = screen.getByTestId("agent-sidebar-meta-autoclaw");
    const zhStatus = screen.getByTestId("agent-sidebar-status-autoclaw");
    const zhBadge = screen.getByTestId("agent-sidebar-skills-only-autoclaw");
    expect(zhContainer.className).toMatch(/sidebarContainer/);
    expect(zhButton).toHaveClass(
      "gap-2",
      "pl-2",
      "pr-6",
      "group-hover:pr-10",
      "group-focus-within:pr-10",
    );
    expect(screen.getByTestId("agent-sidebar-name-autoclaw")).toHaveTextContent(
      "AutoClaw",
    );
    expect(zhMeta).toHaveClass("gap-1");
    expect(zhMeta).toHaveAttribute("title", "已安装 · 仅支持 Skills");
    expect(zhStatus).toHaveTextContent("已安装");
    expect(zhStatus).toHaveAttribute("title", "已安装 · 仅支持 Skills");
    expect(zhStatus).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(zhBadge).toHaveTextContent("仅支持 Skills");
    expect(zhBadge.className).toMatch(/skillsOnlyBadge/);
    expect(zhBadge).toHaveClass("min-w-0", "truncate");
    expect(zhBadge).not.toHaveClass("shrink-0");

    zhRender.unmount();

    await renderWithI18n(<AgentsSidebarPanel />, { language: "en" });

    const enMeta = screen.getByTestId("agent-sidebar-meta-autoclaw");
    const enStatus = screen.getByTestId("agent-sidebar-status-autoclaw");
    const enBadge = screen.getByTestId("agent-sidebar-skills-only-autoclaw");
    expect(enMeta).toHaveAttribute("title", "Installed · Skills only");
    expect(enStatus).toHaveTextContent("Installed");
    expect(enStatus).toHaveClass("shrink-0", "whitespace-nowrap");
    expect(enBadge).toHaveTextContent("Skills only");
    expect(enBadge.className).toMatch(/skillsOnlyBadge/);
    expect(enBadge).toHaveClass("min-w-0", "truncate");
    expect(enBadge).not.toHaveClass("shrink-0");

    const cssPath = path.resolve(
      process.cwd(),
      "src/renderer/components/agent/AgentsSidebarPanel.module.css",
    );
    const cssSource = fs.readFileSync(cssPath, "utf8");
    expect(cssSource).toContain("container-type: inline-size");
    expect(cssSource).toContain("container-name: agent-sidebar");
    const thresholdMatch = cssSource.match(
      /@container\s+agent-sidebar\s*\(\s*max-width:\s*(\d+)px\s*\)/,
    );
    expect(thresholdMatch).not.toBeNull();
    const hideThresholdPx = Number(thresholdMatch?.[1] ?? 0);
    // 必须覆盖 220px 最小栏宽（隐藏防空框），同时在 288px 默认栏宽下保持可见。
    expect(hideThresholdPx).toBeGreaterThanOrEqual(220);
    expect(hideThresholdPx).toBeLessThan(288);
    expect(cssSource).toMatch(
      /@container\s+agent-sidebar[\s\S]*?\.skillsOnlyBadge[\s\S]*?display:\s*none/,
    );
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

  it("exposes full agent names via title tooltip on truncated sidebar name spans", async () => {
    const cursorAgent = buildAgent({
      id: "cursor",
      name: "Grok Build (Cursor)",
      paths: {
        root: "~/.cursor",
        skills: "~/.cursor/skills",
        rules: "~/.cursor/rules/prompthub.mdc",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const grokAgent = buildAgent({
      id: "grok",
      name: "Grok Build CLI",
      paths: {
        root: "~/.grok",
        skills: "~/.grok/skills",
        rules: "~/.grok/AGENTS.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });
    const windsurfAgent = buildAgent({
      id: "windsurf",
      name: "Devin Desktop (Windsurf)",
      paths: {
        root: "~/.codeium/windsurf",
        skills: "~/.codeium/windsurf/skills",
        rules: "~/.codeium/windsurf/memories/global_rules.md",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    useAgentStore.setState({
      agents: [cursorAgent, grokAgent, windsurfAgent],
      selectedAgentId: cursorAgent.id,
      searchQuery: "",
      isLoading: false,
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    await renderWithI18n(<AgentsSidebarPanel />, { language: "zh" });

    expect(screen.getByTestId("agent-sidebar-name-cursor")).toHaveAttribute(
      "title",
      "Grok Build (Cursor)",
    );
    expect(screen.getByTestId("agent-sidebar-name-grok")).toHaveAttribute(
      "title",
      "Grok Build CLI",
    );
    const windsurfName = screen.getByTestId("agent-sidebar-name-windsurf");
    expect(windsurfName).toHaveAttribute("title", "Devin Desktop (Windsurf)");
    expect(windsurfName).toHaveClass("min-w-0", "truncate");
    const windsurfButton = screen.getByRole("button", {
      name: "Devin Desktop (Windsurf)",
    });
    expect(windsurfButton).toHaveClass(
      "gap-2",
      "pl-2",
      "pr-6",
      "group-hover:pr-10",
      "group-focus-within:pr-10",
    );
  });

  it("reserves right padding for pinned agents so the visible pin button never overlaps long names", async () => {
    const pinnedWindsurf = buildAgent({
      id: "windsurf",
      name: "Devin Desktop (Windsurf)",
      isPinned: true,
      paths: {
        root: "~/.codeium/windsurf",
        skills: "~/.codeium/windsurf/skills",
        rules: "~/.devin/rules",
        configFiles: [],
        configFileRelativePaths: [],
      },
    });

    useAgentStore.setState({
      agents: [pinnedWindsurf],
      selectedAgentId: pinnedWindsurf.id,
      searchQuery: "",
      isLoading: false,
      ensureLoaded: vi.fn().mockResolvedValue(undefined),
      refresh: vi.fn().mockResolvedValue(undefined),
    });

    await renderWithI18n(<AgentsSidebarPanel />, { language: "zh" });

    const pinnedButton = screen.getByRole("button", {
      name: "Devin Desktop (Windsurf)",
    });
    expect(pinnedButton).toHaveClass("gap-2", "pl-2", "pr-10");
    expect(pinnedButton).not.toHaveClass("pr-6");
    expect(
      screen.getByTestId("agent-sidebar-name-windsurf"),
    ).toHaveAttribute("title", "Devin Desktop (Windsurf)");
  });
});
