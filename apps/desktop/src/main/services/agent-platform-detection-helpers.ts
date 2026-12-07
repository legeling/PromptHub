import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

const execFileAsync = promisify(execFile);
const PLIST_COMMAND_TIMEOUT_MS = 2_000;
const PLIST_COMMAND_MAX_BUFFER_BYTES = 512 * 1024;
const CLI_IDENTITY_TIMEOUT_MS = 1_500;
const CLI_IDENTITY_MAX_BUFFER_BYTES = 256 * 1024;

const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const MAC_BUNDLE_ID_PATTERN =
  /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/i;

const LEFTOVER_DIR_NAMES = new Set([
  "skills",
  "logs",
  "log",
  "debug",
  "diagnostics",
  "cache",
  "tmp",
  "temp",
]);

const IGNORED_META_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const DSH_IMPOSTER_PATH_PATTERNS = [
  /\/cellar\/dsh\//i,
  /dancer/i,
  /^\/usr\/bin\/dsh$/i,
];

const DSH_GENUINE_PATH_PATTERNS = [
  /@deepseek-ai\/dsh/i,
  /deepseek-harness/i,
  /\/dsh-cli\b/i,
];

const DSH_IMPOSTER_OUTPUT_PATTERN =
  /dancer|distributed\s+shell|junichi\s+uekawa/i;
const DSH_GENUINE_OUTPUT_PATTERN =
  /deepseek|harness|\bdsh\b|\b\d+\.\d+\.\d+\b/i;

/** 目录项摘要，用于过滤仅含卸载残留子目录或系统元数据文件的空壳目录。 */
export interface AgentDirectoryEntry {
  name: string;
  isDirectory: boolean;
}

/** 外部可执行程序探针输出。 */
export interface ExecutableProbeOutput {
  stdout: string;
  stderr: string;
}

/**
 * 判断路径在真实文件系统中是否存在。
 *
 * @param candidate - 待检查绝对路径
 * @returns 是否真实存在
 * @throws {never} 本函数不主动抛出异常
 */
async function realPathExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * 从 XML plist 文本中先剔除所有 XML 注释，再精确提取 `CFBundleIdentifier`。
 *
 * @param xmlContent - XML plist 字符串
 * @returns 提取到的 Bundle ID；未命中时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function extractXmlBundleIdentifier(xmlContent: string): string | null {
  const withoutComments = xmlContent.replace(XML_COMMENT_PATTERN, "");
  const match = MAC_BUNDLE_ID_PATTERN.exec(withoutComments);
  if (!match) {
    return null;
  }
  const bundleId = match[1].trim();
  if (bundleId.length === 0) {
    return null;
  }
  return bundleId;
}

/**
 * 在 macOS 上解析二进制 `Info.plist` 的 `CFBundleIdentifier`：
 * 优先调用 `/usr/bin/plutil -convert json -o -`，失败时回退 `/usr/libexec/PlistBuddy`。
 *
 * @param plistPath - `Info.plist` 绝对路径
 * @returns 提取到的 `CFBundleIdentifier`；解析失败时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export async function defaultParseBinaryPlistBundleId(
  plistPath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "CFBundleIdentifier" in parsed &&
      typeof parsed.CFBundleIdentifier === "string"
    ) {
      const bundleId = parsed.CFBundleIdentifier.trim();
      if (bundleId.length > 0) {
        return bundleId;
      }
    }
  } catch {
    // 回退至 PlistBuddy
  }
  try {
    const { stdout } = await execFileAsync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const bundleId = stdout.trim();
    if (bundleId.length > 0) {
      return bundleId;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 从 macOS `.app` 包的 `Contents/Info.plist` 中提取 `CFBundleIdentifier`，
 * 同时兼容二进制 plist（`bplist` 头）与 XML plist。
 *
 * @param appBundlePath - `.app` 包路径
 * @param pathExists - 路径存在性检测函数
 * @param options - 可选的文件读取与二进制 plist 解析依赖
 * @returns 提取到的 `CFBundleIdentifier`；缺失或无法解析时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export async function readMacBundleIdentifier(
  appBundlePath: string,
  pathExists: (candidate: string) => Promise<boolean>,
  options: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  },
): Promise<string | null> {
  const plistPath = path.join(appBundlePath, "Contents", "Info.plist");
  if (!(await pathExists(plistPath))) {
    return null;
  }
  try {
    if (options.readFile && !options.readFileBuffer) {
      const content = await options.readFile(plistPath);
      if (content.startsWith("bplist")) {
        return options.parseBinaryPlist(plistPath);
      }
      return extractXmlBundleIdentifier(content);
    }
    const readBuffer =
      options.readFileBuffer ?? ((candidate: string) => fs.readFile(candidate));
    const raw = await readBuffer(plistPath);
    if (raw.subarray(0, 6).toString("ascii") === "bplist") {
      return options.parseBinaryPlist(plistPath);
    }
    return extractXmlBundleIdentifier(raw.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * 判断目录条目列表是否包含真实 Agent 运行时或配置文件（过滤空目录、纯系统元数据文件、
 * 以及仅剩 `skills/`、`logs/`、`cache/` 等卸载残留子目录的空壳根目录）。
 *
 * @param entries - 目录直接子项列表
 * @returns 是否具备实质性安装证据
 * @throws {never} 本函数不主动抛出异常
 */
