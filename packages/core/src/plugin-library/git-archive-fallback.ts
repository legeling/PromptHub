import fs from "node:fs";
import * as nodeNet from "node:net";
import path from "node:path";
import { Unzip, UnzipInflate, type UnzipFile } from "fflate";
import { db as activeDatabase } from "@prompthub/db";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import { buildGitArchiveUrl } from "../skills/git-materialize";
import {
  readSkillNetworkSettings,
  skillFetchOptions,
} from "../skills/network-settings";
import {
  fetchRemoteBytes,
  isBlockedHostname,
  isPrivateAddress,
} from "../skills/remote-fetch";
import {
  CorePluginError,
  MAX_PLUGIN_PACKAGE_SNAPSHOT_FILES,
  MAX_PLUGIN_PACKAGE_SNAPSHOT_FILE_BYTES,
  PLUGIN_PACKAGE_SNAPSHOT_IGNORED_DIRS,
  ensureInsideDirectory,
  normalizeRelativePosixPath,
} from "./shared";

/** 公开 HTTPS 归档压缩包最大下载体积（与 `remote-fetch.ts` 10 MiB 边界对齐）。 */
export const MAX_PLUGIN_GIT_ARCHIVE_BYTES = 10 * 1024 * 1024;
/** 归档解压后的总字节数上限（防高压缩比 ZIP 炸弹）。 */
export const MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES = 25 * 1024 * 1024;
/** 归档解压后的最大文件数上限。 */
export const MAX_PLUGIN_GIT_ARCHIVE_FILES = MAX_PLUGIN_PACKAGE_SNAPSHOT_FILES;
/** 归档内单文件解压上限。 */
export const MAX_PLUGIN_GIT_ARCHIVE_FILE_BYTES =
  MAX_PLUGIN_PACKAGE_SNAPSHOT_FILE_BYTES;
/** 归档内相对路径最大长度。 */
const MAX_PLUGIN_GIT_ARCHIVE_PATH_LENGTH = 512;
/** 归档内最大目录嵌套深度。 */
const MAX_PLUGIN_GIT_ARCHIVE_DEPTH = 24;
/** 流式喂入 `fflate` 的分块大小（非业务上限）。 */
const PLUGIN_GIT_ARCHIVE_INPUT_CHUNK_BYTES = 64 * 1024;

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;
const ZIP_MIN_EOCD_BYTES = 22;
const ZIP_MAX_EOCD_SEARCH_BYTES = 65_557;
const ZIP_POSIX_FILE_TYPE_MASK = 0o170000;
const ZIP_POSIX_SYMLINK_TYPE = 0o120000;
const ZIP_POSIX_SPECIAL_TYPES = new Set([
  0o010000, // FIFO
  0o020000, // char device
  0o060000, // block device
  0o140000, // socket
]);

const BLOCKED_CLOUD_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

const ARCHIVE_IGNORED_DIR_NAMES = new Set([
  ...PLUGIN_PACKAGE_SNAPSHOT_IGNORED_DIRS,
  "__MACOSX",
]);

const PASS_THROUGH_PLUGIN_ERROR_CODES = new Set([
  "INVALID_PATH",
  "INVALID_ARCHIVE",
  "PACKAGE_TOO_LARGE",
  "INVALID_SOURCE",
]);

export type PluginGitArchiveFetchFn = (url: string) => Promise<Uint8Array>;

export interface PluginGitArchiveMaterializeOptions {
  branch?: string;
  revision?: string;
  packagePath?: string;
  fetchArchive?: PluginGitArchiveFetchFn;
}

export interface PluginGitArchiveFetchOptions {
  fetchBytes?: typeof fetchRemoteBytes;
}

