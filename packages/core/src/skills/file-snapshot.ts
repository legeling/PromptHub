import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type {
  SkillFileSnapshot,
  SkillLocalFileEntry,
} from "@prompthub/shared/types";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";
import { createSkillPackageIgnoreMatcher } from "@prompthub/shared/utils/skill-package-policy";
import {
  decodeSkillFileSnapshot,
  encodeSkillFileSnapshot,
  validateSkillFileSnapshots,
} from "@prompthub/shared/utils/skill-file-snapshot";
import {
  MAX_SKILL_PACKAGE_DEPTH,
  MAX_SKILL_PACKAGE_ENTRIES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_PACKAGE_FILE_BYTES,
  MAX_SKILL_PACKAGE_TOTAL_BYTES,
} from "@prompthub/shared/constants/skill-package";
import {
  SKILL_SECRET_SCAN_MAX_FILE_BYTES,
  SKILL_SECRET_SCAN_MAX_TOTAL_BYTES,
} from "./package-policy";

const UNSAFE_FILE_OR_LIMIT_ERROR =
  "Skill snapshot file limit exceeded or unsafe file";
const STREAM_HASH_CHUNK_BYTES = 64 * 1024;
const ENTRY_FILE_NAME = "skill.md";
const INTERNAL_BUNDLE_HASH_FILE = ".canonical-bundle-hash";
const IGNORE_FILE_NAME = ".prompthubignore";
const INTERNAL_DIRECTORY_SEGMENTS = new Set([
  ".git",
  ".prompthub",
  ".package-lifecycle",
  INTERNAL_BUNDLE_HASH_FILE,
]);

export interface SkillDirectoryWalkLimits {
  maxDepth: number;
  maxEntries: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

function resolveDirectoryLimits(
  overrides?: Partial<SkillDirectoryWalkLimits>,
): SkillDirectoryWalkLimits {
  return {
    maxDepth: overrides?.maxDepth ?? MAX_SKILL_PACKAGE_DEPTH,
    maxEntries: overrides?.maxEntries ?? MAX_SKILL_PACKAGE_ENTRIES,
    maxFiles: overrides?.maxFiles ?? MAX_SKILL_PACKAGE_FILES,
    maxFileBytes: overrides?.maxFileBytes ?? MAX_SKILL_PACKAGE_FILE_BYTES,
    maxTotalBytes: overrides?.maxTotalBytes ?? MAX_SKILL_PACKAGE_TOTAL_BYTES,
  };
}

/**
 * 构造跨平台只读打开标志：POSIX 平台附加 `O_NOFOLLOW` 防止打开时软链 TOCTOU，
 * Windows 平台无 `O_NOFOLLOW` 常量时回退为 `O_RDONLY` 并由前置 `lstat` 阻断软链。
 *
 * @returns `fs.open` 标志位
 * @throws {never} 本函数不主动抛出异常
 */
function buildNoFollowReadFlags(): number {
  let flags = constants.O_RDONLY;
  if (typeof constants.O_NOFOLLOW === "number") {
    flags = flags | constants.O_NOFOLLOW;
  }
  return flags;
}

async function readBoundedFile(
  filePath: string,
  maxFileBytes = MAX_SKILL_PACKAGE_FILE_BYTES,
): Promise<Buffer> {
  // Windows 的 fs.open 不支持 O_NOFOLLOW，需在打开前通过 lstat 拦截软链与非常规文件。
  const entryStat = await fs.lstat(filePath);
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
  }

  const handle = await fs.open(filePath, buildNoFollowReadFlags());
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) {
      throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= maxFileBytes) {
      const chunk = Buffer.allocUnsafe(
        Math.min(STREAM_HASH_CHUNK_BYTES, maxFileBytes + 1 - size),
      );
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
      if (!bytesRead) {
        return Buffer.concat(chunks, size);
      }
      size += bytesRead;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    throw new Error("Skill snapshot file limit exceeded");
  } finally {
    await handle.close();
  }
}