export function hasSubstantiveEntries(entries: AgentDirectoryEntry[]): boolean {
  const meaningful: AgentDirectoryEntry[] = [];
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (IGNORED_META_FILES.has(lower)) {
      continue;
    }
    meaningful.push(entry);
  }
  if (meaningful.length === 0) {
    return false;
  }
  for (const entry of meaningful) {
    if (!entry.isDirectory) {
      return true;
    }
    if (!LEFTOVER_DIR_NAMES.has(entry.name.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * 检查 Agent 根目录是否真实存在且具有实质性内容（拒绝普通文件、空目录与仅含 `skills/`/`logs/`/`cache/` 残留的目录）。
 *
 * @param dirPath - 平台根目录绝对路径
 * @param options - 路径存在性与目录读取依赖
 * @returns 目录是否构成有效安装证据
 * @throws {never} 本函数不主动抛出异常
 */
export async function hasSubstantiveAgentDirectory(
  dirPath: string,
  options: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<boolean> {
  if (!(await options.pathExists(dirPath))) {
    return false;
  }
  if (options.listDirectoryEntries) {
    const entries = await options.listDirectoryEntries(dirPath);
    if (entries === null) {
      return false;
    }
    return hasSubstantiveEntries(entries);
  }
  const existsOnDisk = await realPathExists(dirPath);
  if (!existsOnDisk) {
    return options.customPathExistsInjected;
  }
  try {
    const stat = await fs.stat(dirPath);
    if (!stat.isDirectory()) {
      return false;
    }
    const rawEntries = await fs.readdir(dirPath, { withFileTypes: true });
    const entries: AgentDirectoryEntry[] = rawEntries.map((item) => ({
      name: item.name,
      isDirectory: item.isDirectory(),
    }));
    return hasSubstantiveEntries(entries);
  } catch {
    return false;
  }
}

/**
 * 运行可执行文件 `--version` 探针，带短超时并兼容非零退出码下的 stderr 输出。
 *
 * @param executablePath - 可执行文件路径
 * @param args - 参数列表
 * @returns 标准输出与标准错误输出
 * @throws {never} 执行失败时返回空字符串
 */
async function defaultRunExecutableProbe(
  executablePath: string,
  args: string[],
): Promise<ExecutableProbeOutput> {
  try {
    const result = await execFileAsync(executablePath, args, {
      timeout: CLI_IDENTITY_TIMEOUT_MS,
      maxBuffer: CLI_IDENTITY_MAX_BUFFER_BYTES,
      windowsHide: true,
    });
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
    };
  } catch (error) {
    if (error && typeof error === "object") {
      const record = error as { stdout?: unknown; stderr?: unknown };
      return {
        stdout: String(record.stdout ?? ""),
        stderr: String(record.stderr ?? ""),
      };
    }
    return { stdout: "", stderr: "" };
  }
}

/**
 * 校验 PATH 上解析到的 `dsh` 二进制是否真正属于 DeepSeek Harness，
 * 防止 Unix 同名工具 Dancer's Shell (`dsh`) 造成误报。
 *
 * @param executablePath - `resolveExecutable("dsh")` 返回的路径
 * @param options - 可选身份校验与进程执行注入
 * @returns 是否确认为 DeepSeek Harness CLI
 * @throws {never} 本函数不主动抛出异常
 */
export async function verifyDshExecutableIdentity(
  executablePath: string,
  options: {
    customResolverInjected: boolean;
    runExecutable?: (
      executable: string,
      args: string[],
    ) => Promise<ExecutableProbeOutput>;
    verifyExecutableIdentity?: (
      platformId: string,
      executable: string,
    ) => Promise<boolean>;
  },
): Promise<boolean> {
  if (options.verifyExecutableIdentity) {
    return options.verifyExecutableIdentity("deepseek-harness", executablePath);
  }

  let resolvedPath = executablePath;
  try {
    resolvedPath = await fs.realpath(executablePath);
  } catch {
    resolvedPath = executablePath;
  }
  const normalizedCandidates = [
    executablePath.replace(/\\/g, "/"),
    resolvedPath.replace(/\\/g, "/"),
  ];

  for (const candidate of normalizedCandidates) {
    if (DSH_IMPOSTER_PATH_PATTERNS.some((pattern) => pattern.test(candidate))) {
      return false;
    }
  }
  for (const candidate of normalizedCandidates) {
    if (DSH_GENUINE_PATH_PATTERNS.some((pattern) => pattern.test(candidate))) {
      return true;
    }
  }

  const binaryExistsOnDisk = await realPathExists(executablePath);
  if (options.runExecutable || binaryExistsOnDisk) {
    const runner = options.runExecutable ?? defaultRunExecutableProbe;
    const output = await runner(executablePath, ["--version"]);
    const combined = `${output.stdout}\n${output.stderr}`.trim();
    if (DSH_IMPOSTER_OUTPUT_PATTERN.test(combined)) {
      return false;
    }
    return DSH_GENUINE_OUTPUT_PATTERN.test(combined);
  }

  return options.customResolverInjected;
}

/**
 * 为平台列表挂载解析后的本地根目录及可选的分层探测状态，供 IPC 投影到渲染层。
 *
 * @param platforms - 受支持的平台列表
 * @param resolveRootDir - 平台根目录解析函数
 * @param states - 可选的平台分层探测结果映射
 * @returns 挂载完运行时路径与探测态的平台数组
 * @throws {never} 本函数不主动抛出异常
 */
export function attachPlatformDetectionStates(
  platforms: SkillPlatform[],
  resolveRootDir: (platform: SkillPlatform) => string,
  states?: Record<string, AgentPlatformDetectionRecord>,
): SkillPlatform[] {
  return platforms.map((platform) => {
    const base: SkillPlatform = {
      ...platform,
      resolvedRootPath: resolveRootDir(platform),
    };
    const record = states?.[platform.id];
    if (!record) {
      return base;
    }
    return {
      ...base,
      detectedInstallState: record.installState,
      rootDirExists: record.rootDirExists,
    };
  });
}