interface ZipCentralDirectoryInspection {
  symlinkPaths: Set<string>;
  specialPaths: Set<string>;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

/**
 * 判断主机名是否为本机、私网、回环、链路本地或云元数据地址。
 *
 * @param {string} hostname URL 主机名（可能带 IPv6 方括号）
 * @returns {boolean} 命中禁止访问的本地/内网/元数据主机时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isBlockedPublicPluginArchiveHost(hostname: string): boolean {
  const bare = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (!bare) {
    return true;
  }
  if (isBlockedHostname(bare) || BLOCKED_CLOUD_METADATA_HOSTS.has(bare)) {
    return true;
  }
  if (nodeNet.isIP(bare) !== 0 && isPrivateAddress(bare)) {
    return true;
  }
  return false;
}

/**
 * 严格校验公开 Plugin 归档 URL：仅放行不含内嵌凭据且非本地/私网/云元数据主机的 HTTPS 地址。
 *
 * @param {string} archiveUrl 待下载的归档 URL
 * @returns {URL} 校验通过的 URL 对象
 * @throws {CorePluginError} URL 非法、非 HTTPS、含内嵌凭据或指向禁止主机时抛出 `INVALID_SOURCE`
 */
export function assertValidPublicPluginArchiveUrl(archiveUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(archiveUrl);
  } catch {
    throw new CorePluginError(
      "INVALID_SOURCE",
      "Invalid public Plugin archive URL",
    );
  }
  if (parsed.protocol !== "https:") {
    throw new CorePluginError(
      "INVALID_SOURCE",
      "Only HTTPS URLs are allowed for public Plugin archive fallback",
    );
  }
  if (parsed.username || parsed.password) {
    throw new CorePluginError(
      "INVALID_SOURCE",
      "Embedded credentials are not allowed for public Plugin archive fallback",
    );
  }
  if (isBlockedPublicPluginArchiveHost(parsed.hostname)) {
    throw new CorePluginError(
      "INVALID_SOURCE",
      "Access to internal or local network addresses is not allowed for Plugin archive fallback",
    );
  }
  return parsed;
}

function normalizeArchiveRef(ref?: string): string | null {
  const trimmed = ref?.trim() ?? "";
  if (!trimmed) {
    return "HEAD";
  }
  if (
    /[\u0000-\u001f\u007f\\]/u.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..")
  ) {
    return null;
  }
  return trimmed;
}

/**
 * 为公开 HTTPS Git 仓库解析安全的 ZIP 归档下载地址。
 * SSH、明文 HTTP、本地路径、`file://`、含内嵌凭据/查询串、以及本地/私网/云元数据地址一律 fail-closed 返回 `null`。
 *
 * @param {string} repositoryUrl 原始仓库地址
 * @param {string} [ref] 可选引用（推荐按 `revision ?? branch` 传入；为空默认 `HEAD`）
 * @returns {string | null} 合法的公开 HTTPS 归档 URL；不可回退时返回 `null`
 * @throws {never} 本函数对不兼容输入 fail-closed 返回 `null`
 */
export function resolvePublicPluginGitArchiveUrl(
  repositoryUrl: string,
  ref?: string,
): string | null {
  const trimmed = repositoryUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    /[\u0000-\u0020\u007f\\]/u.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    isBlockedPublicPluginArchiveHost(parsed.hostname)
  ) {
    return null;
  }
  const repo = parseGitRepo(trimmed);
  if (!repo || repo.protocol !== "https") {
    return null;
  }
  const effectiveRef = normalizeArchiveRef(ref);
  if (!effectiveRef) {
    return null;
  }
  const archiveUrl = buildGitArchiveUrl(repo, effectiveRef);
  if (!archiveUrl) {
    return null;
  }
  try {
    assertValidPublicPluginArchiveUrl(archiveUrl);
  } catch {
    return null;
  }
  return archiveUrl;
}

function readNetworkSettingsForPublicArchive(): Record<string, unknown> {
  if (!activeDatabase) {
    return {};
  }
  return readSkillNetworkSettings();
}

function classifyArchiveFetchError(error: unknown): never {
  if (error instanceof CorePluginError) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/exceeds size limit/i.test(message)) {
    throw new CorePluginError(
      "PACKAGE_TOO_LARGE",
      "Plugin archive download exceeds size limit",
    );
  }
  if (
    /internal network addresses is not allowed|local network addresses is not allowed|Only HTTPS URLs are allowed|Too many redirects/i.test(
      message,
    )
  ) {
    throw new CorePluginError("INVALID_SOURCE", message);
  }
  throw error;
}

/**
 * 经由 `fetchRemoteBytes` 安全下载公开 HTTPS Plugin 仓库 ZIP 归档：
 * 严格强制 HTTPS、逐跳 DNS/SSRF 校验、禁止 HTTP 降级与私网重定向、限制重定向次数、
 * 绝不附带任何 GitHub/GitLab 认证头（跨 host 零凭据泄露），并限制超时与最大下载字节数。
 *
 * @param {string} archiveUrl 已校验的公开 HTTPS 归档 URL
 * @param {PluginGitArchiveFetchOptions} [options] 可选底层字节抓取函数（便于离线单测）
 * @returns {Promise<Uint8Array>} 归档原始字节
 * @throws {CorePluginError | Error} 命中 SSRF、超限、超时或网络错误时抛出
 */