/**
 * 流式计算单个普通文件的 SHA-256 十六进制摘要，避免将大型二进制素材整份读入内存。
 * 打开前通过 `lstat` 与 `O_NOFOLLOW` 拒绝软链与非常规文件。
 *
 * @param filePath - 待校验并计算摘要的文件绝对路径
 * @param maxFileBytes - 允许的单文件最大字节数
 * @returns 文件字节数与小写 SHA-256 十六进制字符串
 * @throws {Error} 路径为软链、非常规文件或超过单文件体积上限时抛出异常
 */
export async function hashSkillPackageFileStreaming(
  filePath: string,
  maxFileBytes = MAX_SKILL_PACKAGE_FILE_BYTES,
): Promise<{ sizeBytes: number; sha256: string }> {
  const entryStat = await fs.lstat(filePath);
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
  }

  const handle = await fs.open(filePath, buildNoFollowReadFlags());
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) {
      throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(STREAM_HASH_CHUNK_BYTES);
    let totalRead = 0;

    while (true) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.length,
        totalRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxFileBytes) {
        throw new Error("Skill snapshot file limit exceeded");
      }
      hash.update(buffer.subarray(0, bytesRead));
    }

    return {
      sizeBytes: totalRead,
      sha256: hash.digest("hex"),
    };
  } finally {
    await handle.close();
  }
}

function isInternalPackageSegment(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]+/)
    .some((segment) => INTERNAL_DIRECTORY_SEGMENTS.has(segment));
}

function isRealPathWithinBase(baseRealPath: string, candidatePath: string): boolean {
  const relative = path.relative(baseRealPath, candidatePath);
  if (relative === "..") {
    return false;
  }
  if (relative.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relative);
}

async function loadPackageIgnoreMatcher(root: string): Promise<(candidate: string) => boolean> {
  const ignorePath = path.join(root, IGNORE_FILE_NAME);
  let rules = "";
  try {
    rules = (await readBoundedFile(ignorePath)).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return createSkillPackageIgnoreMatcher(rules);
}

/**
 * 流式计算本地 Skill 目录的 `skill-package-sha256-v1` 确定性指纹。
 * 输出与 `computeSkillPackageFingerprintV1Sync` 逐字符等价，但单文件内存恒定为 64 KiB，
 * 可安全承载包含数千文件及数十至数百 MiB 二进制素材的大型 Skill 目录。
 *
 * @param directoryPath - Skill 目录绝对路径
 * @param limits - 可选极端防死循环边界覆盖
 * @returns 小写 SHA-256 目录指纹
 * @throws {Error} 根目录非法或触达极端防死循环上限时抛出异常
 */
export async function computeSkillDirectoryFingerprintStreaming(
  directoryPath: string,
  limits?: Partial<SkillDirectoryWalkLimits>,
): Promise<string> {
  const resolvedLimits = resolveDirectoryLimits(limits);
  const root = await fs.realpath(directoryPath);
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) {
    throw new Error("Skill snapshot root is not a directory");
  }

  const ignore = await loadPackageIgnoreMatcher(root);
  const manifestEntries: Array<{ path: string; line: string }> = [];
  const pending = [
    {
      directory: root,
      depth: 0,
    },
  ];
  let visitedEntries = 0;
  let totalBytes = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await fs.readdir(current.directory, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }

      const absolutePath = path.join(current.directory, entry.name);
      const realFullPath = await fs.realpath(absolutePath).catch(() => absolutePath);
      if (!isRealPathWithinBase(root, realFullPath)) {
        continue;
      }

      const relativePath = path
        .relative(root, absolutePath)
        .split(path.sep)
        .join("/");
      const ignoreKey = entry.isDirectory() ? `${relativePath}/` : relativePath;
      if (
        isInternalPackageSegment(relativePath) ||
        shouldIgnoreSkillDirectoryEntry(relativePath) ||
        ignore(ignoreKey)
      ) {
        continue;
      }

      visitedEntries += 1;
      if (visitedEntries > resolvedLimits.maxEntries) {
        throw new Error("Skill snapshot entry limit exceeded");
      }

      if (entry.isDirectory()) {
        if (current.depth >= resolvedLimits.maxDepth) {
          throw new Error("Skill snapshot depth limit exceeded");
        }
        pending.push({
          directory: absolutePath,
          depth: current.depth + 1,
        });
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (manifestEntries.length >= resolvedLimits.maxFiles) {
        throw new Error("Skill snapshot file count limit exceeded");
      }

      const hashed = await hashSkillPackageFileStreaming(
        absolutePath,
        resolvedLimits.maxFileBytes,
      );
      totalBytes += hashed.sizeBytes;
      if (totalBytes > resolvedLimits.maxTotalBytes) {
        throw new Error("Skill snapshot total byte limit exceeded");
      }

      manifestEntries.push({
        path: relativePath,
        line: `file:${relativePath}:${hashed.sha256}`,
      });
    }
  }

  manifestEntries.sort((left, right) => left.path.localeCompare(right.path));
  const payload = manifestEntries.map((entry) => entry.line).join("\n");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * 安全按路径复制本地 Skill 目录内容到新的 staging 目录，不将文件字节整包读入内存。
 * 严格拦截符号链接与非常规文件（如 FIFO/socket），并遵守 `.prompthubignore` 规则。
 *
 * @param sourceDir - 源 Skill 目录绝对路径
 * @param stagingDir - 目标暂存目录绝对路径
 * @param limits - 可选极端防死循环边界覆盖
 * @returns 无返回值
 * @throws {Error} 发现符号链接、非常规文件或超出极端防御边界时抛出异常
 */
