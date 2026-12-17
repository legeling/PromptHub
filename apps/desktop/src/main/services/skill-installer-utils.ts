import {
  cloneSkillRepository,
  createGitLaunchError,
  createGitProcessError,
} from "@prompthub/core/skills/git-transport";
import { skillGitEnvironment } from "@prompthub/core/skills/network-settings";
export { GitExecutableUnavailableError } from "@prompthub/core/skills/git-transport";
import { AgentSettingsRepository } from "@prompthub/core/agent-management/agent-settings-repository";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { sanitizeSkillPackageSourceUrl } from "@prompthub/core/skills/package-operation";
import { isConfiguredGitLabRepoHost } from "@prompthub/shared/utils/gitlab-auth";
import { getDatabase } from "../database";
import { readDesktopSkillNetworkSettings } from "../settings/settings-readers";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import {
  isPrivateAddress,
  resolvePublicAddress,
} from "./skill-installer-remote";
import type { MCPServerConfig } from "@prompthub/shared/types/skill";
import {
  DEVECO_PLATFORM_ID,
  getDefaultPlatformGlobalRulePath,
  hasUnsafeEnvironmentRootSymlink,
  MINIMAX_CODE_PLATFORM_ID,
  PI_DESKTOP_PLATFORM_ID,
  resolveDevecoConfigDir,
  resolveMiniMaxCodeDataDir,
  resolvePiDesktopAgentsDir,
  resolvePlatformEnvironmentRootDir,
  resolvePlatformGlobalRuleFileName,
  resolveStepCodeConfigDir,
  resolveVibeHomeDir,
  STEPCODE_PLATFORM_ID,
  VIBE_PLATFORM_ID,
} from "@prompthub/core";
import {
  getPlatformById,
  getPlatformMcpRelativePath,
  getPlatformPluginsRelativePath,
  getPlatformRootEnvironmentVariables,
  normalizeLegacySkillPathToRootTemplate,
  type SkillPlatform,
} from "@prompthub/shared/constants/platforms";
import type {
  BuiltinAgentOverrideConfig,
  CustomAgentConfig,
} from "@prompthub/shared/types";

export function validateMCPServerConfig(
  config: unknown,
  serverName: string,
): asserts config is MCPServerConfig {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(
      `Invalid MCP server config for "${serverName}": expected an object`,
    );
  }
  const candidate = config as Record<string, unknown>;
  if (typeof candidate.command !== "string" || !candidate.command.trim()) {
    throw new Error(
      `Invalid MCP server config for "${serverName}": "command" must be a non-empty string`,
    );
  }
  if (candidate.args !== undefined) {
    if (
      !Array.isArray(candidate.args) ||
      !candidate.args.every((value) => typeof value === "string")
    ) {
      throw new Error(
        `Invalid MCP server config for "${serverName}": "args" must be a string array`,
      );
    }
  }
  if (candidate.env !== undefined) {
    if (
      !candidate.env ||
      typeof candidate.env !== "object" ||
      Array.isArray(candidate.env)
    ) {
      throw new Error(
        `Invalid MCP server config for "${serverName}": "env" must be an object`,
      );
    }
    for (const [key, value] of Object.entries(
      candidate.env as Record<string, unknown>,
    )) {
      if (typeof value !== "string") {
        throw new Error(
          `Invalid MCP server config for "${serverName}": env["${key}"] must be a string`,
        );
      }
    }
  }
}

export function validateMCPConfig(config: unknown, name: string): void {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(
      `Invalid MCP config for "${name}": expected an object, got ${Array.isArray(config) ? "array" : typeof config}`,
    );
  }

  const candidate = config as Record<string, unknown>;
  if (candidate.servers !== undefined) {
    if (
      !candidate.servers ||
      typeof candidate.servers !== "object" ||
      Array.isArray(candidate.servers)
    ) {
      throw new Error(
        `Invalid MCP config for "${name}": "servers" must be an object`,
      );
    }
    for (const [serverName, serverConfig] of Object.entries(
      candidate.servers,
    )) {
      validateMCPServerConfig(serverConfig, serverName);
    }
    return;
  }

  validateMCPServerConfig(config, name);
}

const GIT_REMOTE_TIMEOUT_MS = 30_000; // 30 seconds

function normalizeRemoteGitUrl(url: string): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsedUrl = new URL(trimmed);
      if (parsedUrl.protocol !== "https:") {
        return trimmed;
      }
    } catch {
      return trimmed;
    }
  }
  const parsedRepo = parseGitRepo(trimmed);
  return parsedRepo?.cloneUrl ?? trimmed;
}

