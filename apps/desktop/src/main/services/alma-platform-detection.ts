import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "@prompthub/core/platform-paths";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

import {
  hasSubstantiveLegacySkillsDirectory,
  readMacBundleIdentifier,
  type AgentDirectoryEntry,
} from "./agent-platform-detection-helpers";

/** Alma 内置平台唯一标识。 */
export const ALMA_PLATFORM_ID = "alma";

const ALMA_CONFIG_FILES = ["mcp.json", "USER.md"] as const;
const ALMA_DATA_DB_FILE = "chat_threads.db";
const ALMA_MAC_INFO_PLIST_RELATIVE = path.join("Contents", "Info.plist");
const POSIX_EXECUTABLE_MODE_MASK = 0o111;
const ALMA_MAC_DATA_RELATIVE = path.join("Library", "Application Support", "alma");
const ALMA_LINUX_DEFAULT_DATA_RELATIVE = path.join(".local", "share", "alma");
const ALMA_LINUX_DEFAULT_CONFIG_RELATIVE = path.join(".config", "alma");

/** Alma 探测所需的目录与文件检查依赖。 */
export interface AlmaDetectInspectOptions {
  pathExists: (candidate: string) => Promise<boolean>;
  customPathExistsInjected: boolean;
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>;
}

/** Alma 探测所需的 Bundle 读取与 CLI 可执行文件解析依赖。 */
export interface AlmaDetectProbeOptions {
  readFile?: (candidate: string) => Promise<string>;
  readFileBuffer?: (candidate: string) => Promise<Buffer>;
  parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  resolveExecutable: (candidate: string) => Promise<string | null>;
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
  inspectOpts: AlmaDetectInspectOptions,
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
 * 核验 macOS `.app` 应用包路径在真实文件系统上为非符号链接目录，且其 `Contents/Info.plist`
 * 同样为非符号链接常规文件，防止软链伪造 `.app` 触发 `installed` 误报。
 *
 * @param appPath - macOS `.app` 路径
 * @param inspectOpts - 路径探测依赖
 * @returns 满足真实 `.app` 目录证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveMacAppBundle(
  appPath: string,
  inspectOpts: AlmaDetectInspectOptions,
): Promise<boolean> {
  if (inspectOpts.customPathExistsInjected) {
    return true;
  }
  const resolved = path.resolve(appPath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    return false;
  }
  try {
    const appStat = await fs.lstat(resolved);
    if (appStat.isSymbolicLink() || !appStat.isDirectory()) {
      return false;
    }
    const plistPath = path.join(resolved, ALMA_MAC_INFO_PLIST_RELATIVE);
    if (hasUnsafeEnvironmentRootSymlink(plistPath)) {
      return false;
    }
    const plistStat = await fs.lstat(plistPath);
    return !plistStat.isSymbolicLink() && plistStat.isFile();
  } catch {
    return false;
  }
}

/**
 * 核验启动路径指向的二进制文件为非符号链接、非空常规文件；
 * 在 Linux/macOS 上同时校验文件具备可执行权限位与 `X_OK` 访问权限，防止 `0644` 不可执行空文件误判为 `installed`。
 *
 * @param candidatePath - 启动可执行文件绝对路径
 * @param activePlatform - 目标操作系统平台
 * @param inspectOpts - 路径探测依赖
 * @returns 满足实质可执行文件证据时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function isSubstantiveExecutableFile(
  candidatePath: string,
  activePlatform: NodeJS.Platform,
  inspectOpts: AlmaDetectInspectOptions,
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
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      return false;
    }
    if (activePlatform !== "win32") {
      if ((stat.mode & POSIX_EXECUTABLE_MODE_MASK) === 0) {
        return false;
      }
      await fs.access(resolved, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 汇总当前操作系统上 Alma 运行时数据目录中可能存放 `chat_threads.db` 的候选路径
 * （对齐 Magpie `internal/agent/alma.go:almaDir`：macOS `~/Library/Application Support/alma`、
 * Windows `%APPDATA%\alma`、Linux `$XDG_CONFIG_HOME/alma` / `$ALMA_DATA_DIR` / `$XDG_DATA_HOME/alma` / `~/.local/share/alma`）。
 *
 * @param homeDir - 当前用户主目录
 * @param activePlatform - 目标操作系统平台
 * @returns 候选 `chat_threads.db` 绝对路径列表
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAlmaDataDatabaseCandidates(
  homeDir: string,
  activePlatform: NodeJS.Platform,
): string[] {
  if (activePlatform === "darwin") {
    return [path.join(homeDir, ALMA_MAC_DATA_RELATIVE, ALMA_DATA_DB_FILE)];
  }
  if (activePlatform === "win32") {
    const appData =
      process.env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    return [path.join(appData, "alma", ALMA_DATA_DB_FILE)];
  }
  const candidates: string[] = [];
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    candidates.push(path.join(xdgConfigHome, "alma", ALMA_DATA_DB_FILE));
  } else {
    candidates.push(
      path.join(homeDir, ALMA_LINUX_DEFAULT_CONFIG_RELATIVE, ALMA_DATA_DB_FILE),
    );
  }
  const almaDataDir = process.env.ALMA_DATA_DIR?.trim();
  if (almaDataDir) {
    candidates.push(path.join(almaDataDir, ALMA_DATA_DB_FILE));
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (xdgDataHome) {
    candidates.push(path.join(xdgDataHome, "alma", ALMA_DATA_DB_FILE));
  } else {
    candidates.push(
      path.join(homeDir, ALMA_LINUX_DEFAULT_DATA_RELATIVE, ALMA_DATA_DB_FILE),
    );
  }
  return candidates;
}

/**
 * 精准探测 Alma 安装状态，防止空配置目录、卸载残留缓存目录与符号链接误报：
 * 1. macOS 核验 `/Applications/Alma.app` 或 `~/Applications/Alma.app` 的 `Info.plist` Bundle ID 为 `com.yetone.alma`；
 *    Windows/Linux 核验 `launchPaths` 声明的非软链可执行文件；
 * 2. 任一系统若 `~/.config/alma`（或用户显式覆盖的 `rootDir`）及祖先无符号链接，
 *    且存在非软链常规文件 `mcp.json` / `USER.md`，或非软链 `skills/` 包含至少一个实质 `SKILL.md` 子目录，判定为 `installed`；
 * 3. 若桌面/无头运行数据目录存在非软链常规文件 `chat_threads.db`，判定为 `installed`（拒绝空目录/残留日志目录误报）；
 * 4. 仅在 Linux 上若以上均不满足但 PATH 可解析 `alma-server`，判定为 `cli-only`；其余返回 `not-installed`。
 *
 * @param platform - Alma 平台定义
 * @param rootDir - 解析后的资产根目录（默认 `~/.config/alma`）
 * @param activePlatform - 目标操作系统平台
 * @param osKey - 规范化 OS 键
 * @param inspectOpts - 路径与目录探测依赖
 * @param probeOpts - Bundle 读取与 CLI 解析依赖
 * @returns 分层安装态（`installed` / `cli-only` / `not-installed`）
 * @throws {never} 本函数不主动抛出异常
 */
export async function detectAlmaInstallState(
  platform: SkillPlatform,
  rootDir: string,
  activePlatform: NodeJS.Platform,
  osKey: "darwin" | "win32" | "linux",
  inspectOpts: AlmaDetectInspectOptions,
  probeOpts: AlmaDetectProbeOptions,
): Promise<AgentPlatformDetectionRecord["installState"]> {
  const homeDir = os.homedir();

  if (activePlatform === "darwin" && platform.macBundleId) {
    const appPaths = (platform.launchPaths?.darwin ?? []).map((candidate) =>
      candidate.replace(/^~(?=$|[\\/])/, homeDir),
    );
    for (const appPath of appPaths) {
      if (!(await isSubstantiveMacAppBundle(appPath, inspectOpts))) {
        continue;
      }
      const bundleId = await readMacBundleIdentifier(
        appPath,
        inspectOpts.pathExists,
        {
          readFile: probeOpts.readFile,
          readFileBuffer: probeOpts.readFileBuffer,
          parseBinaryPlist: probeOpts.parseBinaryPlist,
        },
      );
      if (bundleId === platform.macBundleId) {
        return "installed";
      }
    }
  } else {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      path.join(homeDir, "AppData", "Local");
    for (const candidate of platform.launchPaths?.[osKey] ?? []) {
      const expanded = candidate
        .replace(/^~(?=$|[\\/])/, homeDir)
        .replace(/%LOCALAPPDATA%/gi, localAppData)
        .replace(/%USERPROFILE%/gi, homeDir);
      if (
        await isSubstantiveExecutableFile(
          expanded,
          activePlatform,
          inspectOpts,
        )
      ) {
        return "installed";
      }
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const rootSafe =
    inspectOpts.customPathExistsInjected ||
    !hasUnsafeEnvironmentRootSymlink(resolvedRoot);
  if (rootSafe) {
    for (const fileName of ALMA_CONFIG_FILES) {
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

  for (const dbCandidate of resolveAlmaDataDatabaseCandidates(
    homeDir,
    activePlatform,
  )) {
    if (await isSubstantiveRegularFile(dbCandidate, inspectOpts)) {
      return "installed";
    }
  }

  if (activePlatform === "linux") {
    for (const candidate of platform.cli?.executableCandidates ?? []) {
      if (await probeOpts.resolveExecutable(candidate)) {
        return "cli-only";
      }
    }
  }

  return "not-installed";
}