export async function copySkillPackageDirectorySafe(
  sourceDir: string,
  stagingDir: string,
  limits?: Partial<SkillDirectoryWalkLimits>,
): Promise<void> {
  const resolvedLimits = resolveDirectoryLimits(limits);
  const root = await fs.realpath(sourceDir);
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) {
    throw new Error("Skill snapshot root is not a directory");
  }

  const ignore = await loadPackageIgnoreMatcher(root);
  await fs.mkdir(stagingDir, { recursive: true });

  const pending = [
    {
      directory: root,
      depth: 0,
    },
  ];
  let entriesCount = 0;
  let filesCount = 0;
  let totalBytes = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await fs.readdir(current.directory, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const absolutePath = path.join(current.directory, entry.name);
      const relativePath = path
        .relative(root, absolutePath)
        .split(path.sep)
        .join("/");
      const ignoreKey = entry.isDirectory() ? `${relativePath}/` : relativePath;
      if (relativePath === INTERNAL_BUNDLE_HASH_FILE || ignore(ignoreKey)) {
        continue;
      }

      entriesCount += 1;
      if (entriesCount > resolvedLimits.maxEntries) {
        throw new Error("Skill snapshot entry limit exceeded");
      }

      if (entry.isSymbolicLink()) {
        throw new Error("Skill snapshot contains a symbolic link");
      }

      if (entry.isDirectory()) {
        if (current.depth >= resolvedLimits.maxDepth) {
          throw new Error("Skill snapshot depth limit exceeded");
        }
        pending.push({
          directory: absolutePath,
          depth: current.depth + 1,
        });
        continue;
      }

      if (!entry.isFile()) {
        throw new Error("Skill snapshot contains an unsafe file");
      }

      const fileStat = await fs.lstat(absolutePath);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
      }
      if (fileStat.size > resolvedLimits.maxFileBytes) {
        throw new Error("Skill snapshot file limit exceeded");
      }

      filesCount += 1;
      if (filesCount > resolvedLimits.maxFiles) {
        throw new Error("Skill snapshot file count limit exceeded");
      }

      totalBytes += fileStat.size;
      if (totalBytes > resolvedLimits.maxTotalBytes) {
        throw new Error("Skill snapshot total byte limit exceeded");
      }

      const targetPath = path.join(stagingDir, ...relativePath.split("/"));
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.copyFile(absolutePath, targetPath, constants.COPYFILE_EXCL);
    }
  }
}

