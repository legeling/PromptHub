import { describe, expect, it } from "vitest";

import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { buildManagedAgents } from "@prompthub/core/agent-management";

describe("project Rules and expanded MCP assets", () => {
  it("models Cursor's verified global and project .mdc rules together", () => {
    const cursor = getPlatformById("cursor")!;

    expect(cursor.globalRuleFile).toBe("rules/prompthub.mdc");
    expect(cursor.projectRuleFile).toBe(".cursor/rules/prompthub.mdc");
    expect(getAgentPlatformCapabilityInventory(cursor).rules).toEqual({
      status: "partial",
      evidence: "global-rule-path",
    });

    const [agent] = buildManagedAgents({
      platforms: [cursor],
      detectedPlatformIds: ["cursor"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "darwin",
    });
    expect(agent.paths.rules).toBe("~/.cursor/rules/prompthub.mdc");
    expect(agent.paths.projectRules).toBe(".cursor/rules/prompthub.mdc");
  });

  it("models Qoder and Qoder CN with global AGENTS.md, project rules, distinct env vars, and CLIs", () => {
    const qoder = getPlatformById("qoder")!;
    const qoderCn = getPlatformById("qoder-cn")!;

    expect(qoder.globalRuleFile).toBe("AGENTS.md");
    expect(qoder.globalRuleSettingsContextFile).toBe("settings.json");
    expect(qoder.rootEnvironmentVariable).toBe("QODER_CONFIG_DIR");
    expect(qoder.cli?.executableCandidates).toEqual(["qodercli"]);
    expect(qoder.projectRuleFile).toBe("AGENTS.md");
    expect(qoder.projectRuleKind).toBe("workspace");
    expect(getAgentPlatformCapabilityInventory(qoder).rules).toEqual({
      status: "partial",
      evidence: "global-rule-path",
    });

    expect(qoderCn.globalRuleFile).toBe("AGENTS.md");
    expect(qoderCn.globalRuleSettingsContextFile).toBe("settings.json");
    expect(qoderCn.rootEnvironmentVariable).toBe("QODERCN_CONFIG_DIR");
    expect(qoderCn.cli?.executableCandidates).toEqual(["qoderclicn"]);
    expect(qoderCn.projectRuleFile).toBe("AGENTS.md");
    expect(qoderCn.projectRuleKind).toBe("workspace");
    expect(getAgentPlatformCapabilityInventory(qoderCn).rules).toEqual({
      status: "partial",
      evidence: "global-rule-path",
    });
  });

  it.each([
    ["openclaw", "openclaw.json"],
    ["qoder", "settings.json"],
    ["qoder-cn", "settings.json"],
    ["antigravity", "mcp_config.json"],
  ])(
    "registers the verified %s MCP config path",
    (platformId, relativePath) => {
      const platform = getPlatformById(platformId)!;

      expect(platform.mcpRelativePath).toBe(relativePath);
      expect(getAgentPlatformCapabilityInventory(platform).mcp).toEqual({
        status: "partial",
        evidence: "mcp-relative-path",
      });
    },
  );
});
