import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  getDefaultPlatformGlobalRulePath,
  hasUnsafeEnvironmentRootSymlink,
} from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import {
  hasSubstantiveLegacySkillsDirectory,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

/** Charmbracelet Crush 内置平台唯一标识。 */
export const CRUSH_PLATFORM_ID = "crush";

const CRUSH_CONFIG_FILES = ["crush.json", "CRUSH.md"] as const;
const CRUSH_DATA_JSON_FILE = "crush.json";
const CRUSH_POSIX_DEFAULT_DATA_RELATIVE = path.join(".local", "share", "crush");
const POSIX_EXECUTABLE_MODE_MASK = 0o111;

/** Crush 探测所需的目录与文件检查依赖。 */
export interface CrushDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** Crush 探测所需的 CLI 可执行文件解析依赖。 */
export interface CrushDetectProbeOptions {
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
 * 核验候选文件在磁盘上是否为真实存在的非符号链接常规文件（且其祖先无不安全符号链接）。
 *
 * @param candidatePath - 文件绝对路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实常规文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveRegularFile(
  candidatePath: string,
  inspectOpts: CrushDetectInspectOptions,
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
 * 核验解析到的 `crush` CLI 可执行文件满足安全实体要求：
 * - 真实磁盘上存在时严格校验其为非符号链接、非空常规文件，且 POSIX 下具备可执行权限位（`0o111`）与 `X_OK`；
 * - 拒绝软链、零字节空文件与 `0644` 不可执行文件误判为 `cli-only`。
 *
 * @param resolvedPath - 解析得到的 CLI 绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param probeOpts - CLI 探测依赖
 * @returns 满足合法可执行文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveCliExecutable(
  resolvedPath: string,
  activePlatform: NodeJS.Platform,
  probeOpts: CrushDetectProbeOptions,
): Promise<boolean> {
  const trimmed = resolvedPath.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const normalized = path.resolve(trimmed);
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(normalized);
  } catch (error) {
    if (isNotFoundError(error) && probeOpts.customResolveExecutableInjected) {
      return true;
    }
    return false;
  }
  if (hasUnsafeEnvironmentRootSymlink(normalized)) {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
    return false;
  }
  if (activePlatform !== "win32") {
    if ((stat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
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
 * 汇总 POSIX 上 Crush 运行时数据文件（`$XDG_DATA_HOME/crush/crush.json` 或 `~/.local/share/crush/crush.json`）候选路径。
 *
 * @param homeDir - 当前用户主目录
 * @param activePlatform - 目标操作系统平台
 * @returns 数据文件绝对路径列表
 * @throws {never} 本函数不主动抛出异常
 */
function resolveCrushPosixDataFileCandidates(
  homeDir: string,
  activePlatform: NodeJS.Platform,
): string[] {
  if (activePlatform === "win32") {
    return [];
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) {
    return [path.join(xdgDataHome, "crush", CRUSH_DATA_JSON_FILE)];
  }
  return [
    path.join(homeDir, CRUSH_POSIX_DEFAULT_DATA_RELATIVE, CRUSH_DATA_JSON_FILE),
  ];
}

/**
 * 精准探测 Charmbracelet Crush 安装状态，防止空目录、仅缓存/日志、`.DS_Store`、软链与不可执行文件误报：
 * 1. 若配置根目录（macOS/Linux `$XDG_CONFIG_HOME/crush` 默认 `~/.config/crush`，Windows `%LOCALAPPDATA%\crush`，
 *    或用户显式覆盖的 `rootDir`）无符号链接且存在非软链常规 `crush.json` / `CRUSH.md` 或含实质 `SKILL.md` 的非软链 `skills/`，判 `installed`；
 * 2. 若平台拆分规则路径（如 Windows `$XDG_CONFIG_HOME/crush/CRUSH.md` / `%USERPROFILE%\.config\crush\CRUSH.md`）
 *    或 POSIX 数据目录 `$XDG_DATA_HOME/crush/crush.json` 存在非软链常规文件，判 `installed`；
 * 3. 仅当以上均不满足但 PATH 解析到合法的非软链、非空、具可执行权限的 `crush` CLI 时判 `cli-only`；其余返回 `not-installed`。
 *
 * @param platform - Crush 平台定义
 * @param rootDir - 解析后的配置根目录
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - CLI 解析依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectCrushInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: CrushDetectInspectOptions,
  probeOpts: CrushDetectProbeOptions,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = os.homedir();
  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);

  if (rootSafe) {
    for (const fileName of CRUSH_CONFIG_FILES) {
      const candidatePath = path.join(resolvedRoot, fileName);
      if (await isSubstantiveRegularFile(candidatePath, inspectOpts)) {
        return "installed";
      }
    }

    const skillsDir = path.join(resolvedRoot, platform.skillsRelativePath);
    let skillsDirSafe = inspectOpts.customPathExistsInjected;
    if (!skillsDirSafe) {
      try {
        const skillsStat = await fs.lstat(skillsDir);
        skillsDirSafe = !skillsStat.isSymbolicLink() && skillsStat.isDirectory();
      } catch {
        skillsDirSafe = false;
      }
    }
    if (
      skillsDirSafe &&
      (await hasSubstantiveLegacySkillsDirectory(skillsDir, inspectOpts))
    ) {
      return "installed";
    }
  }

  const splitRulePath = getDefaultPlatformGlobalRulePath(
    platform,
    activePlatform,
    process.env,
    homeDir,
  );
  if (
    splitRulePath &&
    path.resolve(splitRulePath) !== path.join(resolvedRoot, "CRUSH.md")
  ) {
    if (await isSubstantiveRegularFile(splitRulePath, inspectOpts)) {
      return "installed";
    }
  }

  for (const dataCandidate of resolveCrushPosixDataFileCandidates(
    homeDir,
    activePlatform,
  )) {
    if (await isSubstantiveRegularFile(dataCandidate, inspectOpts)) {
      return "installed";
    }
  }

  for (const candidate of platform.cli?.executableCandidates ?? []) {
    const resolvedBinary = await probeOpts.resolveExecutable(candidate);
    if (
      resolvedBinary &&
      (await isSubstantiveCliExecutable(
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
