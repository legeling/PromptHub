import crypto from "node:crypto";
import type { CommunitySharePayload } from "@prompthub/shared/types";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * 校验并规范化边缘社区分享服务根地址与 Origin。
 * 生产环境强制要求 `https://`，仅对本地回环测试地址（`localhost` / `127.0.0.1` / `[::1]`）放行 `http://`，
 * 并禁止服务根地址携带内嵌 `username:password@`。
 *
 * @param rawBaseUrl - 原始根地址
 * @returns 规范化的根地址（去尾斜杠）与标准 Origin
 * @throws {Error} 当未配置、协议不安全、含内嵌凭据或格式非法时抛出异常
 */
export function resolveSecureEdgeEndpoint(rawBaseUrl: string): {
  baseUrl: string;
  serviceOrigin: string;
} {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) {
    throw new Error(
      "Community share Edge API URL is not configured. Configure edgeBaseUrl in Market preferences first.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid community share Edge API URL: ${rawBaseUrl}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(
      "Community share Edge API URL must not contain embedded credentials",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === "https:";
  const isLocalLoopbackHttp =
    parsed.protocol === "http:" && LOOPBACK_HOSTS.has(hostname);
  if (!isHttps && !isLocalLoopbackHttp) {
    throw new Error(
      `Community share Edge API requires HTTPS (plain HTTP is only allowed for loopback hosts): ${parsed.origin}`,
    );
  }
  return {
    baseUrl: trimmed,
    serviceOrigin: parsed.origin,
  };
}

/**
 * 规范化并校验边缘社区分享服务根地址，返回去尾斜杠的安全 URL。
 *
 * @param rawBaseUrl - 原始根地址
 * @returns 去除末尾斜杠的规范 URL
 * @throws {Error} 当地址未配置或不符合 HTTPS / 本地回环策略时抛出异常
 */
export function assertValidEdgeBaseUrl(rawBaseUrl: string): string {
  return resolveSecureEdgeEndpoint(rawBaseUrl).baseUrl;
}

/**
 * 计算分享内容稳定摘要（SHA-256），用于前端检测本地资产自上次分享后是否发生漂移。
 *
 * @param title - 标题
 * @param description - 简介
 * @param license - 协议
 * @param payload - 脱敏载荷
 * @returns 64 位小写十六进制 SHA-256 摘要
 * @throws {Error} 本函数不主动抛出异常
 */
export function computeShareContentDigest(
  title: string,
  description: string,
  license: string,
  payload: CommunitySharePayload,
): string {
  const canonical = JSON.stringify({
    title: title.trim(),
    description: description.trim(),
    license,
    payload,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * 提取远端接口错误文本。
 *
 * @param response - HTTP 响应
 * @returns 人类可读错误信息
 * @throws {Error} 本函数不主动抛出异常
 */
export async function readRemoteErrorMessage(
  response: Response,
): Promise<string> {
  const statusTag = `HTTP ${response.status}`;
  const isServerError = response.status >= 500 && response.status < 600;
  try {
    const body = (await response.json()) as {
      error?: string;
      reasons?: string[];
    };
    if (Array.isArray(body.reasons) && body.reasons.length > 0) {
      const base = `${body.error ?? "Validation failed"}: ${body.reasons.join("; ")}`;
      if (isServerError && !base.includes(statusTag)) {
        return `${base} (${statusTag})`;
      }
      return base;
    }
    if (typeof body.error === "string" && body.error.trim().length > 0) {
      if (isServerError && !body.error.includes(statusTag)) {
        return `${body.error} (${statusTag})`;
      }
      return body.error;
    }
  } catch {
    // 非 JSON 错误体直接回落状态码提示
  }
  return `Community share request failed with ${statusTag}`;
}
