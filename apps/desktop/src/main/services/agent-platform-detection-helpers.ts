import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { collectSkillDirsStrict } from "@prompthub/core/skills/directory-discovery";
import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { AgentPlatformDetectionRecord } from "@prompthub/shared/types";

export {
  defaultParseBinaryPlistBundleId,
  extractXmlBundleIdentifier,
  readMacBundleIdentifier,
} from "./mac-bundle-identifier";

const execFileAsync = promisify(execFile);
const CLI_IDENTITY_TIMEOUT_MS = 1_500;
const CLI_IDENTITY_MAX_BUFFER_BYTES = 256 * 1024;

const LEFTOVER_DIR_NAMES = new Set([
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
  /deepseek|@deepseek-ai\/dsh|deepseek-harness|\bdsh\b/i;

const GOOSE_IMPOSTER_PATH_PATTERNS = [
  /pressly\/goose/i,
  /\/go\/bin\/goose(?:\.exe)?$/i,
  /\/gopath\/bin\/goose(?:\.exe)?$/i,
];
const GOOSE_IMPOSTER_OUTPUT_PATTERN =
  /pressly|dbstring|driver\s+dbstring|migration|migrate|postgres|sqlite3|mysql|clickhouse|sql\s+migration|goose\s+version:\s*v?\d/i;
const GOOSE_GENUINE_VERSION_PATTERN = /\bgoose\s+\d+\.\d+(?:\.\d+)?/i;
const GOOSE_GENUINE_HELP_PATTERN =
  /\b(session|configure|recipe|bench|schedule|extension|mcp)\b|block|ai\s+agent|aaif-goose/i;
const GO_BUILDINFO_MAGIC = Buffer.from("\xff Go buildinf:", "latin1");
const GO_PRESSLY_MARKER = Buffer.from("pressly/goose", "latin1");
const BINARY_MAGIC_SCAN_LIMIT_BYTES = 512 * 1024;

/** 目录项摘要，用于区分真实配置/有效 Skill 与空壳卸载残留目录。 */
export interface AgentDirectoryEntry {
  name: string;
  isDirectory: boolean;
}

/** 根目录双维度检查结果：区分“目录确实存在于磁盘”与“包含实质安装证据”。 */
export interface AgentRootDirectoryInspection {
  existsAsDirectory: boolean;
  isSubstantive: boolean;
}

/** 外部可执行程序探针输出（含退出码以拦截非零退出与超时）。 */
export interface ExecutableProbeOutput {
  stdout: string;
  stderr: string;
  exitCode?: number | null;
}

/**
 * 判断路径在真实文件系统中是否存在（含断裂软链的符号链接入口检查）。
 *
 * @param candidate - 待检查绝对路径
 * @returns 路径项是否存在于文件系统
 * @throws {never} 本函数不主动抛出异常
 */
async function realPathExists(candidate: string): Promise<boolean> {
  try {
    await fs.lstat(candidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * 过滤系统元数据文件（`.DS_Store`、`Thumbs.db`、`desktop.ini`）。
 *
 * @param entries - 原始目录条目数组
 * @returns 剔除系统元数据文件后的条目列表
 * @throws {never} 本函数不主动抛出异常
 */
function filterMetaEntries(
  entries: AgentDirectoryEntry[],
): AgentDirectoryEntry[] {
  return entries.filter(
    (entry) => !IGNORED_META_FILES.has(entry.name.toLowerCase()),
  );
}

/**
 * 检查 `skills/` 子目录内是否包含已安装的有效 Skill（任意非系统元数据子项）。
 *
 * @param skillsDirPath - `skills/` 子目录绝对路径
 * @param listDirectoryEntries - 可选测试注入的目录读取函数
 * @returns `skills/` 是否非空
 * @throws {never} 本函数不主动抛出异常
 */
async function hasNonEmptySkillsSubdir(
  skillsDirPath: string,
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>,
): Promise<boolean> {
  if (listDirectoryEntries) {
    const subEntries = await listDirectoryEntries(skillsDirPath);
    if (!subEntries) {
      return false;
    }
    return filterMetaEntries(subEntries).length > 0;
  }
  try {
    const rawEntries = await fs.readdir(skillsDirPath, { withFileTypes: true });
    const mapped: AgentDirectoryEntry[] = rawEntries.map((item) => ({
      name: item.name,
      isDirectory: item.isDirectory(),
    }));
    return filterMetaEntries(mapped).length > 0;
  } catch {
    return false;
  }
}

/**
 * 评估直接子项列表是否构成实质性 Agent 目录：
 * 跳过空目录、`logs`/`cache`/`tmp` 等残留目录与**空的** `skills/` 目录；
 * 若 `skills/` 内已装有真实 Skill，则认可为实质目录。
 *
 * @param dirPath - 根目录绝对路径
 * @param entries - 根目录直接子项
 * @param listDirectoryEntries - 可选目录读取注入
 * @returns 是否具备实质性安装证据
 * @throws {never} 本函数不主动抛出异常
 */
async function evaluateSubstantiveEntries(
  dirPath: string,
  entries: AgentDirectoryEntry[],
  listDirectoryEntries?: (
    candidate: string,
  ) => Promise<AgentDirectoryEntry[] | null>,
): Promise<boolean> {
  const meaningful = filterMetaEntries(entries);
  if (meaningful.length === 0) {
    return false;
  }
  for (const entry of meaningful) {
    if (!entry.isDirectory) {
      return true;
    }
    const lower = entry.name.toLowerCase();
    if (lower === "skills") {
      if (
        await hasNonEmptySkillsSubdir(
          path.join(dirPath, entry.name),
          listDirectoryEntries,
        )
      ) {
        return true;
      }
      continue;
    }
    if (!LEFTOVER_DIR_NAMES.has(lower)) {
      return true;
    }
  }
  return false;
}

const SKILL_ENTRY_FILE_NAME = "SKILL.md";

/**
 * 判定历史只读兼容 Skills 目录（如 Kimi CLI 1.x `~/.kimi/skills`）是否包含至少一个可发现的实质技能：
 * 仅当目录下存在非符号链接子目录且其内部包含合法非符号链接 `SKILL.md` 文件（真实路径不逃逸扫描根）时返回 `true`；
 * 空目录、仅含散文件、空子目录、软链子目录、悬空子链接或软链 `SKILL.md` 均返回 `false`。
 *
 * @param skillsDirPath - 历史 Skills 目录绝对路径
 * @param options - 路径存在性与目录读取依赖
 * @returns 是否包含至少一个实质可发现技能
 * @throws {never} 本函数不主动抛出异常
 */
export async function hasSubstantiveLegacySkillsDirectory(
  skillsDirPath: string,
  options: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<boolean> {
  if (!(await options.pathExists(skillsDirPath))) {
    return false;
  }
  if (options.listDirectoryEntries) {
    const entries = await options.listDirectoryEntries(skillsDirPath);
    if (!entries) {
      return false;
    }
    const meaningful = filterMetaEntries(entries);
    for (const entry of meaningful) {
      if (!entry.isDirectory) {
        continue;
      }
      const childDir = path.join(skillsDirPath, entry.name);
      const childEntries = await options.listDirectoryEntries(childDir);
      if (childEntries) {
        if (
          childEntries.some(
            (child) =>
              !child.isDirectory && child.name === SKILL_ENTRY_FILE_NAME,
          )
        ) {
          return true;
        }
        continue;
      }
      if (await options.pathExists(path.join(childDir, SKILL_ENTRY_FILE_NAME))) {
        return true;
      }
    }
    return false;
  }
  try {
    const stat = await fs.lstat(skillsDirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    const normalizedRoot = path.resolve(skillsDirPath);
    const discoveredDirs = await collectSkillDirsStrict(normalizedRoot);
    return discoveredDirs.some((dir) => path.resolve(dir) !== normalizedRoot);
  } catch {
    return false;
  }
}

/**
 * 双维度检查 Agent 配置根目录：
 * - `existsAsDirectory`：诚实反映目录是否真实存在且为有效目录（经 `lstat`/`stat` 排除普通文件与断裂软链）；
 * - `isSubstantive`：是否具备实质安装证据（拒绝空目录、纯元数据、仅 `logs`/`cache` 或空 `skills/` 残留）。
 *
 * @param dirPath - 平台根目录绝对路径
 * @param options - 路径存在性与目录读取依赖
 * @returns 双维度目录检查结果
 * @throws {never} 本函数不主动抛出异常
 */
export async function inspectAgentRootDirectory(
  dirPath: string,
  options: {
    pathExists: (candidate: string) => Promise<boolean>;
    customPathExistsInjected: boolean;
    listDirectoryEntries?: (
      candidate: string,
    ) => Promise<AgentDirectoryEntry[] | null>;
  },
): Promise<AgentRootDirectoryInspection> {
  if (!(await options.pathExists(dirPath))) {
    return { existsAsDirectory: false, isSubstantive: false };
  }
  if (options.listDirectoryEntries) {
    const entries = await options.listDirectoryEntries(dirPath);
    if (entries === null) {
      return { existsAsDirectory: false, isSubstantive: false };
    }
    const isSubstantive = await evaluateSubstantiveEntries(
      dirPath,
      entries,
      options.listDirectoryEntries,
    );
    return { existsAsDirectory: true, isSubstantive };
  }
  const hasFsNode = await realPathExists(dirPath);
  if (!hasFsNode) {
    return {
      existsAsDirectory: options.customPathExistsInjected,
      isSubstantive: options.customPathExistsInjected,
    };
  }
  try {
    // fs.stat 跟随软链，断裂软链会抛 ENOENT，普通文件 isDirectory() 为 false
    const targetStat = await fs.stat(dirPath);
    if (!targetStat.isDirectory()) {
      return { existsAsDirectory: false, isSubstantive: false };
    }
    const rawEntries = await fs.readdir(dirPath, { withFileTypes: true });
    const entries: AgentDirectoryEntry[] = rawEntries.map((item) => ({
      name: item.name,
      isDirectory: item.isDirectory(),
    }));
    const isSubstantive = await evaluateSubstantiveEntries(dirPath, entries);
    return { existsAsDirectory: true, isSubstantive };
  } catch {
    return { existsAsDirectory: false, isSubstantive: false };
  }
}

/**
 * 检查 Agent 根目录是否构成实质性安装证据。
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
  const inspection = await inspectAgentRootDirectory(dirPath, options);
  return inspection.isSubstantive;
}

/**
 * 运行可执行文件 `--version` 探针，带短超时并显式返回退出码。
 *
 * @param executablePath - 可执行文件路径
 * @param args - 参数列表
 * @returns 标准输出、标准错误输出及退出码（超时或信号终止为 `null`）
 * @throws {never} 执行失败时返回非零或 `null` 退出码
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
      exitCode: 0,
    };
  } catch (error) {
    if (error && typeof error === "object") {
      const record = error as {
        stdout?: unknown;
        stderr?: unknown;
        code?: unknown;
      };
      let exitCode: number | null = null;
      if (typeof record.code === "number") {
        exitCode = record.code;
      }
      return {
        stdout: String(record.stdout ?? ""),
        stderr: String(record.stderr ?? ""),
        exitCode,
      };
    }
    return { stdout: "", stderr: "", exitCode: null };
  }
}

/**
 * 严格校验 PATH 上解析到的 `dsh` 二进制是否真正属于 DeepSeek Harness：
 * 仅当路径明确命中包特征，或 `--version` 退出码为 `0` 且输出含 DeepSeek Harness 品牌特征
 * （同时排除 Dancer's Shell）时才认可，拒绝任意无品牌版本号串与非零退出。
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
    if (output.exitCode !== undefined && output.exitCode !== 0) {
      return false;
    }
    const combined = `${output.stdout}\n${output.stderr}`.trim();
    if (DSH_IMPOSTER_OUTPUT_PATTERN.test(combined)) {
      return false;
    }
    return DSH_GENUINE_OUTPUT_PATTERN.test(combined);
  }

  return options.customResolverInjected;
}

/**
 * 读取可执行文件前 512 KB 检测 Go buildinfo 魔数或 `pressly/goose` 符号，
 * 快速排除 Go 编写的数据库迁移工具 `pressly/goose`（Block Goose CLI 为 Rust 编译产物）。
 *
 * @param executablePath - 待检可执行文件路径
 * @returns 命中 Go 编译特征或 `pressly/goose` 标记时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function hasGoOrPresslyBinarySignature(
  executablePath: string,
): Promise<boolean> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(executablePath, "r");
    const buffer = Buffer.allocUnsafe(BINARY_MAGIC_SCAN_LIMIT_BYTES);
    const { bytesRead } = await handle.read(
      buffer,
      0,
      BINARY_MAGIC_SCAN_LIMIT_BYTES,
      0,
    );
    const slice = buffer.subarray(0, bytesRead);
    return (
      slice.includes(GO_BUILDINFO_MAGIC) || slice.includes(GO_PRESSLY_MARKER)
    );
  } catch {
    return false;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

/**
 * 严格校验 PATH 上解析到的 `goose` 二进制是否真正属于 Block Goose（Rust AI Agent）：
 * 1. 排除 `$GOPATH/bin/goose`、`pressly/goose` 路径以及含 Go buildinfo 魔数的 Go 二进制；
 * 2. 通过 `--version` 与 `--help` 探针排除 `pressly/goose` 数据库迁移工具，仅认可 Block Goose 特征。
 *
 * @param executablePath - `resolveExecutable("goose")` 返回的路径
 * @param options - 可选身份校验与进程执行注入
 * @returns 是否确认为 Block Goose CLI
 * @throws {never} 本函数不主动抛出异常
 */
export async function verifyGooseExecutableIdentity(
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
    return options.verifyExecutableIdentity("goose", executablePath);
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
    if (
      GOOSE_IMPOSTER_PATH_PATTERNS.some((pattern) => pattern.test(candidate))
    ) {
      return false;
    }
  }

  const binaryExistsOnDisk = await realPathExists(executablePath);
  if (binaryExistsOnDisk && (await hasGoOrPresslyBinarySignature(resolvedPath))) {
    return false;
  }

  if (options.runExecutable || binaryExistsOnDisk) {
    const runner = options.runExecutable ?? defaultRunExecutableProbe;
    const versionOutput = await runner(executablePath, ["--version"]);
    if (versionOutput.exitCode !== undefined && versionOutput.exitCode !== 0) {
      return false;
    }
    const versionCombined =
      `${versionOutput.stdout}\n${versionOutput.stderr}`.trim();
    if (
      versionCombined.length === 0 ||
      GOOSE_IMPOSTER_OUTPUT_PATTERN.test(versionCombined)
    ) {
      return false;
    }

    const helpOutput = await runner(executablePath, ["--help"]);
    const helpCombined = `${helpOutput.stdout}\n${helpOutput.stderr}`.trim();
    if (helpCombined.length > 0) {
      if (GOOSE_IMPOSTER_OUTPUT_PATTERN.test(helpCombined)) {
        return false;
      }
      if (helpOutput.exitCode !== undefined && helpOutput.exitCode !== 0) {
        return false;
      }
      return GOOSE_GENUINE_HELP_PATTERN.test(helpCombined);
    }

    return GOOSE_GENUINE_VERSION_PATTERN.test(versionCombined);
  }

  return false;
}

/**
 * 从分层探测结果映射派生已探测到的平台 ID 列表（包含 `installed` 与 `cli-only`）。
 *
 * @param states - 按平台 ID 索引的分层探测结果映射
 * @returns 已探测平台 ID 数组
 * @throws {never} 本函数不主动抛出异常
 */
export function extractDetectedPlatformIds(
  states: Record<string, AgentPlatformDetectionRecord>,
): string[] {
  const installed: string[] = [];
  for (const [platformId, record] of Object.entries(states)) {
    if (record.installState !== "not-installed") {
      installed.push(platformId);
    }
  }
  return installed;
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

/**
 * 创建同轮并发单次探测共享器：当渲染层并发调用 `getSupportedPlatforms` 与 `detectPlatforms` 时，
 * 复用同一份在途 `detectInstalledPlatformStates()` Promise，避免重复扫描与状态漂移；
 * 完成后立即清空引用以保证下次刷新实时探测。
 *
 * @param loader - 底层分层探测执行器
 * @returns 单飞共享探测函数
 * @throws {Error} 底层探测抛出异常时原样传播给当次并发调用方
 */
export function createSingleFlightDetectionLoader(
  loader: () => Promise<Record<string, AgentPlatformDetectionRecord>>,
): () => Promise<Record<string, AgentPlatformDetectionRecord>> {
  let inFlight: Promise<Record<string, AgentPlatformDetectionRecord>> | null =
    null;
  return async (): Promise<Record<string, AgentPlatformDetectionRecord>> => {
    if (inFlight) {
      return inFlight;
    }
    const promise = loader().finally(() => {
      if (inFlight === promise) {
        inFlight = null;
      }
    });
    inFlight = promise;
    return promise;
  };
}

/**
 * 组合 IPC 平台读取与安装探测桥接器，确保并发 `getSupportedPlatforms` 与 `detectPlatforms`
 * 复用同一次 `detectInstalledPlatformStates()` 探测快照并派生一致结果。
 *
 * @param installer - 平台安装探测服务接口
 * @param resolveRootDir - 平台根目录解析函数
 * @returns 共享单飞快照的平台读取与探测方法
 * @throws {never} 本函数不主动抛出异常
 */
export function createPlatformDetectionBridge(
  installer: {
    getSupportedPlatforms: () => SkillPlatform[];
    detectInstalledPlatforms: () => Promise<string[]>;
    detectInstalledPlatformStates?: () => Promise<
      Record<string, AgentPlatformDetectionRecord>
    >;
  },
  resolveRootDir: (platform: SkillPlatform) => string,
): {
  getSupportedPlatforms: () => Promise<SkillPlatform[]>;
  detectInstalledPlatforms: () => Promise<string[]>;
} {
  const loadStates = createSingleFlightDetectionLoader(() => {
    if (typeof installer.detectInstalledPlatformStates !== "function") {
      return Promise.resolve({});
    }
    return installer.detectInstalledPlatformStates();
  });
  return {
    async getSupportedPlatforms(): Promise<SkillPlatform[]> {
      let states: Record<string, AgentPlatformDetectionRecord> | undefined;
      if (typeof installer.detectInstalledPlatformStates === "function") {
        states = await loadStates();
      }
      return attachPlatformDetectionStates(
        installer.getSupportedPlatforms(),
        resolveRootDir,
        states,
      );
    },
    async detectInstalledPlatforms(): Promise<string[]> {
      if (typeof installer.detectInstalledPlatformStates === "function") {
        const states = await loadStates();
        return extractDetectedPlatformIds(states);
      }
      return installer.detectInstalledPlatforms();
    },
  };
}