/**
 * 面向静态安全预检扫描的有界文本读取器：
 * 保持符号链接与非常规文件安全边界，但对超大单文件（>2 MiB）、二进制文件或超出累计 16 MiB
 * 文本扫描配额的素材按需跳过正文读取，绝不阻断大型本地 Skill 的导入、托管或分发。
 *
 * @param directoryPath - Skill 目录绝对路径
 * @param options - 可选扫描字节配额覆盖
 * @returns 供静态安全扫描使用的文本条目列表（大文件与二进制标记为 `"[binary file]"`）
 * @throws {Error} 根目录非法、发现软链逃逸或非常规文件时抛出异常
 */
export async function readSkillTextEntriesForSafetyScan(
  directoryPath: string,
  options?: {
    maxFileBytes?: number;
    maxTotalBytes?: number;
    limits?: Partial<SkillDirectoryWalkLimits>;
  },
): Promise<SkillLocalFileEntry[]> {
  const maxScanFileBytes =
    options?.maxFileBytes ?? SKILL_SECRET_SCAN_MAX_FILE_BYTES;
  const maxScanTotalBytes =
    options?.maxTotalBytes ?? SKILL_SECRET_SCAN_MAX_TOTAL_BYTES;
  const resolvedLimits = resolveDirectoryLimits(options?.limits);
  const root = await fs.realpath(directoryPath);
  const rootStat = await fs.stat(root);
  if (!rootStat.isDirectory()) {
    throw new Error("Skill snapshot root is not a directory");
  }

  const ignore = await loadPackageIgnoreMatcher(root);
  const results: SkillLocalFileEntry[] = [];
  const pending = [
    {
      directory: root,
      depth: 0,
    },
  ];
  let visitedEntries = 0;
  let scannedTextBytes = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await fs.readdir(current.directory, {
      withFileTypes: true,
    });
    // 先读入口，避免排在它前面的大量素材耗尽文本预算。返回顺序仍按相对路径排序。
    if (current.directory === root) {
      const index = entries.findIndex(
        (entry) => entry.name.toLowerCase() === ENTRY_FILE_NAME,
      );
      if (index > 0) {
        entries.unshift(...entries.splice(index, 1));
      }
    }

    for (const entry of entries) {
      const absolutePath = path.join(current.directory, entry.name);
      const relativePath = path
        .relative(root, absolutePath)
        .split(path.sep)
        .join("/");
      const ignoreKey = entry.isDirectory() ? `${relativePath}/` : relativePath;
      if (
        relativePath === INTERNAL_BUNDLE_HASH_FILE ||
        isInternalPackageSegment(relativePath) ||
        shouldIgnoreSkillDirectoryEntry(relativePath) ||
        ignore(ignoreKey)
      ) {
        continue;
      }

      visitedEntries += 1;
      if (visitedEntries > resolvedLimits.maxEntries) {
        throw new Error("Skill snapshot entry limit exceeded");
      }

      if (entry.isSymbolicLink()) {
        throw new Error("Skill snapshot contains a symbolic link");
      }

      if (entry.isDirectory()) {
        if (current.depth >= resolvedLimits.maxDepth) {
          throw new Error("Skill snapshot depth limit exceeded");
        }
        pending.push({
          directory: absolutePath,
          depth: current.depth + 1,
        });
        continue;
      }

      if (!entry.isFile()) {
        throw new Error("Skill snapshot contains an unsafe file");
      }

      const stat = await fs.lstat(absolutePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(UNSAFE_FILE_OR_LIMIT_ERROR);
      }

      const exceedsSingleScanCap = stat.size > maxScanFileBytes;
      const exceedsTotalScanCap =
        scannedTextBytes + stat.size > maxScanTotalBytes;
      if (exceedsSingleScanCap || exceedsTotalScanCap) {
        results.push({
          path: relativePath,
          isDirectory: false,
          content: "[binary file]",
          encoding: "placeholder",
        });
        continue;
      }

      const bytes = await readBoundedFile(absolutePath, maxScanFileBytes);
      if (bytes.includes(0)) {
        results.push({
          path: relativePath,
          isDirectory: false,
          content: "[binary file]",
          encoding: "placeholder",
        });
        continue;
      }

      let decodedText: string | null = null;
      try {
        decodedText = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: false,
        }).decode(bytes);
      } catch {
        decodedText = null;
      }

      if (decodedText === null) {
        results.push({
          path: relativePath,
          isDirectory: false,
          content: "[binary file]",
          encoding: "placeholder",
        });
        continue;
      }

      scannedTextBytes += bytes.byteLength;
      results.push({
        path: relativePath,
        isDirectory: false,
        content: decodedText,
        encoding: "text",
      });
    }
  }

  return results.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * 判断本地文件条目是否为可供安全扫描检查的真实纯文本条目。
 * 优先依据明确的 `encoding` 字段判定，避免纯文本正文恰好等于 `"[binary file]"`
 * 时被误判为跳过的二进制占位；仅当旧调用方未提供 `encoding` 时按占位字面量兜底。
 *
 * @param entry - 本地 Skill 仓库文件条目
 * @returns 是否应纳入文本安全扫描与 AI 审阅正文
 * @throws {never} 纯函数不抛出异常
 */
