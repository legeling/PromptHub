import crypto from "node:crypto";
import type {
  CommunityShareCatalogKind,
  CommunityShareLocalRecord,
  CommunitySharePayload,
} from "@prompthub/shared/types";

import type { CommunityShareLocalStore } from "./local-store";
import { CommunityShareLocalStoreError } from "./store-lock";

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

/**
 * 在远端创建分享成功后尝试落盘本地台账；若写盘异常，立即用刚返回的管理 Token 自动撤回远端条目，
 * 避免产生无法由本机下架的孤立公开投稿，同时严禁在错误消息或详情中泄露明文 Token。
 */
export async function persistCreatedShareWithRollback(params: {
  localStore: CommunityShareLocalStore;
  publicRecord: CommunityShareLocalRecord;
  token: string;
  endpointBaseUrl: string;
  kind: CommunityShareCatalogKind;
  requestWithTimeout: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<CommunityShareLocalRecord> {
  try {
    return params.localStore.upsertAuthoredRecord(
      params.publicRecord,
      params.token,
    );
  } catch (persistError) {
    const persistMessage =
      persistError instanceof Error ? persistError.message : String(persistError);
    let rollbackOk = false;
    let rollbackErrorMessage = "";
    try {
      const rollbackResponse = await params.requestWithTimeout(
        `${params.endpointBaseUrl}/v1/community/shares/${params.kind}/${params.publicRecord.shareId}`,
        {
          method: "DELETE",
          redirect: "error",
          headers: { Authorization: `Bearer ${params.token}` },
        },
      );
      if (rollbackResponse.ok || rollbackResponse.status === 404) {
        rollbackOk = true;
      } else {
        rollbackErrorMessage = await readRemoteErrorMessage(rollbackResponse);
      }
    } catch (rollbackError) {
      rollbackErrorMessage =
        rollbackError instanceof Error
          ? rollbackError.message
          : String(rollbackError);
    }

    if (rollbackOk) {
      throw new CommunityShareLocalStoreError(
        `本地分享台账写入失败（${persistMessage}）；已自动从社区商店撤回刚创建的投稿（${params.publicRecord.shareId}），未留下孤立公开条目，修复本地存储权限后可安全重试`,
        {
          rollbackStatus: "rolled_back",
          remoteShareId: params.publicRecord.shareId,
          cause: persistError,
        },
      );
    }

    throw new CommunityShareLocalStoreError(
      `远端投稿已创建（shareId: ${params.publicRecord.shareId}，${params.publicRecord.shareUrl}），但本地分享台账写入失败（${persistMessage}），且自动撤回失败（${rollbackErrorMessage || "未知错误"}）；请勿盲目重复发布，先修复本地存储权限并核对远端状态`,
      {
        rollbackStatus: "rollback_failed",
        remoteShareId: params.publicRecord.shareId,
        remoteShareUrl: params.publicRecord.shareUrl,
        cause: persistError,
      },
    );
  }
}

/**
 * 远端更新成功后同步写入本地台账；若落盘失败，明确区分本地存储错误并回报真实远端版本号。
 */
export function persistUpdatedShareOrThrow(params: {
  localStore: CommunityShareLocalStore;
  shareId: string;
  remoteVersion: number;
  patch: Partial<CommunityShareLocalRecord>;
}): CommunityShareLocalRecord {
  let saved: CommunityShareLocalRecord | null;
  try {
    saved = params.localStore.updateAuthoredRecord(params.shareId, params.patch);
  } catch (persistError) {
    const persistMessage =
      persistError instanceof Error ? persistError.message : String(persistError);
    throw new CommunityShareLocalStoreError(
      `远端分享 ${params.shareId} 已更新至 v${params.remoteVersion}，但本地分享台账更新失败（${persistMessage}）；原有管理凭据未丢失，修复权限后可重新执行更新同步台账`,
      {
        rollbackStatus: "not_applicable",
        remoteShareId: params.shareId,
        remoteVersion: params.remoteVersion,
        cause: persistError,
      },
    );
  }
  if (saved === null) {
    throw new CommunityShareLocalStoreError(
      `远端分享 ${params.shareId} 已更新至 v${params.remoteVersion}，但本地分享记录已不存在`,
      {
        rollbackStatus: "not_applicable",
        remoteShareId: params.shareId,
        remoteVersion: params.remoteVersion,
      },
    );
  }
  return saved;
}

/**
 * 远端下架成功后清理本地台账记录；若落盘失败，明确回报远端已下架及后续重试清理指引。
 */
export function removePersistedShareOrThrow(
  localStore: CommunityShareLocalStore,
  shareId: string,
): void {
  try {
    localStore.removeAuthoredRecord(shareId);
  } catch (persistError) {
    const persistMessage =
      persistError instanceof Error ? persistError.message : String(persistError);
    throw new CommunityShareLocalStoreError(
      `远端分享 ${shareId} 已下架，但本地分享台账清理失败（${persistMessage}）；修复权限后可重新执行 remove 完成本地清理`,
      {
        rollbackStatus: "not_applicable",
        remoteShareId: shareId,
        cause: persistError,
      },
    );
  }
}