export async function fetchPublicPluginGitArchive(
  archiveUrl: string,
  options: PluginGitArchiveFetchOptions = {},
): Promise<Uint8Array> {
  assertValidPublicPluginArchiveUrl(archiveUrl);
  const fetchBytes = options.fetchBytes ?? fetchRemoteBytes;
  const networkOptions = skillFetchOptions(
    readNetworkSettingsForPublicArchive(),
  );
  let bytes: Uint8Array;
  try {
    bytes = await fetchBytes(archiveUrl, 0, {
      requestAgent: networkOptions.requestAgent,
      allowPrivateNetwork: false,
      allowInsecurePrivateNetworkHttp: false,
    });
  } catch (error) {
    classifyArchiveFetchError(error);
  }
  if (bytes.byteLength > MAX_PLUGIN_GIT_ARCHIVE_BYTES) {
    throw new CorePluginError(
      "PACKAGE_TOO_LARGE",
      "Plugin archive download exceeds size limit",
    );
  }
  return bytes;
}

function findZipEndOfCentralDirectory(
  bytes: Uint8Array,
  view: DataView,
): number {
  if (bytes.byteLength < ZIP_MIN_EOCD_BYTES) {
    return -1;
  }
  const minOffset = Math.max(0, bytes.byteLength - ZIP_MAX_EOCD_SEARCH_BYTES);
  for (
    let pos = bytes.byteLength - ZIP_MIN_EOCD_BYTES;
    pos >= minOffset;
    pos -= 1
  ) {
    if (view.getUint32(pos, true) !== ZIP_EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + ZIP_MIN_EOCD_BYTES + commentLength === bytes.byteLength) {
      return pos;
    }
  }
  return -1;
}

/**
 * 预检 ZIP 中央目录结构：快速拦截损坏/截断归档，并提取 Unix 符号链接及特殊设备文件条目名，
 * 补齐 `fflate` 不暴露 `externalFileAttributes` 的安全盲区。
 *
 * @param {Uint8Array} bytes ZIP 归档字节
 * @returns {ZipCentralDirectoryInspection} 符号链接与特殊文件条目集合
 * @throws {CorePluginError} ZIP 头部损坏或边界越界时抛出 `INVALID_ARCHIVE`
 */
function inspectZipCentralDirectory(
  bytes: Uint8Array,
  normalizedPackagePath?: string,
): ZipCentralDirectoryInspection {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findZipEndOfCentralDirectory(bytes, view);
  if (eocdOffset < 0) {
    throw new CorePluginError(
      "INVALID_ARCHIVE",
      "Plugin archive is not a valid ZIP file",
    );
  }
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    throw new CorePluginError(
      "INVALID_ARCHIVE",
      "Plugin archive central directory is invalid or truncated",
    );
  }
  const symlinkPaths = new Set<string>();
  const specialPaths = new Set<string>();
  const roots = new Set<string>();
  const identities = new Set<string>();
  const cdEnd = cdOffset + cdSize;
  let offset = cdOffset;
  while (offset < cdEnd) {
    if (offset + 46 > cdEnd) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Plugin archive central directory entry is truncated",
      );
    }
    if (view.getUint32(offset, true) !== ZIP_CENTRAL_DIR_SIGNATURE) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Plugin archive central directory header signature is invalid",
      );
    }
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const extAttr = view.getUint32(offset + 38, true);
    const entryEnd = offset + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Plugin archive central directory entry exceeds archive bounds",
      );
    }
    const entryName = Buffer.from(
      bytes.subarray(offset + 46, offset + 46 + nameLen),
    ).toString("utf8");
    const { isDirectory, segments } = parseSafeArchiveEntryPath(entryName);
    const normalizedName = entryName.replace(/\\/g, "/");
    const posixType = (extAttr >>> 16) & ZIP_POSIX_FILE_TYPE_MASK;
    if (posixType === ZIP_POSIX_SYMLINK_TYPE) {
      symlinkPaths.add(normalizedName);
    } else if (ZIP_POSIX_SPECIAL_TYPES.has(posixType)) {
      specialPaths.add(normalizedName);
    }
    if (segments[0] !== "__MACOSX") {
      if (segments.length === 1 && !isDirectory) {
        throw new CorePluginError(
          "INVALID_ARCHIVE",
          "Git archive must contain one repository root directory",
        );
      }
      roots.add(segments[0]);
      if (roots.size > 1) {
        throw new CorePluginError(
          "INVALID_ARCHIVE",
          "Git archive must contain one repository root directory",
        );
      }
      const innerSegments = segments.slice(1);
      if (innerSegments.length > 0 && !isDirectory) {
        const innerPath = innerSegments.join("/");
        if (
          matchesRequestedPackagePath(innerPath, normalizedPackagePath) &&
          !innerSegments.some((part) => ARCHIVE_IGNORED_DIR_NAMES.has(part))
        ) {
          const identity = innerPath.toLowerCase();
          if (identities.has(identity)) {
            throw new CorePluginError(
              "INVALID_PATH",
              "Duplicate Plugin archive path",
            );
          }
          identities.add(identity);
        }
      }
    }
    offset = entryEnd;
  }
  if (roots.size !== 1) {
    throw new CorePluginError(
      "INVALID_ARCHIVE",
      "Git archive must contain one repository root directory",
    );
  }
  return { symlinkPaths, specialPaths };
}

