import { decodeBase64, isValidShareId, sha256Hex } from "./community-share-crypto";
import type { PayloadWhitelistScanners } from "./community-share-payload-whitelist";
import type {
  CommunityShareDbRow,
  CommunitySharePackageKind,
  D1DatabaseLike,
  MarketEdgeEnv,
} from "./types";

export const SHARE_MAX_PACKAGE_ZIP_BYTES = 10 * 1024 * 1024;
export const SHARE_MAX_PACKAGE_BODY_BYTES = 15 * 1024 * 1024;

const MAX_PACKAGE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_PACKAGE_SINGLE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PACKAGE_FILES = 500;
const MAX_PACKAGE_DEPTH = 32;
const MAX_PACKAGE_PATH_LENGTH = 1024;
const MAX_SCANNED_TEXT_FILES = 50;
const MAX_SCANNED_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_README_EXCERPT_CHARS = 2000;

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_REGULAR_FILE_MODE = 0o100000;
const UNIX_DIRECTORY_MODE = 0o040000;

const GITHUB_SLUG_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const PLUGIN_MANIFEST_PATHS = [
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  "plugin.json",
  "manifest.json",
] as const;

const FORBIDDEN_SECRET_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /^id_(?:rsa|ed25519|ecdsa)$/i,
  /\.(?:pem|key|p12|pfx)$/i,
  /^(?:credentials|secrets)\.json$/i,
];

/** 服务端独立校验并解码后的社区托管 ZIP 包结果。 */
export interface DecodedSharePackageArchive {
  bytes: Uint8Array;
  sha256: string;
  byteSize: number;
  fileCount: number;
  totalUncompressedBytes: number;
  manifestPath: string;
  readmeExcerpt?: string;
}

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

/**
 * 判断类型是否为 Skill / Plugin 包分享类型。
 *
 * @param kind - 待检查类型
 * @returns 是否为 `skill` 或 `plugin`
 * @throws {Error} 本函数不主动抛出异常
 */
export function isPackageShareKind(
  kind: string,
): kind is CommunitySharePackageKind {
  return kind === "skill" || kind === "plugin";
}

/**
 * 校验并规范化相对 POSIX 路径，防止 Zip-Slip、绝对路径、盘符、空段或过深目录。
 *
 * @param rawPath - 原始路径字符串
 * @param label - 错误上下文标签
 * @returns 规范化路径与目录标记，不合法返回 `{ error }`
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeSafeRelativeZipPath(
  rawPath: string,
  label: string,
): { ok: true; path: string; isDirectory: boolean } | { ok: false; error: string } {
  if (rawPath.includes("\0")) {
    return { ok: false, error: `${label} contains NUL byte` };
  }
  if (rawPath.includes("\\")) {
    return { ok: false, error: `${label} contains forbidden backslash` };
  }
  if (rawPath.startsWith("/") || /^[a-z]:/i.test(rawPath)) {
    return { ok: false, error: `${label} must not be an absolute path` };
  }
  const isDirectory = rawPath.endsWith("/");
  const trimmed = rawPath.replace(/\/+$/g, "");
  if (trimmed.length === 0) {
    return { ok: false, error: `${label} is empty` };
  }
  if (trimmed.length > MAX_PACKAGE_PATH_LENGTH) {
    return { ok: false, error: `${label} exceeds max path length` };
  }
  const parts = trimmed.split("/");
  if (parts.length > MAX_PACKAGE_DEPTH + 1) {
    return { ok: false, error: `${label} exceeds max directory depth` };
  }
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") {
      return { ok: false, error: `${label} contains path traversal segment` };
    }
  }
  return { ok: true, path: trimmed, isDirectory };
}

/**
 * 判断缓冲前 8KB 是否无 NUL 字节（作为纯文本安全扫描依据）。
 *
 * @param bytes - 文件解压后的字节
 * @returns 是否视为纯文本
 * @throws {Error} 本函数不主动抛出异常
 */
function isTextBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0x00) {
      return false;
    }
  }
  return true;
}

/**
 * 从 ZIP 原始字节中解压单个受控条目（支持 Store=0 与 Deflate=8），并实时强制字节上限防 ZIP 炸弹。
 *
 * @param zipBytes - 完整 ZIP 字节
 * @param entry - 已校验的中央目录条目
 * @param maxBytes - 单文件最大允许解压字节数
 * @returns 解压后的文件字节
 * @throws {Error} 当局部文件头损坏、解压失败或实际解压体积超限时抛出异常
 */
async function readBoundedZipEntryBytes(
  zipBytes: Uint8Array,
  entry: ZipCentralEntry,
  maxBytes: number,
): Promise<Uint8Array> {
  const view = new DataView(
    zipBytes.buffer,
    zipBytes.byteOffset,
    zipBytes.byteLength,
  );
  if (entry.localHeaderOffset + 30 > zipBytes.byteLength) {
    throw new Error(`Truncated local file header for ${entry.name}`);
  }
  if (view.getUint32(entry.localHeaderOffset, true) !== ZIP_LOCAL_HEADER_SIG) {
    throw new Error(`Invalid local file header signature for ${entry.name}`);
  }
  const localNameLen = view.getUint16(entry.localHeaderOffset + 26, true);
  const localExtraLen = view.getUint16(entry.localHeaderOffset + 28, true);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.byteLength) {
    throw new Error(`Compressed entry out of bounds for ${entry.name}`);
  }
  const compressedSlice = zipBytes.subarray(dataStart, dataEnd);

  if (entry.compressionMethod === 0) {
    if (compressedSlice.byteLength > maxBytes) {
      throw new Error(`ZIP entry ${entry.name} exceeds byte limit`);
    }
    return compressedSlice;
  }

  if (entry.compressionMethod !== 8) {
    throw new Error(
      `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}`,
    );
  }

  const stream = new Blob([
    compressedSlice.buffer.slice(
      compressedSlice.byteOffset,
      compressedSlice.byteOffset + compressedSlice.byteLength,
    ) as ArrayBuffer,
  ])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) {
        break;
      }
      total += step.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Inflated ZIP entry ${entry.name} exceeds byte limit`);
      }
      chunks.push(step.value);
    }
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * 独立解析并复验上传的 Skill / Plugin ZIP 包：
 * 检查魔数、体积上限、中央目录完整性、软链/特殊节点、Zip-Slip、重名、禁含密钥文件、清单合法性与文本安全扫描。
 *
 * @param kind - `skill` 或 `plugin`
 * @param rawBase64 - 请求体中的 `packageZipBase64`
 * @param scanners - 服务端安全扫描器
 * @param reasons - 阻断原因收集数组
 * @returns 通过全部校验后的包元数据与字节；失败返回 `null`
 * @throws {Error} 当底层加密摘要不可用时抛出异常
 */
export async function validateAndInspectPackageZip(
  kind: CommunitySharePackageKind,
  rawBase64: unknown,
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Promise<DecodedSharePackageArchive | null> {
  if (typeof rawBase64 !== "string" || rawBase64.trim().length === 0) {
    reasons.push("packageZipBase64 is required when sourceMode is zip");
    return null;
  }
  const bytes = decodeBase64(rawBase64);
  if (bytes === null || bytes.byteLength < 22) {
    reasons.push("packageZipBase64 is not a valid ZIP archive");
    return null;
  }
  if (bytes.byteLength > SHARE_MAX_PACKAGE_ZIP_BYTES) {
    reasons.push(
      `package ZIP exceeds max ${SHARE_MAX_PACKAGE_ZIP_BYTES} bytes`,
    );
    return null;
  }
  if (
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    reasons.push("package archive must start with valid ZIP magic bytes");
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let offset = bytes.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === bytes.byteLength) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    reasons.push("package ZIP is missing a valid End of Central Directory record");
    return null;
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const startDisk = view.getUint16(eocdOffset + 6, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  if (
    diskNumber !== 0 ||
    startDisk !== 0 ||
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    reasons.push("multi-disk or ZIP64 package archives are not supported");
    return null;
  }
  if (centralDirOffset + centralDirSize > eocdOffset) {
    reasons.push("package ZIP central directory bounds are corrupted");
    return null;
  }

  const entries: ZipCentralEntry[] = [];
  const seenLowerPaths = new Set<string>();
  const textDecoder = new TextDecoder("utf-8", { fatal: false });
  let cursor = centralDirOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      reasons.push("package ZIP central directory is truncated");
      return null;
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_SIG) {
      reasons.push("package ZIP contains invalid central directory entry");
      return null;
    }
    const versionMadeBy = view.getUint16(cursor + 4, true);
    const flags = view.getUint16(cursor + 8, true);
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttr = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > centralDirOffset + centralDirSize) {
      reasons.push("package ZIP entry metadata exceeds central directory");
      return null;
    }

    if ((flags & 0x01) !== 0) {
      reasons.push("encrypted ZIP archives are not allowed");
      return null;
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      reasons.push(`unsupported ZIP compression method: ${compressionMethod}`);
      return null;
    }

    const rawName = textDecoder.decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLen),
    );
    cursor = nextCursor;

    const normalized = normalizeSafeRelativeZipPath(rawName, `zip entry '${rawName}'`);
    if (normalized.ok === false) {
      reasons.push(normalized.error);
      return null;
    }

    // Reject symlinks and non-regular special file modes when Unix attributes are present
    const madeByOs = versionMadeBy >> 8;
    if (madeByOs === 3) {
      const unixType = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK;
      if (unixType === UNIX_SYMLINK_MODE) {
        reasons.push(`package ZIP must not contain symlinks: ${normalized.path}`);
        return null;
      }
      if (
        unixType !== 0 &&
        unixType !== UNIX_REGULAR_FILE_MODE &&
        unixType !== UNIX_DIRECTORY_MODE
      ) {
        reasons.push(
          `package ZIP contains unsupported special file mode: ${normalized.path}`,
        );
        return null;
      }
    }

    if (normalized.isDirectory) {
      continue;
    }

    const lowerIdentity = normalized.path.toLowerCase();
    if (seenLowerPaths.has(lowerIdentity)) {
      reasons.push(`package ZIP contains duplicate path: ${normalized.path}`);
      return null;
    }
    seenLowerPaths.add(lowerIdentity);

    const basename = normalized.path.split("/").pop() ?? normalized.path;
    for (const secretPattern of FORBIDDEN_SECRET_FILENAME_PATTERNS) {
      if (secretPattern.test(basename)) {
        reasons.push(
          `package ZIP contains forbidden secret file: ${normalized.path}`,
        );
        return null;
      }
    }

    if (uncompressedSize > MAX_PACKAGE_SINGLE_FILE_BYTES) {
      reasons.push(`package ZIP file exceeds size limit: ${normalized.path}`);
      return null;
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_PACKAGE_UNCOMPRESSED_BYTES) {
      reasons.push("package ZIP uncompressed size exceeds 50MB limit");
      return null;
    }
    if (entries.length + 1 > MAX_PACKAGE_FILES) {
      reasons.push(`package ZIP exceeds max ${MAX_PACKAGE_FILES} files`);
      return null;
    }

    entries.push({
      name: normalized.path,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory: false,
    });
  }

  if (entries.length === 0) {
    reasons.push("package ZIP contains no regular files");
    return null;
  }

  let manifestEntry: ZipCentralEntry | undefined;
  if (kind === "skill") {
    manifestEntry = entries.find((item) => item.name === "SKILL.md");
    if (manifestEntry === undefined) {
      reasons.push("Skill package ZIP must include a root SKILL.md file");
      return null;
    }
  } else {
    for (const candidate of PLUGIN_MANIFEST_PATHS) {
      const found = entries.find((item) => item.name === candidate);
      if (found !== undefined) {
        manifestEntry = found;
        break;
      }
    }
    if (manifestEntry === undefined) {
      reasons.push(
        `Plugin package ZIP must include a valid manifest (${PLUGIN_MANIFEST_PATHS.join(", ")})`,
      );
      return null;
    }
  }

  let readmeExcerpt: string | undefined;
  try {
    const manifestBytes = await readBoundedZipEntryBytes(
      bytes,
      manifestEntry,
      Math.min(MAX_PACKAGE_SINGLE_FILE_BYTES, 1024 * 1024),
    );
    const manifestText = new TextDecoder().decode(manifestBytes);
    if (manifestText.trim().length === 0) {
      reasons.push(`${manifestEntry.name} must not be empty`);
      return null;
    }
    scanners.scanText(manifestText, `package:${manifestEntry.name}`, reasons);
    if (scanners.hasLocalPath(manifestText)) {
      reasons.push(
        `package:${manifestEntry.name} must not contain local absolute paths`,
      );
    }

    if (kind === "plugin") {
      try {
        const parsedManifest = JSON.parse(manifestText) as Record<string, unknown>;
        if (
          typeof parsedManifest !== "object" ||
          parsedManifest === null ||
          Array.isArray(parsedManifest) ||
          typeof parsedManifest.name !== "string" ||
          parsedManifest.name.trim().length === 0
        ) {
          reasons.push(`${manifestEntry.name} must be a JSON object with a non-empty name`);
          return null;
        }
      } catch {
        reasons.push(`${manifestEntry.name} is not valid JSON`);
        return null;
      }
    } else {
      readmeExcerpt = manifestText.trim().slice(0, MAX_README_EXCERPT_CHARS);
    }

    let scannedFiles = 1;
    let scannedBytes = manifestBytes.byteLength;
    for (const entry of entries) {
      if (entry.name === manifestEntry.name) {
        continue;
      }
      if (scannedFiles >= MAX_SCANNED_TEXT_FILES) {
        break;
      }
      const remainingBudget = MAX_SCANNED_TEXT_BYTES - scannedBytes;
      if (remainingBudget <= 0) {
        break;
      }
      if (entry.uncompressedSize > remainingBudget) {
        continue;
      }
      const fileBytes = await readBoundedZipEntryBytes(
        bytes,
        entry,
        remainingBudget,
      );
      scannedBytes += fileBytes.byteLength;
      scannedFiles += 1;
      if (!isTextBytes(fileBytes)) {
        continue;
      }
      const text = new TextDecoder().decode(fileBytes);
      scanners.scanText(text, `package:${entry.name}`, reasons);
      if (scanners.hasLocalPath(text)) {
        reasons.push(`package:${entry.name} must not contain local absolute paths`);
      }
    }
  } catch (error) {
    let message = "Failed to verify package ZIP contents";
    if (error instanceof Error && error.message.length > 0) {
      message = error.message;
    }
    reasons.push(message);
    return null;
  }

  const sha256 = await sha256Hex(bytes);
  return {
    bytes,
    sha256,
    byteSize: bytes.byteLength,
    fileCount: entries.length,
    totalUncompressedBytes: totalUncompressed,
    manifestPath: manifestEntry.name,
    readmeExcerpt,
  };
}

/**
 * 校验并重建 Skill / Plugin 双模式载荷（`github` 公开仓登记或 `zip` R2 托管包）。
 *
 * @param kind - `skill` 或 `plugin`
 * @param raw - 客户端提交的原始载荷对象
 * @param tags - 已校验的标签列表
 * @param scanners - 服务端安全扫描器
 * @param reasons - 阻断原因收集数组
 * @returns 干净白名单重建后的载荷对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildPackageSharePayload(
  kind: CommunitySharePackageKind,
  raw: Record<string, unknown>,
  tags: string[],
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Record<string, unknown> {
  const sourceMode = raw.sourceMode;
  if (sourceMode !== "github" && sourceMode !== "zip") {
    reasons.push("payload.sourceMode must be 'github' or 'zip'");
  }

  let name = "";
  if (typeof raw.name === "string") {
    name = raw.name.trim().slice(0, 120);
  }
  if (name.length === 0) {
    reasons.push(`payload.name is required for ${kind}`);
  }
  scanners.scanText(name, "payload.name", reasons);
  if (scanners.hasLocalPath(name)) {
    reasons.push("payload.name must not contain local absolute paths");
  }

  let fileCount = 0;
  if (
    typeof raw.fileCount === "number" &&
    Number.isInteger(raw.fileCount) &&
    raw.fileCount >= 1 &&
    raw.fileCount <= MAX_PACKAGE_FILES
  ) {
    fileCount = raw.fileCount;
  } else if (sourceMode === "github") {
    fileCount = 1;
  }

  let totalBytes = 0;
  if (
    typeof raw.totalBytes === "number" &&
    Number.isFinite(raw.totalBytes) &&
    raw.totalBytes >= 0 &&
    raw.totalBytes <= MAX_PACKAGE_UNCOMPRESSED_BYTES
  ) {
    totalBytes = Math.floor(raw.totalBytes);
  }

  const clean: Record<string, unknown> = {
    kind,
    sourceMode: sourceMode === "github" ? "github" : "zip",
    name,
    tags,
    fileCount,
    totalBytes,
  };

  if (typeof raw.safetySummary === "string" && raw.safetySummary.trim().length > 0) {
    const summary = raw.safetySummary.trim().slice(0, 240);
    scanners.scanText(summary, "payload.safetySummary", reasons);
    if (scanners.hasAdLink(summary)) {
      reasons.push("payload.safetySummary must not contain URLs or advertising links");
    }
    clean.safetySummary = summary;
  }

  if (typeof raw.readmeExcerpt === "string" && raw.readmeExcerpt.trim().length > 0) {
    const excerpt = raw.readmeExcerpt.trim().slice(0, MAX_README_EXCERPT_CHARS);
    scanners.scanText(excerpt, "payload.readmeExcerpt", reasons);
    if (scanners.hasLocalPath(excerpt)) {
      reasons.push("payload.readmeExcerpt must not contain local absolute paths");
    }
    clean.readmeExcerpt = excerpt;
  }

  if (sourceMode === "github") {
    if (
      typeof raw.github !== "object" ||
      raw.github === null ||
      Array.isArray(raw.github)
    ) {
      reasons.push("payload.github is required when sourceMode is github");
      return clean;
    }
    const gh = raw.github as Record<string, unknown>;
    if (typeof gh.repoUrl !== "string" || gh.repoUrl.trim().length === 0) {
      reasons.push("payload.github.repoUrl is required");
      return clean;
    }
    const rawRepoUrl = gh.repoUrl.trim();
    if (scanners.hasPrivateAddress(rawRepoUrl) || scanners.hasLocalPath(rawRepoUrl)) {
      reasons.push("payload.github.repoUrl must point to public github.com");
      return clean;
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawRepoUrl);
    } catch {
      reasons.push("payload.github.repoUrl must be a valid HTTPS URL");
      return clean;
    }
    if (
      parsedUrl.protocol !== "https:" ||
      parsedUrl.hostname.toLowerCase() !== "github.com" ||
      parsedUrl.username.length > 0 ||
      parsedUrl.password.length > 0 ||
      parsedUrl.port.length > 0 ||
      parsedUrl.search.length > 0 ||
      parsedUrl.hash.length > 0
    ) {
      reasons.push(
        "payload.github.repoUrl must be a clean public https://github.com/<owner>/<repo> URL without credentials or query parameters",
      );
      return clean;
    }
    const pathSegments = parsedUrl.pathname
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .split("/");
    if (pathSegments.length !== 2) {
      reasons.push("payload.github.repoUrl must be https://github.com/<owner>/<repo>");
      return clean;
    }
    const owner = pathSegments[0] ?? "";
    const repo = (pathSegments[1] ?? "").replace(/\.git$/i, "");
    if (!GITHUB_SLUG_PATTERN.test(owner) || !GITHUB_SLUG_PATTERN.test(repo)) {
      reasons.push("payload.github owner or repo contains invalid characters");
      return clean;
    }

    const cleanGithub: Record<string, unknown> = {
      repoUrl: `https://github.com/${owner}/${repo}`,
      owner,
      repo,
    };

    if (typeof gh.ref === "string" && gh.ref.trim().length > 0) {
      const ref = gh.ref.trim();
      if (
        ref.length > 120 ||
        ref.startsWith("-") ||
        ref.includes("..") ||
        /[\u0000-\u001f\u007f\\\s]/u.test(ref)
      ) {
        reasons.push("payload.github.ref is invalid");
      } else {
        cleanGithub.ref = ref;
      }
    }

    if (typeof gh.commit === "string" && gh.commit.trim().length > 0) {
      const commit = gh.commit.trim();
      if (!GIT_COMMIT_SHA_PATTERN.test(commit)) {
        reasons.push("payload.github.commit must be a 7-40 hex commit SHA");
      } else {
        cleanGithub.commit = commit.toLowerCase();
      }
    }

    if (typeof gh.packagePath === "string" && gh.packagePath.trim().length > 0) {
      const normalizedPath = normalizeSafeRelativeZipPath(
        gh.packagePath.trim(),
        "payload.github.packagePath",
      );
      if (normalizedPath.ok === false) {
        reasons.push(normalizedPath.error);
      } else {
        cleanGithub.packagePath = normalizedPath.path;
      }
    }

    clean.github = cleanGithub;
  }

  return clean;
}

