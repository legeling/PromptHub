import os from "os";
import {
  SHARED_MCP_PRESET_ID,
  SHARED_MCP_RELATIVE_PATH,
} from "@prompthub/shared/utils/mcp-shared-targets";
import path from "path";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import type { BuiltinAgentOverrideConfig } from "@prompthub/shared/types";
import {
  getDefaultPlatformRootDir,
  isPlatformRootConfigured,
  resolveEnvironmentMcpFilePath,
} from "./platform-paths";
import { discoverDshMcpConfigPath } from "./mcp-dsh-yaml-render";
import {
  discoverCodebuddyMcpConfigPath,
  resolveTraeMcpConfigPath,
} from "./mcp-trae-jsonc";
import type { McpTargetPreset } from "@prompthub/shared/types/mcp";

export type { McpTargetPreset } from "@prompthub/shared/types/mcp";

// Only verified writable targets belong here. Discovery-only paths in the
// registry do not implicitly become writable MCP targets.
const PRIMARY_TARGET_IDS = [
  "claude",
  "claude-desktop",
  "codex",
  "deepseek-harness",
  "hermes",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "minimax-code",
  "deveco",
  "pi-desktop",
  "copilot",
  "grok",
  "grok-app",
  "openclaw",
  "qoder",
  "qoder-cn",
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
  "zed",
  "windsurf",
  "kiro",
  "cline",
  "trae",
  "trae-cn",
  "workbuddy",
  "workbuddy-ai",
  "codebuddy",
] as const;

/**
 * 将 Node 平台标识映射为 `SkillPlatformOsKey`。
 *
 * @param targetPlatform - 目标操作系统
 * @returns 规范化 OS 键
 * @throws {never} 本函数不主动抛出异常
 */
function toPlatformOsKey(targetPlatform: NodeJS.Platform): SkillPlatformOsKey {
  if (targetPlatform === "darwin" || targetPlatform === "win32") {
    return targetPlatform;
  }
  return "linux";
}

/**
 * 按目标操作系统返回对应的 Node 路径实现，防止跨平台预设生成混入宿主分隔符。
 *
 * @param targetPlatform - 目标操作系统
 * @returns `path.win32` 或 `path.posix`
 * @throws {never} 本函数不主动抛出异常
 */
function getPresetPathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

type PrimaryMcpTargetId = (typeof PRIMARY_TARGET_IDS)[number];

/**
 * 构建单个内置主平台目标的 MCP 预设配置（供全量预设列举与单目标精准查询共用单一实现）。
 *
 * @param id - 内置主平台标识
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统
 * @param environment - 环境变量映射
 * @param builtinOverrides - 内置平台覆盖设置
 * @returns 该平台对应的 MCP 目标预设
 * @throws {Error} 平台定义或 MCP 相对路径缺失时抛出异常
 */
function buildPrimaryMcpTargetPreset(
  id: PrimaryMcpTargetId,
  homeDir: string,
  targetPlatform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  builtinOverrides: Record<string, BuiltinAgentOverrideConfig>,
): McpTargetPreset {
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
  const osKey = toPlatformOsKey(targetPlatform);
  const pathApi = getPresetPathApi(targetPlatform);
  const rootConfigured = isPlatformRootConfigured(platform, root, {
    rootOverride: override?.rootPath,
    environment,
    homeDir,
    targetPlatform,
  });
  let targetPath: string;
  const environmentMcpPath = resolveEnvironmentMcpFilePath(
    platform,
    environment,
    homeDir,
    targetPlatform,
  );
  if (override?.mcpRelativePath) {
    targetPath = pathApi.join(root, override.mcpRelativePath);
  } else if (environmentMcpPath) {
    targetPath = environmentMcpPath;
  } else if (id === "deepseek-harness") {
    targetPath = discoverDshMcpConfigPath(root, targetPlatform);
  } else if (id === "codebuddy") {
    targetPath = discoverCodebuddyMcpConfigPath(
      root,
      homeDir,
      environment,
      rootConfigured,
      targetPlatform,
    );
  } else if ((id === "trae" || id === "trae-cn") && !rootConfigured) {
    targetPath = resolveTraeMcpConfigPath(
      id,
      homeDir,
      targetPlatform,
      environment,
    );
  } else {
    const relativePath = getPlatformMcpRelativePath(
      platform,
      rootConfigured,
      osKey,
    );
    if (!relativePath) {
      throw new Error(`Missing MCP configuration path: ${id}`);
    }
    targetPath = pathApi.join(root, relativePath);
  }
  return {
    id,
    target: id,
    scope: "global",
    label: platform.name,
    path: targetPath,
    platformId: id,
  };
}

/**
 * 解析指定内置主平台目标的当前 MCP 预设配置，避免在仅需单一平台路径时扫描其余平台。
 *
 * @param id - 内置主平台标识
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统
 * @param environment - 环境变量映射
 * @param builtinOverrides - 内置平台覆盖设置
 * @returns 该平台对应的 MCP 目标预设
 * @throws {Error} 平台定义或 MCP 相对路径缺失时抛出异常
 */
export function getMcpTargetPresetById(
  id: PrimaryMcpTargetId,
  homeDir = os.homedir(),
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  builtinOverrides: Record<string, BuiltinAgentOverrideConfig> = {},
): McpTargetPreset {
  return buildPrimaryMcpTargetPreset(
    id,
    homeDir,
    targetPlatform,
    environment,
    builtinOverrides,
  );
}

export function getMcpTargetPresets(
  homeDir = os.homedir(),
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
  builtinOverrides: Record<string, BuiltinAgentOverrideConfig> = {},
): McpTargetPreset[] {
  const primary = PRIMARY_TARGET_IDS.map((id) =>
    buildPrimaryMcpTargetPreset(
      id,
      homeDir,
      targetPlatform,
      environment,
      builtinOverrides,
    ),
  );
  const applications = applicationTargets(homeDir, targetPlatform);
  return primary.flatMap((preset) => {
    if (preset.id === "pi") {
      return [sharedCompatibilityTarget(homeDir, targetPlatform), preset];
    }
    if (preset.id === "cursor") {
      return [preset, ...applications];
    }
    return [preset];
  });
}

function sharedCompatibilityTarget(
  homeDir: string,
  targetPlatform: NodeJS.Platform,
): McpTargetPreset {
  const pathApi = getPresetPathApi(targetPlatform);
  return {
    id: SHARED_MCP_PRESET_ID,
    target: "pi",
    scope: "global",
    label: "Shared MCP (~/.agents/mcp/mcp.json)",
    path: pathApi.join(homeDir, SHARED_MCP_RELATIVE_PATH),
    platformId: "pi",
  };
}

function applicationTargets(
  homeDir: string,
  targetPlatform: NodeJS.Platform,
): McpTargetPreset[] {
  const pathApi = getPresetPathApi(targetPlatform);
  let applicationRoot: string;
  if (targetPlatform === "darwin") {
    applicationRoot = pathApi.join(homeDir, "Library", "Application Support");
  } else if (targetPlatform === "win32") {
    applicationRoot = pathApi.join(homeDir, "AppData", "Roaming");
  } else {
    applicationRoot = pathApi.join(homeDir, ".config");
  }
  return [
    {
      id: "vscode",
      target: "vscode",
      scope: "global",
      label: "VS Code",
      path: pathApi.join(applicationRoot, "Code", "User", "mcp.json"),
    },
  ];
}