function parseSafeArchiveEntryPath(rawName: string): {
  isDirectory: boolean;
  segments: string[];
} {
  if (!rawName || rawName.includes("\0")) {
    throw new CorePluginError("INVALID_PATH", "Unsafe Plugin archive path");
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    normalized.length > MAX_PLUGIN_GIT_ARCHIVE_PATH_LENGTH
  ) {
    throw new CorePluginError("INVALID_PATH", "Unsafe Plugin archive path");
  }
  const isDirectory = normalized.endsWith("/");
  const trimmed = normalized.replace(/\/+$/g, "");
  if (!trimmed) {
    throw new CorePluginError("INVALID_PATH", "Unsafe Plugin archive path");
  }
  const segments = trimmed.split("/");
  if (
    segments.some((part) => !part || part === "." || part === "..") ||
    segments.length > MAX_PLUGIN_GIT_ARCHIVE_DEPTH + 1
  ) {
    throw new CorePluginError("INVALID_PATH", "Unsafe Plugin archive path");
  }
  return { isDirectory, segments };
}

function matchesRequestedPackagePath(
  innerPath: string,
  packagePath: string | undefined,
): boolean {
  if (!packagePath) {
    return true;
  }
  return innerPath === packagePath || innerPath.startsWith(`${packagePath}/`);
}

