import * as os from "node:os";
import * as path from "node:path";
import {
  discoverCodebuddyMcpConfigPath,
  getDefaultPlatformGlobalRulePath,
  isPlatformRootConfigured,
  resolveEnvironmentMcpFilePath,
  resolvePlatformGlobalRuleFileName,
  resolveTraeMcpConfigPath,
  STEPCODE_PLATFORM_ID,
} from "@prompthub/core";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
  resolvePlatformSkillDistributionMode,
  SKILL_PLATFORMS,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import {
  inspectAgentRootDirectory,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

/**
 * 为内置平台补充运行时解析的根目录与 MCP 配置文件绝对路径，使桌面端 Agent 概览
 * 与 `getMcpTargetPresets` 在自定义根、`APPDATA`/`XDG_CONFIG_HOME` 与 CodeBuddy 多路径下保持一致。
 *
 * @param platform - 内置平台定义
 * @param root - 已解析的平台根目录
 * @param rootOverride - 用户配置的自定义根目录覆盖值
 * @returns 补充了运行时路径信息的平台定义
 * @throws {never} 本函数不主动抛出异常
 */
export function enrichBuiltinPlatformPaths(
  platform: SkillPlatform,
  root: string,
  rootOverride?: string,
): SkillPlatform {
  const homeDir = os.homedir();
  const rootConfigured = isPlatformRootConfigured(platform, root, {
    rootOverride,
    homeDir,
  });
  if (platform.id === "claude") {
    return {
      ...platform,
      resolvedRootPath: root,
      mcpRelativePath: getPlatformMcpRelativePath(platform, rootConfigured),
    };
  }
  if (platform.id === "codebuddy") {
    return {
      ...platform,
      resolvedRootPath: root,
      resolvedMcpPath: discoverCodebuddyMcpConfigPath(
        root,
        homeDir,
        process.env,
        rootConfigured,
      ),
    };
  }
  if ((platform.id === "trae" || platform.id === "trae-cn") && !rootConfigured) {
    return {
      ...platform,
      resolvedRootPath: root,
      resolvedMcpPath: resolveTraeMcpConfigPath(
        platform.id,
        homeDir,
        process.platform,
        process.env,
      ),
    };
  }
  if (platform.mcpPathEnvironmentVariable) {
    const environmentMcpPath = resolveEnvironmentMcpFilePath(
      platform,
      process.env,
      homeDir,
    );
    if (environmentMcpPath) {
      return {
        ...platform,
        resolvedRootPath: root,
        resolvedMcpPath: environmentMcpPath,
      };
    }
  }
  if (
    platform.globalRuleFile &&
    ((platform.globalRuleRootDirByOs &&
      (!rootOverride || platform.id === "pi-desktop")) ||
      (platform.id === STEPCODE_PLATFORM_ID && !rootOverride))
  ) {
    const splitRulePath = getDefaultPlatformGlobalRulePath(
      platform,
      process.platform,
      process.env,
      homeDir,
    );
    if (splitRulePath) {
      return {
        ...platform,
        resolvedRootPath: root,
        resolvedGlobalRulePath: splitRulePath,
      };
    }
  }
  if (
    platform.globalRuleFile &&
    (platform.globalRuleSettingsContextFile ||
      (platform.globalRuleFallbackFiles &&
        platform.globalRuleFallbackFiles.length > 0))
  ) {
    const ruleFileName = resolvePlatformGlobalRuleFileName(root, platform);
    if (ruleFileName) {
      return {
        ...platform,
        resolvedRootPath: root,
        resolvedGlobalRulePath: path.join(root, ruleFileName),
      };
    }
  }
  return platform;
}

/**
 * 探测非 macOS 平台上 TRAE IDE / TRAE IDE CN 的真实安装状态：
 * 优先核验可执行安装路径，其次校验 `User/mcp.json`、`User/settings.json`
 * 或 `User` 目录内具备实质性内容，避免空的 `User` 目录误报为已安装。
 *
 * @param platform - TRAE 平台定义（`trae` 或 `trae-cn`）
 * @param activePlatform - 当前操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 路径存在性与目录项检查依赖
 * @returns 是否具备真实安装证据
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectNonDarwinTraeInstall(
  platform: SkillPlatform,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<boolean> {
  if (platform.id !== "trae" && platform.id !== "trae-cn") {
    return false;
  }
  const homeDir = os.homedir();
  const localAppData =
    process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
  const launchCandidates = (platform.launchPaths?.[osKey] ?? []).map(
    (candidate) =>
      candidate
        .replace(/^~/, homeDir)
        .replace(/%LOCALAPPDATA%/gi, localAppData),
  );
  const launchExists = (
    await Promise.all(launchCandidates.map(inspectOpts.pathExists))
  ).some(Boolean);
  if (launchExists) {
    return true;
  }

  const mcpConfigPath = resolveTraeMcpConfigPath(
    platform.id,
    homeDir,
    activePlatform,
  );
  const userDataDir = path.dirname(mcpConfigPath);
  const settingsPath = path.join(userDataDir, "settings.json");
  const knownFilesExist = (
    await Promise.all([mcpConfigPath, settingsPath].map(inspectOpts.pathExists))
  ).some(Boolean);
  if (knownFilesExist) {
    return true;
  }

  const userDirInspection = await inspectAgentRootDirectory(
    userDataDir,
    inspectOpts,
  );
  return userDirInspection.isSubstantive;
}

/** 项目 Skill 分发因平台不支持软链接而回退至复制模式时的回退信息。 */
export interface ProjectSkillDistributionFallback {
  requestedMode: "symlink";
  effectiveMode: "copy";
  fallbackReason: string;
}

/**
 * 判断项目 Skill 目标目录是否归属声明为 `copy-only` 的平台（支持显式 `platformId` 与 `.trae/skills`、`.trae-cn/skills` 路径识别）。
 *
 * @param targetRootDir - 目标技能根目录绝对路径
 * @param platformId - 可选目标平台 ID
 * @returns 是否必须强制使用复制模式
 * @throws {never} 本函数不主动抛出异常
 */
function isCopyOnlyProjectSkillTarget(
  targetRootDir: string,
  platformId?: string,
): boolean {
  if (platformId?.trim()) {
    const explicit = getPlatformById(platformId.trim());
    if (
      explicit &&
      resolvePlatformSkillDistributionMode(explicit) === "copy-only"
    ) {
      return true;
    }
  }
  const segments = targetRootDir
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  for (const platform of SKILL_PLATFORMS) {
    if (resolvePlatformSkillDistributionMode(platform) !== "copy-only") {
      continue;
    }
    const rootSegment = path.posix
      .basename(platform.rootDir.darwin.replace(/\\/g, "/"))
      .toLowerCase();
    const skillsSegments = platform.skillsRelativePath
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean)
      .map((segment) => segment.toLowerCase());
    const expectedTail = [rootSegment, ...skillsSegments];
    if (segments.length < expectedTail.length) {
      continue;
    }
    const actualTail = segments.slice(segments.length - expectedTail.length);
    const matched = expectedTail.every(
      (segment, index) => actualTail[index] === segment,
    );
    if (matched) {
      return true;
    }
  }
  return false;
}