export function isSafetyScanTextEntry(entry: SkillLocalFileEntry): boolean {
  if (entry.isDirectory) {
    return false;
  }
  if (entry.encoding === "text") {
    return true;
  }
  if (entry.encoding === "placeholder" || entry.encoding === "data-url") {
    return false;
  }
  return (
    entry.content !== "[binary file]" && entry.content !== "[file too large]"
  );
}

/**
 * 将 `readSkillTextEntriesForSafetyScan`（或兼容自定义读取器）返回的条目统一过滤并转换为
 * `scanSkillContent` 所需的 UTF-8 `SkillFileSnapshot[]`，供 Desktop 与 CLI 共同复用。
 *
 * @param entries - 本地 Skill 仓库文件条目列表
 * @returns 排除内部目录、目录节点与二进制/超限占位后的纯文本快照列表
 * @throws {never} 纯函数不抛出异常
 */
export function toSafetyScanFileSnapshots(
  entries: readonly SkillLocalFileEntry[],
): SkillFileSnapshot[] {
  return collectSafetyScanFiles(entries).files;
}

/**
 * 已检查的文字和只知道路径的文件分开传递，避免把占位文案当正文或为告警重读大文件。
 * @throws {never} 纯转换，忽略目录和不属于包的条目。
 */
export function collectSafetyScanFiles(entries: readonly SkillLocalFileEntry[]): {
  files: SkillFileSnapshot[];
  skippedPaths: string[];
} {
  const files: SkillFileSnapshot[] = [];
  const skippedPaths: string[] = [];
  for (const entry of entries) {
    if (
      isInternalPackageSegment(entry.path) ||
      shouldIgnoreSkillDirectoryEntry(entry.path) ||
      entry.isDirectory
    ) {
      continue;
    }
    if (!isSafetyScanTextEntry(entry)) {
      skippedPaths.push(entry.path);
      continue;
    }
    files.push({
      relativePath: entry.path,
      content: entry.content,
      encoding: "utf8",
    });
  }
  return {
    files,
    skippedPaths,
  };
}