function isSshStyleGitUrl(url: string): boolean {
  return parseGitRepo(url)?.protocol === "ssh";
}

async function validateRemoteGitTransportUrl(
  normalizedUrl: string,
  operation: "clone" | "remote",
): Promise<void> {
  if (isSshStyleGitUrl(normalizedUrl)) {
    return;
  }

  const parsedUrl = new URL(normalizedUrl);
  if (parsedUrl.protocol === "https:") {
    return;
  }
  if (parsedUrl.protocol === "http:") {
    const resolvedAddress = await resolvePublicAddress(parsedUrl.hostname, {
      allowPrivateNetwork: true,
    });
    if (isPrivateAddress(resolvedAddress.address)) {
      return;
    }
  }

  const noun = operation === "clone" ? "clone" : "remote";
  throw new Error(
    `Only HTTPS, private-network HTTP, or git@<host> SSH ${noun} URLs are allowed`,
  );
}

/**
 * 安全读取桌面端 Skill Git 传输所需设置（代理、GitHub/GitLab 认证）；
 * 数据库尚未初始化或处于无库单元测试环境时回退为空设置对象。
 *
 * @returns 设置键值对象
 * @throws {never} 本函数捕获未初始化异常并回退为空对象
 */
function readDesktopSkillNetworkSettingsSafe(): Record<string, unknown> {
  try {
    const db = getDatabase();
    if (!db || typeof db.prepare !== "function") {
      return {};
    }
    return readDesktopSkillNetworkSettings(db);
  } catch {
    return {};
  }
}

/**
 * 依据当前设置判断目标 Git URL 是否命中官方 `gitlab.com` 或已配置自托管 GitLab 实例。
 *
 * @param url - 规范化后的 Git URL
 * @param settings - 当前设置记录
 * @returns 命中 GitLab 目标时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isGitLabRemoteTarget(
  url: string,
  settings: Record<string, unknown>,
): boolean {
  const parsedRepo = parseGitRepo(url);
  if (!parsedRepo) {
    return false;
  }
  return isConfiguredGitLabRepoHost(parsedRepo.host, settings.gitlabHost);
}

export function gitClone(
  url: string,
  destDir: string,
  branch?: string,
  directory?: string,
): Promise<void> {
  if (!url.trim()) {
    throw new Error("Git clone URL cannot be empty");
  }
  if (url.startsWith("-")) {
    throw new Error("Git clone URL cannot start with a dash");
  }
  const normalizedUrl = normalizeRemoteGitUrl(url);
  const settings = readDesktopSkillNetworkSettingsSafe();
  const environment = skillGitEnvironment(normalizedUrl, settings);
  const isGitLabTarget = isGitLabRemoteTarget(normalizedUrl, settings);
  return cloneSkillRepository(
    url,
    destDir,
    branch,
    directory,
    (source) => validateRemoteGitTransportUrl(source, "clone"),
    environment,
    { isGitLabTarget },
  );
}

export function gitListRemoteBranches(url: string): Promise<string[]> {
  if (!url.trim()) {
    throw new Error("Git remote URL cannot be empty");
  }
  if (url.startsWith("-")) {
    throw new Error("Git remote URL cannot start with '-'");
  }

  const normalizedUrl = normalizeRemoteGitUrl(url);
  const settings = readDesktopSkillNetworkSettingsSafe();
  const environment = skillGitEnvironment(normalizedUrl, settings);
  const isGitLabTarget = isGitLabRemoteTarget(normalizedUrl, settings);

  return validateRemoteGitTransportUrl(normalizedUrl, "remote").then(
    () =>
      new Promise((resolve, reject) => {
        const proc = childProcess.spawn(
          "git",
          ["ls-remote", "--heads", "--", normalizedUrl],
          {
            stdio: ["ignore", "pipe", "pipe"],
            env: environment,
            windowsHide: true,
          },
        );

        let stdout = "";
        let stderr = "";
        let settled = false;

        const timeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            proc.kill("SIGKILL");
            reject(
              new Error(
                `Git remote branch listing timed out after ${GIT_REMOTE_TIMEOUT_MS / 1000}s for URL: ${sanitizeSkillPackageSourceUrl(url)}`,
              ),
            );
          }
        }, GIT_REMOTE_TIMEOUT_MS);

        proc.stdout?.on("data", (data) => {
          stdout += data.toString();
        });

        proc.stderr?.on("data", (data) => {
          stderr += data.toString();
        });

        proc.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (code !== 0) {
            reject(
              createGitProcessError("Git remote branch listing", code, stderr, {
                isGitLabTarget,
              }),
            );
            return;
          }

          const branches = stdout
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => line.split(/\s+/u)[1] ?? "")
            .filter((ref) => ref.startsWith("refs/heads/"))
            .map((ref) => ref.replace(/^refs\/heads\//u, ""))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b));

          resolve(branches);
        });

        proc.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(
            createGitLaunchError(error, "Git remote branch listing error"),
          );
        });
      }),
  );
}

export function gitGetCurrentBranch(repoDir: string): Promise<string | null> {
  if (!repoDir.trim()) {
    throw new Error("Git repository directory cannot be empty");
  }

  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn("git", ["branch", "--show-current"], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill("SIGKILL");
        reject(
          new Error(
            `Git current branch lookup timed out after ${GIT_REMOTE_TIMEOUT_MS / 1000}s in: ${repoDir}`,
          ),
        );
      }
    }, GIT_REMOTE_TIMEOUT_MS);

    proc.stdout?.on("data", (data) => {
      stdout += data.toString();
    });

    proc.stderr?.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(
            `Git current branch lookup failed with code ${code}: ${stderr}`,
          ),
        );
        return;
      }

      const branch = stdout.trim();
      resolve(branch || null);
    });

    proc.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(createGitLaunchError(error, "Git current branch lookup error"));
    });
  });
}

/**
 * 按当前目标平台返回对应 Node 路径模块（`win32` 返回 `path.win32`，其余返回 `path.posix`），
 * 确保跨平台路径拼接不会混入宿主平台分隔符。
 *
 * @returns 当前平台对应的 `path` 实现
 * @throws {never} 本函数不主动抛出异常
 */
