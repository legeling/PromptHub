import os from "os";
import {
  SHARED_MCP_PRESET_ID,
  SHARED_MCP_RELATIVE_PATH,
} from "@prompthub/shared/utils/mcp-shared-targets";
import path from "path";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
} from "@prompthub/shared/constants/platforms";
import type { BuiltinAgentOverrideConfig } from "@prompthub/shared/types";
import {
  getDefaultPlatformRootDir,
  isPlatformRootConfigured,
} from "./platform-paths";
import { discoverDshMcpConfigPath } from "./mcp-dsh-yaml-render";
import type { McpTargetPreset } from "@prompthub/shared/types/mcp";

export type { McpTargetPreset } from "@prompthub/shared/types/mcp";

// Only verified writable targets belong here. Discovery-only paths in the
// registry do not implicitly become writable MCP targets.
const PRIMARY_TARGET_IDS = [
  "claude",
  "codex",
  "deepseek-harness",
  "hermes",
  "copilot",
  "grok",
  "openclaw",
  "qoder",
  "antigravity",
  "antigravity-cli",
  "kimi",
  "augment",
  "amp",
  "qwen",
  "qwen-work",
  "pi",
  "oh-my-pi",
  "gemini",
  "opencode",
  "zcode",
  "kilo",
  "cursor",
  "windsurf",
  "kiro",
  "cline",
  "workbuddy",
  "workbuddy-ai",
  "codebuddy",
] as const;

export function getMcpTargetPresets(
  homeDir = os.homedir(),
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  builtinOverrides: Record<string, BuiltinAgentOverrideConfig> = {},
): McpTargetPreset[] {
  const primary = PRIMARY_TARGET_IDS.map((id): McpTargetPreset => {
    const platform = getPlatformById(id);
    if (!platform) throw new Error(`Missing built-in MCP platform: ${id}`);
    const override = builtinOverrides[id];
    const root = getDefaultPlatformRootDir(
      platform,
      targetPlatform,
      environment,
      homeDir,
      override?.rootPath,
    );
    let targetPath: string;
    if (override?.mcpRelativePath) {
      targetPath = path.join(root, override.mcpRelativePath);
    } else if (id === "deepseek-harness") {
      targetPath = discoverDshMcpConfigPath(root);
    } else {
      const relativePath = getPlatformMcpRelativePath(
        platform,
        isPlatformRootConfigured(platform, root, {
          rootOverride: override?.rootPath,
          environment,
          homeDir,
          targetPlatform,
        }),
      );
      if (!relativePath) {
        throw new Error(`Missing MCP configuration path: ${id}`);
      }
      targetPath = path.join(root, relativePath);
    }
    return {
      id,
      target: id,
      scope: "global",
      label: platform.name,
      path: targetPath,
      platformId: id,
    };
  });
  const applications = applicationTargets(homeDir, targetPlatform);
  return primary.flatMap((preset) => {
    if (preset.id === "pi") return [sharedCompatibilityTarget(homeDir), preset];
    if (preset.id === "cursor") return [preset, ...applications];
    return [preset];
  });
}

function sharedCompatibilityTarget(homeDir: string): McpTargetPreset {
  return {
    id: SHARED_MCP_PRESET_ID,
    target: "pi",
    scope: "global",
    label: "Shared MCP (~/.agents/mcp/mcp.json)",
    path: path.join(homeDir, SHARED_MCP_RELATIVE_PATH),
    platformId: "pi",
  };
}

function applicationTargets(
  homeDir: string,
  targetPlatform: NodeJS.Platform,
): McpTargetPreset[] {
  const applicationRoot =
    targetPlatform === "darwin"
      ? path.join(homeDir, "Library", "Application Support")
      : targetPlatform === "win32"
        ? path.join(homeDir, "AppData", "Roaming")
        : path.join(homeDir, ".config");
  return [
    {
      id: "claude-desktop",
      target: "claude-desktop",
      scope: "global",
      label: "Claude Desktop",
      path: path.join(applicationRoot, "Claude", "claude_desktop_config.json"),
      platformId: "claude",
    },
    {
      id: "vscode",
      target: "vscode",
      scope: "global",
      label: "VS Code",
      path: path.join(applicationRoot, "Code", "User", "mcp.json"),
    },
  ];
}
