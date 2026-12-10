import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  hasUnsafeEnvironmentRootSymlink,
  resolveStepCodeAgentDir,
} from "@prompthub/core/platform-paths";
import {
  resolveStepCodePathsWithGuard,
  STEPCODE_GLOBAL_RULE_FILE_NAME,
  STEPCODE_GLOBAL_RULE_OVERRIDE_FILE_NAME,
  STEPCODE_PLATFORM_ID,
} from "@prompthub/core/stepcode-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import type { AgentDirectoryEntry } from "./agent-platform-detection-helpers";

export { STEPCODE_PLATFORM_ID };

const STEPCODE_ROOT_CONFIG_FILES = ["config.toml", "models.json"] as const;
const STEPCODE_AGENT_RULE_FILES = [
  STEPCODE_GLOBAL_RULE_FILE_NAME,
  STEPCODE_GLOBAL_RULE_OVERRIDE_FILE_NAME,
] as const;
const POSIX_EXECUTABLE_MODE_MASK = 0o111;

/** StepCode 探测所需的目录与文件检查依赖。 */
export interface StepCodeDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** StepCode 探测所需的 CLI 可执行文件解析依赖。 */
export interface StepCodeDetectProbeOptions {
  resolveExecutable: (candidate: string) => Promise<string | null>;
  customResolveExecutableInjected: boolean;
}

/**
 * 判断错误对象是否为文件系统缺失错误（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {never} 本函数不主动抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 解析探测阶段的用户主目录：`win32` 优先读取 `USERPROFILE` 再回退 `os.homedir()`。
 *
 * @param activePlatform - 目标操作系统平台
 * @returns 用户主目录路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveDetectionHomeDir(activePlatform: NodeJS.Platform): string {
  if (activePlatform === "win32") {
    const userProfile = process.env.USERPROFILE?.trim();
    if (userProfile) {
      return userProfile;
    }
  }
  return os.homedir();
}

/**
 * 核验候选文件在磁盘上是否为真实存在的非符号链接常规文件（且其祖先无不安全符号链接）。
 *
 * @param candidatePath - 文件绝对路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实常规文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveRegularFile(
  candidatePath: string,
  inspectOpts: StepCodeDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    return inspectOpts.pathExists(candidatePath);
  }
  const resolved = path.resolve(candidatePath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    return false;
  }
  if (!(await inspectOpts.pathExists(resolved))) {
    return false;
  }
  try {
    const stat = await fs.lstat(resolved);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

/**
 * 核验解析到的 `step` CLI 可执行文件满足安全实体要求：
 * - 允许 Homebrew / `npm -g` 在 PATH 中以软链指向真实可执行文件；
 * - 拒绝断链、目录、零字节空文件与 POSIX `0644` 不可执行文件误判为 `cli-only`。
 *
 * @param resolvedPath - 解析得到的 CLI 绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param probeOpts - CLI 探测依赖
 * @returns 满足合法可执行 `step` CLI 证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveStepCodeCliExecutable(
  resolvedPath: string,
  activePlatform: NodeJS.Platform,
  probeOpts: StepCodeDetectProbeOptions,
): Promise<boolean> {
  const trimmed = resolvedPath.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  try {
    await fs.lstat(normalized);
  } catch (error) {
    if (isNotFoundError(error) && probeOpts.customResolveExecutableInjected) {
      return true;
    }
    return false;
  }

  try {
    await fs.realpath(normalized);
  } catch {
    return false;
  }

  let targetStat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    targetStat = await fs.stat(normalized);
  } catch {
    return false;
  }
  if (!targetStat.isFile() || targetStat.size === 0) {
    return false;
  }
  if (activePlatform !== "win32") {
    if ((targetStat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
      return false;
    }
    try {
      await fs.access(normalized, fsConstants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 解析探测阶段使用的 StepCode `agentDir`：
 * - 指定 `rootOverride` 时统一使用 `<resolvedRoot>/agent`；
 * - 未指定 `rootOverride` 时沿用权威 `$STEP_CODING_AGENT_DIR` → `$STEPCODE_CONFIG_DIR` → `~/.stepcode` 口径。
 *
 * @param resolvedRoot - 已规范化的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param pathApi - 平台对应的 path 实现
 * @param inspectOpts - 目录与文件探测依赖
 * @param rootOverride - 可选的用户显式自定义根目录
 * @returns 对应的 `agentDir` 路径
 * @throws {never} 本函数不主动抛出异常
 */