function getCurrentPlatformPathApi(): path.PlatformPath {
  if (process.platform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 按当前目标平台解析用户主目录：宿主平台一致时直接遵循 `os.homedir()`（保留系统与测试隔离夹具），
 * 仅在跨平台模拟（`process.platform !== os.platform()`）时按目标平台优先读取 `USERPROFILE` 或 `HOME`。
 *
 * @returns 解析后的用户主目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveCurrentPlatformHomeDir(): string {
  if (process.platform === os.platform()) {
    return os.homedir();
  }
  if (process.platform === "win32") {
    const userProfile = process.env.USERPROFILE?.trim();
    if (userProfile) {
      return userProfile;
    }
    return os.homedir();
  }
  const posixHome = process.env.HOME?.trim();
  if (posixHome) {
    return posixHome;
  }
  return os.homedir();
}

export function resolvePlatformPath(template: string): string {
  const home = resolveCurrentPlatformHomeDir();
  const appData =
    process.env.APPDATA || path.win32.join(home, "AppData", "Roaming");
  const localAppData =
    process.env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
  return template
    .replace(/^~/, () => home)
    .replace(/%USERPROFILE%/gi, () => home)
    .replace(/%APPDATA%/gi, () => appData)
    .replace(/%LOCALAPPDATA%/gi, () => localAppData);
}

let builtinAgentOverridesCache: Record<
  string,
  BuiltinAgentOverrideConfig
> | null = null;
let builtinAgentOverridesDatabase: ReturnType<typeof getDatabase> | null = null;
let builtinAgentOverridesLoadedAtMs = 0;
export const BUILTIN_AGENT_OVERRIDES_CACHE_TTL_MS = 5000;

function joinRootRelativePath(rootDir: string, relativePath: string): string {
  const pathApi = getCurrentPlatformPathApi();
  return pathApi.join(rootDir, ...relativePath.split(/[\\/]+/).filter(Boolean));
}

export function getDefaultMcpRelativePath(
  platformId?: string,
): string | undefined {
  return platformId ? getPlatformMcpRelativePath(platformId) : "mcp.json";
}

export function getDefaultPluginsRelativePath(
  platformId?: string,
): string | undefined {
  return platformId ? getPlatformPluginsRelativePath(platformId) : undefined;
}

function hasBuiltinAgentOverrideConfig(
  override: BuiltinAgentOverrideConfig | undefined,
): boolean {
  if (!override) {
    return false;
  }

  return (
    Boolean(override.rootPath?.trim()) ||
    Boolean(override.skillsRelativePath?.trim()) ||
    Boolean(override.mcpRelativePath?.trim()) ||
    Boolean(override.pluginsRelativePath?.trim()) ||
    Boolean(override.rulesRelativePath?.trim()) ||
    Boolean(override.agentsRelativePath?.trim()) ||
    Boolean(override.commandsRelativePath?.trim()) ||
    Boolean(
      override.configRelativePaths?.some((entry) => entry.trim().length > 0),
    )
  );
}

function readBuiltinAgentOverridesFromSettings(): Record<
  string,
  BuiltinAgentOverrideConfig
> {
  const database = getDatabase();
  const nowMs = Date.now();
  if (
    builtinAgentOverridesCache !== null &&
    builtinAgentOverridesDatabase === database &&
    nowMs - builtinAgentOverridesLoadedAtMs <
      BUILTIN_AGENT_OVERRIDES_CACHE_TTL_MS
  ) {
    return builtinAgentOverridesCache;
  }
  builtinAgentOverridesCache = new AgentSettingsRepository(database).read()
    .builtinAgentOverrides;
  builtinAgentOverridesDatabase = database;
  builtinAgentOverridesLoadedAtMs = nowMs;
  return builtinAgentOverridesCache;
}

export function readCustomAgentsFromSettings(): CustomAgentConfig[] {
  return new AgentSettingsRepository(getDatabase()).read().customAgents;
}

export function getCustomAgentPlatforms(): SkillPlatform[] {
  return readCustomAgentsFromSettings()
    .filter((agent) => agent.enabled !== false)
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      icon: "Bot",
      rootDir: {
        darwin: agent.rootPath,
        win32: agent.rootPath,
        linux: agent.rootPath,
      },
      skillsRelativePath: agent.skillsRelativePath || "skills",
      mcpRelativePath: agent.mcpRelativePath || undefined,
      pluginsRelativePath: agent.pluginsRelativePath || undefined,
      globalRuleFile: agent.rulesRelativePath || undefined,
      configFiles: agent.configRelativePaths || [],
      isCustom: true,
    }));
}