function writeStreamingArchiveFile(
  file: UnzipFile,
  repoDir: string,
  innerPath: string,
  openFiles: Set<number>,
  budget: { totalBytes: number; streamError?: CorePluginError },
): void {
  if (
    file.originalSize !== undefined &&
    file.originalSize > MAX_PLUGIN_GIT_ARCHIVE_FILE_BYTES
  ) {
    const err = new CorePluginError(
      "PACKAGE_TOO_LARGE",
      "Plugin archive file exceeds package limit",
    );
    budget.streamError ??= err;
    throw err;
  }
  const target = path.join(repoDir, ...innerPath.split("/"));
  ensureInsideDirectory(repoDir, target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const fd = fs.openSync(target, "wx");
  openFiles.add(fd);
  let fileBytes = 0;
  file.ondata = (error, data, final) => {
    if (error) {
      if (budget.streamError) {
        throw budget.streamError;
      }
      if (error instanceof CorePluginError) {
        budget.streamError = error;
        throw error;
      }
      const err = new CorePluginError(
        "INVALID_ARCHIVE",
        `Corrupted Plugin archive entry: ${error.message}`,
      );
      budget.streamError = err;
      throw err;
    }
    fileBytes += data.length;
    if (fileBytes > MAX_PLUGIN_GIT_ARCHIVE_FILE_BYTES) {
      const err = new CorePluginError(
        "PACKAGE_TOO_LARGE",
        "Plugin archive file exceeds package limit",
      );
      budget.streamError ??= err;
      throw err;
    }
    budget.totalBytes += data.length;
    if (budget.totalBytes > MAX_PLUGIN_GIT_ARCHIVE_TOTAL_BYTES) {
      const err = new CorePluginError(
        "PACKAGE_TOO_LARGE",
        "Plugin archive total extracted size exceeds limit",
      );
      budget.streamError ??= err;
      throw err;
    }
    let offset = 0;
    while (offset < data.length) {
      offset += fs.writeSync(fd, data, offset, data.length - offset);
    }
    if (final) {
      fs.closeSync(fd);
      openFiles.delete(fd);
    }
  };
  file.start();
}

/**
 * 将公开 HTTPS Git 仓库 ZIP 归档安全解压至目标 `repoDir`（剥离单根仓库包装目录）。
 * 全程校验单根仓库目录、Zip-Slip、Unix 符号链接、大小写重名、文件数与总字节上限。
 *
 * @param {Uint8Array} bytes ZIP 归档原始字节
 * @param {string} repoDir 目标仓库工作目录
 * @param {{ packagePath?: string }} [options] 可选子目录过滤路径
 * @returns {void} 无返回值
 * @throws {CorePluginError} 归档损坏、超限、含路径穿越或符号链接时抛出
 */
export function extractPluginGitArchiveToRepoDir(
  bytes: Uint8Array,
  repoDir: string,
  options: { packagePath?: string } = {},
): void {
  if (bytes.byteLength === 0) {
    throw new CorePluginError("INVALID_ARCHIVE", "Plugin archive is empty");
  }
  if (bytes.byteLength > MAX_PLUGIN_GIT_ARCHIVE_BYTES) {
    throw new CorePluginError(
      "PACKAGE_TOO_LARGE",
      "Plugin archive exceeds maximum size limit",
    );
  }
  const normalizedPackagePath =
    options.packagePath && options.packagePath !== "."
      ? normalizeRelativePosixPath(options.packagePath)
      : undefined;
  const inspection = inspectZipCentralDirectory(bytes, normalizedPackagePath);
  for (const dangerousPath of [
    ...inspection.symlinkPaths,
    ...inspection.specialPaths,
  ]) {
    const { segments } = parseSafeArchiveEntryPath(dangerousPath);
    if (segments[0] === "__MACOSX") {
      continue;
    }
    const innerPath = segments.slice(1).join("/");
    if (
      innerPath &&
      matchesRequestedPackagePath(innerPath, normalizedPackagePath)
    ) {
      throw new CorePluginError(
        "INVALID_PATH",
        "Plugin archive contains unsupported symbolic link or special file",
      );
    }
  }
  const roots = new Set<string>();
  const identities = new Set<string>();
  const openFiles = new Set<number>();
  const budget: { totalBytes: number; streamError?: CorePluginError } = {
    totalBytes: 0,
  };
  let fileCount = 0;

  fs.mkdirSync(repoDir, { recursive: true });
  const unzip = new Unzip((file) => {
    const { isDirectory, segments } = parseSafeArchiveEntryPath(file.name);
    const topRoot = segments[0];
    if (topRoot === "__MACOSX") {
      return;
    }
    if (segments.length === 1 && !isDirectory) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Git archive must contain one repository root directory",
      );
    }
    roots.add(topRoot);
    if (roots.size > 1) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Git archive must contain one repository root directory",
      );
    }
    const innerSegments = segments.slice(1);
    if (innerSegments.length === 0) {
      return;
    }
    const innerPath = innerSegments.join("/");
    if (!matchesRequestedPackagePath(innerPath, normalizedPackagePath)) {
      return;
    }
    const normalizedFileName = file.name.replace(/\\/g, "/");
    if (
      inspection.symlinkPaths.has(normalizedFileName) ||
      inspection.specialPaths.has(normalizedFileName)
    ) {
      throw new CorePluginError(
        "INVALID_PATH",
        "Plugin archive contains unsupported symbolic link or special file",
      );
    }
    if (
      isDirectory ||
      innerSegments.some((part) => ARCHIVE_IGNORED_DIR_NAMES.has(part))
    ) {
      return;
    }
    const identity = innerPath.toLowerCase();
    if (identities.has(identity)) {
      throw new CorePluginError(
        "INVALID_PATH",
        "Duplicate Plugin archive path",
      );
    }
    identities.add(identity);
    if (++fileCount > MAX_PLUGIN_GIT_ARCHIVE_FILES) {
      throw new CorePluginError(
        "PACKAGE_TOO_LARGE",
        "Plugin archive exceeds package file count",
      );
    }
    writeStreamingArchiveFile(file, repoDir, innerPath, openFiles, budget);
  });
  unzip.register(UnzipInflate);

  try {
    for (
      let offset = 0;
      offset < bytes.length;
      offset += PLUGIN_GIT_ARCHIVE_INPUT_CHUNK_BYTES
    ) {
      const end = Math.min(
        offset + PLUGIN_GIT_ARCHIVE_INPUT_CHUNK_BYTES,
        bytes.length,
      );
      unzip.push(bytes.subarray(offset, end), end === bytes.length);
    }
    if (openFiles.size > 0) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Incomplete Plugin archive file",
      );
    }
    if (roots.size !== 1) {
      throw new CorePluginError(
        "INVALID_ARCHIVE",
        "Git archive must contain one repository root directory",
      );
    }
  } catch (error) {
    if (budget.streamError) {
      throw budget.streamError;
    }
    if (error instanceof CorePluginError) {
      throw error;
    }
    throw new CorePluginError(
      "INVALID_ARCHIVE",
      `Invalid Plugin ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    for (const fd of openFiles) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

/**
 * 通过公开 HTTPS ZIP 归档将目标仓库物化到 `repoDir`，作为无 `git` 或 Git 传输失败的安全回退通道。
 *
 * @param {string} repositoryUrl 原始公开 HTTPS 仓库地址
 * @param {string} repoDir 目标仓库目录（解压前会清理失败的半成品目录）
 * @param {PluginGitArchiveMaterializeOptions} options 分支/提交/子目录及可选下载器
 * @returns {Promise<void>} 物化完成后正常返回
 * @throws {CorePluginError} 地址不支持公开回退、下载失败或归档校验不通过时抛出
 */
export async function materializePluginFromPublicGitArchive(
  repositoryUrl: string,
  repoDir: string,
  options: PluginGitArchiveMaterializeOptions = {},
): Promise<void> {
  const archiveUrl = resolvePublicPluginGitArchiveUrl(
    repositoryUrl,
    options.revision ?? options.branch,
  );
  if (!archiveUrl) {
    throw new CorePluginError(
      "INVALID_SOURCE",
      "Plugin source does not support public HTTPS archive fallback",
    );
  }
  const fetchArchive = options.fetchArchive ?? fetchPublicPluginGitArchive;
  let bytes: Uint8Array;
  try {
    bytes = await fetchArchive(archiveUrl);
  } catch (error) {
    classifyArchiveFetchError(error);
  }
  if (bytes.byteLength > MAX_PLUGIN_GIT_ARCHIVE_BYTES) {
    throw new CorePluginError(
      "PACKAGE_TOO_LARGE",
      "Plugin archive download exceeds size limit",
    );
  }
  fs.rmSync(repoDir, { recursive: true, force: true });
  extractPluginGitArchiveToRepoDir(bytes, repoDir, {
    packagePath: options.packagePath,
  });
}

/**
 * 将双传输失败（Git 与 HTTPS 归档均失败）整理为脱敏后的 `CorePluginError`：
 * 对明确的包结构/路径/超限/SSRF 错误直接透传对应错误码，避免被掩盖为普通 Git 错误。
 *
 * @param {unknown} gitError Git 传输阶段抛出的异常
 * @param {unknown} archiveError HTTPS 归档回退阶段抛出的异常
 * @param {(value: unknown) => string} sanitize 诊断脱敏函数
 * @returns {CorePluginError} 脱敏后的结构化插件错误
 * @throws {never} 本函数仅构造错误对象，不主动抛出异常
 */
export function buildDualTransportPluginGitError(
  gitError: unknown,
  archiveError: unknown,
  sanitize: (value: unknown) => string,
): CorePluginError {
  if (
    archiveError instanceof CorePluginError &&
    PASS_THROUGH_PLUGIN_ERROR_CODES.has(archiveError.code)
  ) {
    return new CorePluginError(archiveError.code, sanitize(archiveError.message));
  }
  const httpDiagnostic = sanitize(archiveError);
  const gitDiagnostic = sanitize(gitError);
  return new CorePluginError(
    "GIT_FAILED",
    sanitize(
      `HTTPS archive fallback failed: ${httpDiagnostic}; Git transport failed: ${gitDiagnostic}`,
    ),
  );
}