/** Persistence reader: fail on unsafe/truncated inventories, never emit previews. */
export async function readSkillFileSnapshots(
  directoryPath: string,
  limits?: Partial<SkillDirectoryWalkLimits>,
): Promise<SkillFileSnapshot[]> {
  const resolvedLimits = resolveDirectoryLimits(limits);
  const root = await fs.realpath(directoryPath);
  if (!(await fs.stat(root)).isDirectory()) {
    throw new Error("Skill snapshot root is not a directory");
  }
  const ignorePath = path.join(root, IGNORE_FILE_NAME);
  let rules = "";
  try {
    rules = (
      await readBoundedFile(ignorePath, resolvedLimits.maxFileBytes)
    ).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const ignore = createSkillPackageIgnoreMatcher(rules);
  const files: SkillFileSnapshot[] = [];
  const pending = [
    {
      directory: root,
      depth: 0,
    },
  ];
  let entries = 0;
  let totalBytes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of await fs.readdir(current.directory, {
      withFileTypes: true,
    })) {
      const absolutePath = path.join(current.directory, entry.name);
      const relativePath = path
        .relative(root, absolutePath)
        .split(path.sep)
        .join("/");
      const ignoreKey = entry.isDirectory() ? `${relativePath}/` : relativePath;
      if (relativePath === INTERNAL_BUNDLE_HASH_FILE || ignore(ignoreKey)) {
        continue;
      }
      entries += 1;
      if (entries > resolvedLimits.maxEntries) {
        throw new Error("Skill snapshot entry limit exceeded");
      }
      if (entry.isSymbolicLink()) {
        throw new Error("Skill snapshot contains a symbolic link");
      }
      if (entry.isDirectory()) {
        if (current.depth >= resolvedLimits.maxDepth) {
          throw new Error("Skill snapshot depth limit exceeded");
        }
        pending.push({
          directory: absolutePath,
          depth: current.depth + 1,
        });
        continue;
      }
      if (!entry.isFile()) {
        throw new Error("Skill snapshot contains an unsafe file");
      }
      if (files.length >= resolvedLimits.maxFiles) {
        throw new Error("Skill snapshot file count limit exceeded");
      }
      const bytes = await readBoundedFile(
        absolutePath,
        resolvedLimits.maxFileBytes,
      );
      totalBytes += bytes.byteLength;
      if (totalBytes > resolvedLimits.maxTotalBytes) {
        throw new Error("Skill snapshot total byte limit exceeded");
      }
      files.push(encodeSkillFileSnapshot(relativePath, bytes, resolvedLimits));
    }
  }
  return files.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );
}

/** Writes only into a newly owned staging directory; the caller performs the swap. */
export async function writeSkillFileSnapshots(
  stagingPath: string,
  files: readonly SkillFileSnapshot[],
): Promise<void> {
  validateSkillFileSnapshots(files);
  await fs.mkdir(stagingPath, { recursive: true });
  for (const file of files) {
    const target = path.join(stagingPath, ...file.relativePath.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, decodeSkillFileSnapshot(file), {
      flag: "wx",
      mode: 0o600,
    });
  }
}

export async function replaceSkillFileSnapshots(
  directoryPath: string,
  files: readonly SkillFileSnapshot[],
): Promise<void> {
  validateSkillFileSnapshots(files);
  const target = path.resolve(directoryPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const operation = await fs.mkdtemp(
    path.join(path.dirname(target), ".skill-restore-"),
  );
  const stage = path.join(operation, "next");
  const prior = path.join(operation, "prior");
  let retainedPrior = false;
  try {
    await writeSkillFileSnapshots(stage, files);
    try {
      await fs.rename(target, prior);
      retainedPrior = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    try {
      await fs.rename(stage, target);
    } catch (error) {
      if (retainedPrior) {
        try {
          await fs.rename(prior, target);
          retainedPrior = false;
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Skill restore failed; prior package retained at ${prior}`,
          );
        }
      }
      throw error;
    }
    await fs.rm(prior, { recursive: true, force: true });
    retainedPrior = false;
  } finally {
    if (!retainedPrior) {
      await fs.rm(operation, { recursive: true, force: true });
    }
  }
}