export function getConfiguredBuiltinAgentPlatformIds(): string[] {
  return Object.entries(readBuiltinAgentOverridesFromSettings())
    .filter(([, override]) => hasBuiltinAgentOverrideConfig(override))
    .map(([platformId]) => platformId);
}

/**
 * Invalidate the cached custom platform paths so the next call reads from DB.
 */
export function invalidateCustomPathsCache(): void {
  builtinAgentOverridesCache = null;
  builtinAgentOverridesDatabase = null;
  builtinAgentOverridesLoadedAtMs = 0;
}

export function getBuiltinAgentOverride(
  platformId: string,
): BuiltinAgentOverrideConfig | undefined {
  return readBuiltinAgentOverridesFromSettings()[platformId];
}

export function getPlatformRootDir(
  platform: SkillPlatform,
  overrides?: Record<string, string>,
  options: {
    environment?: NodeJS.ProcessEnv;
    pathExists?: (candidate: string) => boolean;
    cwd?: string;
  } = {},
): string {
  const builtinOverride = getBuiltinAgentOverride(platform.id);
  const overridePath = overrides?.[platform.id] ?? builtinOverride?.rootPath;

  if (typeof overridePath === "string" && overridePath.trim()) {
    return resolvePlatformPath(overridePath.trim());
  }

  if (platform.id === MINIMAX_CODE_PLATFORM_ID) {
    return resolveMiniMaxCodeDataDir({
      targetPlatform: process.platform,
      environment: options.environment ?? process.env,
      homeDir: os.homedir(),
    });
  }

  if (platform.id === VIBE_PLATFORM_ID) {
    return resolveVibeHomeDir({
      targetPlatform: process.platform,
      environment: options.environment ?? process.env,
      homeDir: os.homedir(),
    });
  }

  if (platform.id === DEVECO_PLATFORM_ID) {
    return resolveDevecoConfigDir({
      targetPlatform: process.platform,
      environment: options.environment ?? process.env,
      homeDir: os.homedir(),
    });
  }

  if (platform.id === STEPCODE_PLATFORM_ID) {
    return resolveStepCodeConfigDir({
      targetPlatform: process.platform,
      environment: options.environment ?? process.env,
      homeDir: os.homedir(),
    });
  }

  if (platform.id === PI_DESKTOP_PLATFORM_ID) {
    return resolvePiDesktopAgentsDir({
      targetPlatform: process.platform,
      environment: options.environment ?? process.env,
      homeDir: os.homedir(),
    });
  }

  let osKey: "darwin" | "win32" | "linux" = "linux";
  if (process.platform === "darwin" || process.platform === "win32") {
    osKey = process.platform;
  }
  const template = platform.rootDir[osKey] || platform.rootDir.linux;
  const primaryRoot = resolvePlatformPath(template);
  const rootEnvironmentVariables = getPlatformRootEnvironmentVariables(platform);
  if (rootEnvironmentVariables.length === 0 && !platform.rootDirFallbacks) {
    return primaryRoot;
  }

  const environment = options.environment ?? process.env;
  const pathExists = options.pathExists ?? fs.existsSync;
  const currentEnvironmentRoot = resolvePlatformEnvironmentRootDir(
    platform,
    process.platform,
    environment,
    os.homedir(),
    options.cwd,
  );
  if (currentEnvironmentRoot) {
    return currentEnvironmentRoot;
  }
  if (pathExists(primaryRoot)) return primaryRoot;

  const legacyEnvironmentRoot = normalizeEnvironmentRoot(
    environment[platform.legacyRootEnvironmentVariable || ""],
    false,
    options.cwd,
  );
  if (
    legacyEnvironmentRoot &&
    !hasUnsafeEnvironmentRootSymlink(legacyEnvironmentRoot)
  ) {
    return legacyEnvironmentRoot;
  }

  for (const fallback of platform.rootDirFallbacks?.[osKey] || []) {
    const candidate = resolvePlatformPath(fallback);
    if (pathExists(candidate)) return candidate;
  }
  return primaryRoot;
}

