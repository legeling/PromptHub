import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveSecureEdgeEndpoint } from "@prompthub/core";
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
 * 根据远端 MIME 类型推导本地图片文件扩展名（受控白名单映射）。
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
 * 校验远端样例图 URL 与当前社区分享服务严格同源且不含内嵌凭据，防止 SSRF 与跨域重定向。
 *
 * @param rawMediaUrl - 远端返回的媒体路径或 URL
 * @param expectedBaseUrl - 当前配置的社区分享边缘服务根 URL
 * @returns 同源可信的完整请求 URL 字符串
 * @throws {Error} 当目标 URL 跨域、协议不安全或格式非法时抛出异常
 */
export function resolveSameOriginMediaUrl(
  rawMediaUrl: string,
  expectedBaseUrl: string,
): string {
  const endpoint = resolveSecureEdgeEndpoint(expectedBaseUrl);
  const trimmed = rawMediaUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("Remote share media URL is empty");
  }
  let resolved: URL;
  try {
    if (trimmed.startsWith("/")) {
      resolved = new URL(trimmed, endpoint.serviceOrigin);
    } else {
      resolved = new URL(trimmed);
    }
  } catch {
    throw new Error(`Invalid remote share media URL: ${rawMediaUrl}`);
  }
  if (resolved.username.length > 0 || resolved.password.length > 0) {
    throw new Error("Remote share media URL must not contain embedded credentials");
  }
  if (resolved.origin !== endpoint.serviceOrigin) {
    throw new Error(
      `Refusing cross-origin media download (expected ${endpoint.serviceOrigin}, got ${resolved.origin})`,
    );
  }
  return resolved.toString();
}

/**
 * 以流式字节计数方式读取 HTTP 响应体，超过 `maxBytes` 立即取消流并报错，防止大响应耗尽内存。
 *
 * @param response - HTTP 响应对象
 * @param maxBytes - 最大允许字节数
 * @param label - 错误上下文标签
 * @returns 校验通过的字节数组
 * @throws {Error} 当声明体积或流式累计字节数超过 `maxBytes` 时抛出异常
 */
async function readResponseBytesWithCap(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (response.body !== null) {
        try {
          await response.body.cancel();
        } catch {
          // 忽略取消流二次异常
        }
      }
      throw new Error(
        `Media ${label} exceeds max allowed ${maxBytes} bytes (declared ${declared})`,
      );
    }
  }

  if (response.body !== null) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) {
          break;
        }
        const chunk = step.value;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error(
            `Media ${label} exceeded max allowed ${maxBytes} bytes during stream read`,
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Media ${label} exceeds max allowed ${maxBytes} bytes (${buffer.byteLength})`,
    );
  }
  return new Uint8Array(buffer);
}

/**
 * 下载并强校验社区分享样例图片后以本地随机 UUID 文件名落盘。
 * 强制校验同源、禁止重定向（`redirect: "error"`）、流式 2MB 封顶、魔数与 SHA-256 完整性。
 *
 * @param preview - 远端社区分享预览
 * @param imagesDir - 本地图片目录
 * @param fetchFn - 网络请求实现
 * @param expectedBaseUrl - 当前社区分享边缘服务根地址（用于同源校验防 SSRF）
 * @returns 已保存的本地图片文件名数组
 * @throws {Error} 当跨域、重定向、超限、下载失败、格式非法或 SHA-256 不匹配时抛出异常
 */
export async function downloadVerifiedRemoteImages(
  preview: CommunityShareRemotePreview,
  imagesDir: string,
  fetchFn: typeof fetch,
  expectedBaseUrl: string,
): Promise<string[]> {
  const savedNames: string[] = [];
  if (preview.media.length === 0) {
    return savedNames;
  }
  const targetDir = path.resolve(imagesDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const writtenPaths: string[] = [];
  try {
    for (const item of preview.media.slice(0, COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT)) {
      const safeUrl = resolveSameOriginMediaUrl(item.url, expectedBaseUrl);
      const response = await fetchFn(safeUrl, {
        method: "GET",
        redirect: "error",
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Refusing redirect while downloading share media ${item.filename}`);
      }
      if (!response.ok) {
        throw new Error(
          `Failed to download share media ${item.filename}: HTTP ${response.status}`,
        );
      }
      const bytes = await readResponseBytesWithCap(
        response,
        COMMUNITY_SHARE_LIMITS.MAX_IMAGE_BYTES,
        item.filename,
      );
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
      const localSafeName = `share-img-${crypto.randomUUID()}${extensionForMime(item.mimeType)}`;
      const localFullPath = path.join(targetDir, localSafeName);
      fs.writeFileSync(localFullPath, bytes);
      writtenPaths.push(localFullPath);
      savedNames.push(localSafeName);
    }
    return savedNames;
  } catch (error) {
    for (const writtenPath of writtenPaths) {
      try {
        fs.unlinkSync(writtenPath);
      } catch {
        // 清理临时落盘图片失败不覆盖原始错误
      }
    }
    throw error;
  }
}
