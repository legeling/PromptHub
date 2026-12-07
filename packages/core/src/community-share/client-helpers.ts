import crypto from "node:crypto";
import type { CommunitySharePayload } from "@prompthub/shared/types";

/**
 * 规范化并校验边缘社区分享服务根地址，未配置或协议不合法时直接报错拒绝。
 *
 * @param rawBaseUrl - 原始根地址
 * @returns 去除末尾斜杠的规范 URL
 * @throws {Error} 当未配置合法的 `https://` / `http://` 根地址时抛出异常
 */
export function assertValidEdgeBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) {
    throw new Error(
      "Community share Edge API URL is not configured. Configure edgeBaseUrl in Market preferences first.",
    );
  }
  return trimmed;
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
  try {
    const body = (await response.json()) as {
      error?: string;
      reasons?: string[];
    };
    if (Array.isArray(body.reasons) && body.reasons.length > 0) {
      return `${body.error ?? "Validation failed"}: ${body.reasons.join("; ")}`;
    }
    if (typeof body.error === "string" && body.error.trim().length > 0) {
      return body.error;
    }
  } catch {
    // 非 JSON 错误体直接回落状态码提示
  }
  return `Community share request failed with HTTP ${response.status}`;
}