function normalizeEnvironmentRoot(
  value: string | undefined,
  allowRelative = false,
  cwd = process.cwd(),
): string | null {
  if (!value?.trim() || value.includes("\0")) return null;
  const resolved = resolvePlatformPath(value.trim());
  let candidate: string | null = null;
  if (path.isAbsolute(resolved)) {
    candidate = path.normalize(resolved);
  } else if (allowRelative) {
    candidate = path.resolve(cwd, resolved);
  }
  if (!candidate) {
    return null;
  }
  if (hasUnsafeEnvironmentRootSymlink(candidate)) {
    return null;
  }
  return candidate;
}

export function getPlatformSkillsDir(
  platform: SkillPlatform,
  overrides?: Record<string, string>,
): string {
  if (platform.skillsSupported === false) {
    throw new Error(`${platform.name} does not support local Skills`);
  }
  const rootDir = getPlatformRootDir(platform, overrides);
  const relativePath =
    getBuiltinAgentOverride(platform.id)?.skillsRelativePath ||
    platform.skillsRelativePath;

  if (!relativePath || relativePath.trim().length === 0) {
    throw new Error(`${platform.name} does not configure a Skills directory`);
  }

  return joinRootRelativePath(rootDir, relativePath);
}

export function getPlatformGlobalRulePath(
  platform: SkillPlatform,
  overrides?: Record<string, string>,
): string | null {
  const overrideRelativePath = getBuiltinAgentOverride(
    platform.id,
  )?.rulesRelativePath;
  const rootDir = getPlatformRootDir(platform, overrides);
  if (overrideRelativePath) {
    return joinRootRelativePath(rootDir, overrideRelativePath);
  }

  if (!platform.globalRuleFile) {
    return null;
  }

  const hasExplicitRoot = Boolean(
    overrides?.[platform.id]?.trim() ||
      getBuiltinAgentOverride(platform.id)?.rootPath?.trim(),
  );
  const keepIndependentRuleRoot = platform.id === PI_DESKTOP_PLATFORM_ID;
  if (
    (!hasExplicitRoot || keepIndependentRuleRoot) &&
    (platform.globalRuleRootDirByOs || platform.id === STEPCODE_PLATFORM_ID)
  ) {
    return getDefaultPlatformGlobalRulePath(platform);
  }

  const resolvedFileName = resolvePlatformGlobalRuleFileName(rootDir, platform);
  if (!resolvedFileName) {
    return null;
  }

  return joinRootRelativePath(rootDir, resolvedFileName);
}

export function getPlatformPluginDir(
  platform: SkillPlatform,
  overrides?: Record<string, string>,
): string {
  const rootDir = getPlatformRootDir(platform, overrides);
  const relativePath =
    getBuiltinAgentOverride(platform.id)?.pluginsRelativePath ||
    getDefaultPluginsRelativePath(platform.id);

  if (!relativePath) {
    throw new Error(`${platform.name} does not support Agent Plugin packages`);
  }

  return joinRootRelativePath(rootDir, relativePath);
}

export function migrateLegacySkillPathToRootPath(
  platform: SkillPlatform,
  legacySkillPath: string,
): string {
  return resolvePlatformPath(
    normalizeLegacySkillPathToRootTemplate(platform, legacySkillPath),
  );
}