function resolveDetectionAgentDir(
  resolvedRoot: string,
  activePlatform: NodeJS.Platform,
  pathApi: path.PlatformPath,
  inspectOpts: StepCodeDetectInspectOptions,
  rootOverride?: string,
): string {
  if (rootOverride?.trim()) {
    return pathApi.join(resolvedRoot, "agent");
  }
  const homeDir = resolveDetectionHomeDir(activePlatform);
  if (inspectOpts.customPathExistsInjected) {
    const resolvedEnv = resolveStepCodePathsWithGuard({
      targetPlatform: activePlatform,
      environment: process.env,
      homeDir,
    });
    if (resolvedEnv.source === "step-coding-agent-dir") {
      return resolvedEnv.agentDir;
    }
    return pathApi.join(resolvedRoot, "agent");
  }
  return resolveStepCodeAgentDir({
    targetPlatform: activePlatform,
    environment: process.env,
    homeDir,
  });
}

/**
 * 精准探测 StepCode（`step` CLI）安装状态，防止空目录、`logs`/`cache`/`.DS_Store`、
 * 软链、非法环境变量、路径穿越与 `0644`/空文件误报：
 * 1. 若配置根目录及祖先无不安全符号链接，且存在非软链常规 `config.toml` 或 `models.json`，判 `installed`；
 * 2. 若 `agentDir`（`$STEP_CODING_AGENT_DIR` 或 `<configDir>/agent`）为非软链真实目录且祖先无不安全符号链接，
 *    且存在非软链常规 `AGENTS.md` 或 `AGENTS.override.md`，判 `installed`；
 * 3. 仅当以上均不满足但 PATH 解析到真实非空、具可执行权限的 `step` CLI（兼容 Homebrew/`npm -g` 软链）
 *    时判 `cli-only`；其余返回 `not-installed`。
 *
 * @param platform - StepCode 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 目录与文件探测依赖
 * @param probeOpts - CLI 解析依赖
 * @param rootOverride - 可选的用户显式自定义根目录
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectStepCodeInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: StepCodeDetectInspectOptions,
  probeOpts: StepCodeDetectProbeOptions,
  rootOverride?: string,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  let pathApi: path.PlatformPath = path;
  let resolvedRoot = path.resolve(rootDir);
  if (inspectOpts.customPathExistsInjected && activePlatform === "win32") {
    pathApi = path.win32;
    resolvedRoot = path.win32.normalize(rootDir);
  }
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);

  if (rootSafe) {
    for (const fileName of STEPCODE_ROOT_CONFIG_FILES) {
      const candidatePath = pathApi.join(resolvedRoot, fileName);
      if (await isSubstantiveRegularFile(candidatePath, inspectOpts)) {
        return "installed";
      }
    }
  }

  const agentDir = resolveDetectionAgentDir(
    resolvedRoot,
    activePlatform,
    pathApi,
    inspectOpts,
    rootOverride,
  );
  let agentDirSafe = inspectOpts.customPathExistsInjected;
  if (!agentDirSafe) {
    const resolvedAgentDir = path.resolve(agentDir);
    if (!hasUnsafeEnvironmentRootSymlink(resolvedAgentDir)) {
      try {
        const agentStat = await fs.lstat(resolvedAgentDir);
        agentDirSafe = !agentStat.isSymbolicLink() && agentStat.isDirectory();
      } catch {
        agentDirSafe = false;
      }
    }
  }
  if (agentDirSafe) {
    for (const fileName of STEPCODE_AGENT_RULE_FILES) {
      const candidatePath = pathApi.join(agentDir, fileName);
      if (await isSubstantiveRegularFile(candidatePath, inspectOpts)) {
        return "installed";
      }
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    const resolvedBinary = await probeOpts.resolveExecutable(candidate);
    if (
      resolvedBinary &&
      (await isSubstantiveStepCodeCliExecutable(
        resolvedBinary,
        activePlatform,
        probeOpts,
      ))
    ) {
      return "cli-only";
    }
  }

  return "not-installed";
}