/**
 * 解析项目 Skill 分发的实际落地模式：当目标平台或目录属于 `copy-only`（如 `trae` / `trae-cn`）
 * 且请求了 `symlink` 时，强制转为 `copy` 并返回 `fallbackReason: "platform-requires-copy"`。
 *
 * @param targetRootDir - 目标技能根目录
 * @param requestedMode - 请求的分发模式
 * @param platformId - 可选目标平台 ID
 * @returns 请求模式、实际执行模式与可选回退原因
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveProjectSkillDistributionMode(
  targetRootDir: string,
  requestedMode: "copy" | "symlink" | undefined,
  platformId?: string,
): {
  requestedMode: "copy" | "symlink";
  effectiveMode: "copy" | "symlink";
  fallbackReason?: string;
} {
  let normalizedRequested: "copy" | "symlink" = "copy";
  if (requestedMode === "symlink") {
    normalizedRequested = "symlink";
  }
  if (
    normalizedRequested === "symlink" &&
    isCopyOnlyProjectSkillTarget(targetRootDir, platformId)
  ) {
    return {
      requestedMode: "symlink",
      effectiveMode: "copy",
      fallbackReason: "platform-requires-copy",
    };
  }
  return {
    requestedMode: normalizedRequested,
    effectiveMode: normalizedRequested,
  };
}
