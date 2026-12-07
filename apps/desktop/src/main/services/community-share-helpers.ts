import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareImageMimeType,
  type CommunityShareMediaDraft,
  type CommunityShareRemotePreview,
  type CommunityShareScanIssue,
  type McpTransport,
} from "@prompthub/shared/types";
import {
  detectImageMimeFromMagicBytes,
  validateCommunityShareImageBytes,
} from "@prompthub/shared/utils/community-share-sanitizer";

/**
 * 将本地 MCP 传输协议映射为社区分享标准传输协议。
 *
 * @param transport - 本地 MCP 传输类型
 * @returns 社区分享协议值
 * @throws {Error} 本函数不主动抛出异常
 */
export function toShareMcpTransport(
  transport: McpTransport,
): "stdio" | "http" | "sse" {
  if (transport === "streamable-http") {
    return "http";
  }
  return transport;
}

/**
 * 将社区分享 MCP 传输协议还原为本地 `McpTransport`。
 *
 * @param transport - 社区分享协议值
 * @returns 本地 `McpTransport`
 * @throws {Error} 本函数不主动抛出异常
 */
export function fromShareMcpTransport(
  transport: "stdio" | "http" | "sse",
): McpTransport {
  if (transport === "http") {
    return "streamable-http";
  }
  return transport;
}

/**
 * 生成安全的文件名 slug，防止导出 `.zip` 出现路径穿越或非法字符。
 *
 * @param rawName - 原始资产名称
 * @returns 仅含小写字母数字与连字符的安全 slug
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeArchiveSlug(rawName: string): string {
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (normalized.length === 0) {
    return "package";
  }
  return normalized.slice(0, 48);
}

/**
 * 根据远端 MIME 类型推导本地图片文件扩展名。
 *
 * @param mimeType - 校验通过的图片 MIME 类型
 * @returns 扩展名（含前导点）
 * @throws {Error} 本函数不主动抛出异常
 */
export function extensionForMime(
  mimeType: CommunityShareImageMimeType,
): string {
  if (mimeType === "image/png") {
    return ".png";
  }
  if (mimeType === "image/jpeg") {
    return ".jpg";
  }
  if (mimeType === "image/webp") {
    return ".webp";
  }
  return ".gif";
}

/**
 * 从本地 Prompt 图片目录加载最多 4 张样例图片并校验魔数与 2MB 上限。
 *
 * @param imageNames - Prompt 关联图片文件名列表
 * @param imagesDir - 本地图片目录绝对路径
 * @returns 合法图片草稿数组与扫描问题数组
 * @throws {Error} 本函数不主动抛出异常
 */
export function loadPromptShareMediaDrafts(
  imageNames: string[] | undefined,
  imagesDir: string,
): { media: CommunityShareMediaDraft[]; issues: CommunityShareScanIssue[] } {
  const media: CommunityShareMediaDraft[] = [];
  const issues: CommunityShareScanIssue[] = [];
  if (!Array.isArray(imageNames) || imageNames.length === 0) {
    return { media, issues };
  }
  const root = path.resolve(imagesDir);
  if (imageNames.length > COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT) {
    issues.push({
      code: "MEDIA_TRUNCATED_WARNING",
      severity: "warning",
      field: "media",
      message: `最多支持上传 ${COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT} 张样例图，超出部分将不会上传`,
    });
  }
  const selected = imageNames.slice(0, COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT);
  for (const rawName of selected) {
    const safeName = path.basename(rawName);
    const fullPath = path.resolve(root, safeName);
    if (!fullPath.startsWith(`${root}${path.sep}`) || !fs.existsSync(fullPath)) {
      issues.push({
        code: "MEDIA_FILE_MISSING",
        severity: "warning",
        field: "media",
        message: `样例图片不存在，已跳过：${safeName}`,
      });
      continue;
    }
    const bytes = new Uint8Array(fs.readFileSync(fullPath));
    const detected = detectImageMimeFromMagicBytes(bytes);
    if (detected === null) {
      issues.push({
        code: "MEDIA_UNSUPPORTED_FORMAT",
        severity: "error",
        field: "media",
        message: `样例图片格式不受支持：${safeName}`,
      });
      continue;
    }
    const checkErr = validateCommunityShareImageBytes(bytes, detected);
    if (checkErr !== null) {
      issues.push({
        code: "MEDIA_VALIDATION_FAILED",
        severity: "error",
        field: "media",
        message: `${safeName}: ${checkErr}`,
      });
      continue;
    }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    media.push({
      filename: safeName,
      mimeType: detected,
      base64Data: Buffer.from(bytes).toString("base64"),
      sizeBytes: bytes.byteLength,
      sha256,
    });
  }
  return { media, issues };
}

/**
 * 下载并按 SHA-256 与魔数强校验社区分享样例图片后写入本地图片目录。
 *
 * @param preview - 远端社区分享预览
 * @param imagesDir - 本地图片目录
 * @param fetchFn - 网络请求实现
 * @returns 已保存的本地图片文件名数组
 * @throws {Error} 当下载失败、格式非法或 SHA-256 不匹配时抛出异常
 */
export async function downloadVerifiedRemoteImages(
  preview: CommunityShareRemotePreview,
  imagesDir: string,
  fetchFn: typeof fetch,
): Promise<string[]> {
  const savedNames: string[] = [];
  if (preview.media.length === 0) {
    return savedNames;
  }
  const targetDir = path.resolve(imagesDir);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const item of preview.media.slice(0, COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT)) {
    const response = await fetchFn(item.url, { method: "GET" });
    if (!response.ok) {
      throw new Error(
        `Failed to download share media ${item.filename}: HTTP ${response.status}`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const validationErr = validateCommunityShareImageBytes(bytes, item.mimeType);
    if (validationErr !== null) {
      throw new Error(
        `Downloaded media ${item.filename} failed validation: ${validationErr}`,
      );
    }
    const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== item.sha256.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for share media ${item.filename}`);
    }
    const fileName = `share-${preview.shareId}-${actualSha.slice(0, 12)}${extensionForMime(item.mimeType)}`;
    fs.writeFileSync(path.join(targetDir, fileName), bytes);
    savedNames.push(fileName);
  }
  return savedNames;
}