/**
 * 将已通过服务端独立复验的 ZIP 包按版本号写入 R2（`community-shares/packages/<shareId>/v<version>/package.zip`）。
 *
 * @param env - Worker 环境变量
 * @param shareId - 12 位分享短 ID
 * @param version - 目标版本号
 * @param archive - 已验证的 ZIP 包字节与元数据
 * @returns R2 对象键
 * @throws {Error} 当 R2 写入绑定缺失或上传失败时抛出异常
 */
export async function storeSharePackageToR2(
  env: MarketEdgeEnv,
  shareId: string,
  version: number,
  archive: DecodedSharePackageArchive,
): Promise<string> {
  if (env.MARKET_BUCKET === undefined || env.MARKET_BUCKET.put === undefined) {
    throw new Error("R2 bucket write binding is required to store package archive");
  }
  const objectKey = `community-shares/packages/${shareId}/v${version}/package.zip`;
  await env.MARKET_BUCKET.put(objectKey, archive.bytes, {
    httpMetadata: {
      contentType: "application/zip",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });
  return objectKey;
}

/**
 * 从 `payload_json` 提取内部存储的 R2 包对象键（不存在返回 `null`）。
 *
 * @param payloadJson - D1 中存储的 `payload_json`
 * @returns R2 对象键或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function extractStoredPackageObjectKey(payloadJson: string): string | null {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    if (
      typeof parsed._archiveObjectKey === "string" &&
      parsed._archiveObjectKey.startsWith("community-shares/packages/")
    ) {
      return parsed._archiveObjectKey;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 强一致删除单个 R2 包对象（供 DELETE 鉴权删除使用）。
 *
 * @param env - Worker 环境变量
 * @param objectKey - R2 对象键
 * @returns 删除完成 Promise
 * @throws {Error} 当 R2 删除绑定缺失或删除失败时抛出异常
 */
export async function deleteSharePackageFromR2Strict(
  env: MarketEdgeEnv,
  objectKey: string | null,
): Promise<void> {
  if (objectKey === null) {
    return;
  }
  if (env.MARKET_BUCKET === undefined || env.MARKET_BUCKET.delete === undefined) {
    throw new Error(
      "R2 bucket delete binding is unavailable; refusing partial delete with orphaned package",
    );
  }
  await env.MARKET_BUCKET.delete(objectKey);
}

/**
 * 尽力删除单个 R2 包对象（供回滚或旧版本清理使用）。
 *
 * @param env - Worker 环境变量
 * @param objectKey - R2 对象键
 * @returns 清理完成 Promise
 * @throws {Error} 本函数不主动抛出异常
 */
export async function deleteSharePackageFromR2BestEffort(
  env: MarketEdgeEnv,
  objectKey: string | null,
): Promise<void> {
  if (
    objectKey === null ||
    env.MARKET_BUCKET === undefined ||
    env.MARKET_BUCKET.delete === undefined
  ) {
    return;
  }
  try {
    await env.MARKET_BUCKET.delete(objectKey);
  } catch {
    // 清理旧版本对象失败不阻断已成功提交的 D1 更新
  }
}

/**
 * 处理 `GET /v1/community/shares/package/:kind/:id`：返回受控 R2 ZIP 下载流及安全响应头与 SHA-256。
 *
 * @param pathname - 完整请求路径
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @returns ZIP 二进制响应或错误 JSON 响应
 * @throws {Error} 当 D1 或 R2 发生非预期错误时抛出异常
 */
export async function handleGetSharePackage(
  pathname: string,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
): Promise<Response> {
  const tail = pathname
    .slice("/v1/community/shares/package/".length)
    .replace(/\/+$/, "");
  const parts = tail.split("/");
  if (
    parts.length !== 2 ||
    !isPackageShareKind(parts[0] ?? "") ||
    !isValidShareId(parts[1] ?? "")
  ) {
    return new Response(JSON.stringify({ error: "Invalid package download path" }), {
      status: 400,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const kind = parts[0] as CommunitySharePackageKind;
  const shareId = parts[1];

  const row = await db
    .prepare("SELECT * FROM community_shares WHERE id = ? AND kind = ?")
    .bind(shareId, kind)
    .first<CommunityShareDbRow>();
  if (row === null) {
    return new Response(JSON.stringify({ error: "Package share not found" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const objectKey = extractStoredPackageObjectKey(row.payload_json);
  if (objectKey === null) {
    return new Response(
      JSON.stringify({ error: "This community share does not host a ZIP package" }),
      {
        status: 404,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }
  if (env.MARKET_BUCKET === undefined) {
    return new Response(JSON.stringify({ error: "Package bucket not configured" }), {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const object = await env.MARKET_BUCKET.get(objectKey);
  if (object === null) {
    return new Response(JSON.stringify({ error: "Package archive not found" }), {
      status: 404,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  let expectedSha256 = "";
  try {
    const parsed = JSON.parse(row.payload_json) as {
      packageArchive?: { sha256?: string };
    };
    if (typeof parsed.packageArchive?.sha256 === "string") {
      expectedSha256 = parsed.packageArchive.sha256;
    }
  } catch {
    expectedSha256 = "";
  }

  const body = await object.arrayBuffer();
  const headers: Record<string, string> = {
    "Content-Type": "application/zip",
    "Content-Disposition": `attachment; filename="${kind}-${shareId}-v${row.version}.zip"`,
    "Cache-Control": "public, max-age=300",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
  };
  if (expectedSha256.length > 0) {
    headers["X-Package-Sha256"] = expectedSha256;
  }

  return new Response(body, {
    status: 200,
    headers,
  });
}
