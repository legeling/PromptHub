import type {
  AgentCapabilityKey,
  AgentCapabilityStatus,
  ManagedAgentSummary,
} from "@prompthub/shared/types";
import type { AgentAssetDomain } from "./use-agent-asset-domain";
import {
  AGENT_EXTENSION_PLATFORM_IDS,
  getAgentExtensionCapability,
} from "@prompthub/shared/constants/agent-extension-capabilities";

export type AgentWorkspaceTabKey =
  | "overview"
  | AgentAssetDomain
  | "definitions"
  | "provider"
  | "appearance"
  | "configFiles"
  | "sessions";

export type AgentWorkspaceNavigate = (tab: AgentWorkspaceTabKey) => void;

export interface AgentWorkspaceTab {
  assetDomain?: AgentAssetDomain;
  capability: AgentCapabilityKey;
  fallback: string;
  key: AgentWorkspaceTabKey;
  labelKey: string;
  platformIds?: readonly string[];
}

export interface AgentCapabilityGuidance {
  fallback: string;
  key:
    | "agents.adapterPlannedDescription"
    | "agents.adapterUnsupportedDescription";
}

export const AGENT_ASSET_DOMAINS: AgentAssetDomain[] = [
  "skills",
  "mcp",
  "rules",
  "plugins",
];

export function isAgentAssetDomain(
  tab: AgentWorkspaceTabKey,
): tab is AgentAssetDomain {
  return AGENT_ASSET_DOMAINS.some((domain) => domain === tab);
}

export const AGENT_WORKSPACE_TABS: AgentWorkspaceTab[] = [
  {
    key: "overview",
    capability: "overview",
    labelKey: "agents.overview",
    fallback: "Overview",
  },
  {
    key: "skills",
    assetDomain: "skills",
    capability: "assets",
    labelKey: "agents.skills",
    fallback: "Skills",
  },
  {
    key: "mcp",
    assetDomain: "mcp",
    capability: "assets",
    labelKey: "agents.mcp",
    fallback: "MCP",
  },
  {
    key: "plugins",
    assetDomain: "plugins",
    capability: "assets",
    labelKey: "agents.plugins",
    fallback: "Plugins",
  },
  {
    key: "rules",
    assetDomain: "rules",
    capability: "assets",
    labelKey: "agents.rules",
    fallback: "Rules",
  },
  {
    key: "definitions",
    capability: "assets",
    labelKey: "agents.definitions",
    fallback: "Definitions",
    platformIds: ["qwen", ...AGENT_EXTENSION_PLATFORM_IDS],
  },
  {
    key: "provider",
    capability: "provider",
    labelKey: "agents.providerAndModel",
    fallback: "Provider & Model",
  },
  {
    key: "appearance",
    capability: "appearance",
    labelKey: "agents.appearanceTab",
    fallback: "Appearance",
  },
  {
    key: "configFiles",
    capability: "configFiles",
    labelKey: "agents.configFiles",
    fallback: "Config Files",
  },
  {
    key: "sessions",
    capability: "sessions",
    labelKey: "agents.sessions",
    fallback: "Sessions",
  },
];

export function isPluginHarnessAgent(agent: ManagedAgentSummary): boolean {
  return (
    agent.workspaceKind === "plugin-harness" ||
    agent.id === "deepseek-harness"
  );
}

export function getAgentTabStatus(
  agent: ManagedAgentSummary,
  tab: AgentWorkspaceTab,
): AgentCapabilityStatus {
  if (tab.platformIds && !tab.platformIds.includes(agent.id)) {
    return "unsupported";
  }
  if (
    tab.assetDomain &&
    !(
      tab.assetDomain === "plugins" &&
      isPluginHarnessAgent(agent) &&
      agent.paths.profiles
    ) &&
    !agent.paths[tab.assetDomain] &&
    !(tab.assetDomain === "rules" && agent.paths.projectRules)
  ) {
    return "unsupported";
  }
  return agent.capabilities[tab.capability].status;
}

export function getAgentWorkspaceTabs(
  agent: ManagedAgentSummary,
): AgentWorkspaceTab[] {
  return AGENT_WORKSPACE_TABS.filter(
    (tab) => !tab.platformIds || tab.platformIds.includes(agent.id),
  ).map((tab) =>
    getAgentExtensionCapability(agent.id) && tab.key === "definitions"
      ? {
          ...tab,
          labelKey: "agents.agentExtensions.title",
          fallback: "Extension Settings",
        }
      : tab,
  );
}

/**
 * 判断单个能力状态是否处于真实可用（`supported` 或 `partial`）。
 *
 * @param status - Agent 能力状态枚举
 * @returns 可用时返回 true
 * @throws {never} 本函数不主动抛出异常
 */
function isCapabilityAvailable(status: AgentCapabilityStatus): boolean {
  return status === "supported" || status === "partial";
}

/**
 * 动态判定托管 Agent 当前实际启用的专属集成能力是否仅包含 Skills（即无 Rules、MCP、Plugins、
 * Definitions/Extensions、Provider/Model、Appearance、Sessions 与 Usage）。
 * 全员通用的配置文件浏览（`configFiles`）与概览页（`overview`）不计入专属集成，
 * 且严禁硬编码平台 ID，确保平台扩充新能力后自动退标。
 *
 * @param agent - 托管 Agent 摘要信息
 * @returns 仅启用 Skills 专属能力时返回 true
 * @throws {never} 本函数不主动抛出异常
 */
export function isSkillsOnlyAgent(agent: ManagedAgentSummary): boolean {
  if (isCapabilityAvailable(agent.capabilities.usage.status)) {
    return false;
  }

  let hasEnabledSkills = false;
  const tabs = getAgentWorkspaceTabs(agent);
  for (const tab of tabs) {
    if (tab.key === "overview" || tab.key === "configFiles") {
      continue;
    }

    const enabled = isCapabilityAvailable(getAgentTabStatus(agent, tab));
    if (tab.key === "skills") {
      hasEnabledSkills = enabled;
      continue;
    }

    if (enabled) {
      return false;
    }
  }

  return hasEnabledSkills;
}

export function isAgentTabEnabled(
  agent: ManagedAgentSummary,
  tab: AgentWorkspaceTab,
): boolean {
  if (!agent.isDetected) return tab.key === "overview";
  const status = getAgentTabStatus(agent, tab);
  return status === "supported" || status === "partial";
}

export function getAgentCapabilityGuidance(
  status: AgentCapabilityStatus,
): AgentCapabilityGuidance | null {
  if (status === "planned") {
    return {
      key: "agents.adapterPlannedDescription",
      fallback: "This adapter is planned and is not available yet.",
    };
  }
  if (status === "unsupported") {
    return {
      key: "agents.adapterUnsupportedDescription",
      fallback: "This feature is not currently supported for this Agent.",
    };
  }
  return null;
}
