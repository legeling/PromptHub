import crypto from "node:crypto";

import type {
  CommunityPackageShareKind,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunitySharePackagePayload,
  CommunitySharePackageRemoteDetail,
  CommunitySharePublishResult,
  CommunityShareVisibility,
} from "@prompthub/shared/types";
import {
  buildCommunityShareDeepLink,
  isCommunityPackageShareKind,
  isValidCommunityShareId,
} from "@prompthub/shared/utils/community-share-deep-link";
import {
  persistCreatedShareWithRollback,
  persistUpdatedShareOrThrow,
  readRemoteErrorMessage,
  resolveSecureEdgeEndpoint,
} from "./client-helpers";
import type { CommunityShareLocalStore } from "./local-store";

/** 发布 Skill / Plugin 社区分享的已预检输入。 */
export interface PublishPreparedPackageShareInput {
  kind: CommunityPackageShareKind;
  assetId: string;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  tags: string[];
  payload: CommunitySharePackagePayload;
  packageZipBase64?: string;
  sourceDigest?: string;
}

/** 更新已发布 Skill / Plugin 社区分享的已预检输入。 */
export interface UpdatePreparedPackageShareInput
  extends PublishPreparedPackageShareInput {
  shareId: string;
}

/** 包级社区分享 HTTP 请求器依赖。 */
export interface PackageShareClientContext {
  resolveEdgeBaseUrl: () => string;
  localStore: CommunityShareLocalStore;
  requestWithTimeout: (url: string, init: RequestInit) => Promise<Response>;
}

/**
 * 计算包级社区分享的确定性内容摘要，用于判断本地包是否有未同步的改动。
 *
 * @param title - 展示标题
 * @param description - 简介
 * @param license - 开源协议
 * @param payload - 包载荷
 * @param contentSignature - 可选本地目录内容指纹
 * @returns SHA-256 十六进制摘要
 * @throws {Error} 本函数不主动抛出异常
 */
export function computePackageShareContentDigest(
  title: string,
  description: string,
  license: string,
  payload: CommunitySharePackagePayload,
  contentSignature?: string,
): string {
  const canonical = JSON.stringify({
    title,
    description,
    license,
    payload,
    contentSignature: contentSignature ?? "",
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * 发布 Skill / Plugin 到 PromptHub 社区商店（支持 GitHub 公开源登记与 R2 安检 ZIP 直传双模式）。
 *
 * @param ctx - 客户端请求上下文
 * @param input - 已通过本地预检的包分享参数
 * @returns 发布结果（含本地公开记录、分享链接与版本号）
 * @throws {Error} 当参数非法、远端返回错误或响应结构异常时抛出异常
 */
export async function executePublishPackageShare(
  ctx: PackageShareClientContext,
  input: PublishPreparedPackageShareInput,
): Promise<CommunitySharePublishResult> {
  if (!isCommunityPackageShareKind(input.kind)) {
    throw new Error(`Unsupported package share kind: ${String(input.kind)}`);
  }
  const endpoint = resolveSecureEdgeEndpoint(ctx.resolveEdgeBaseUrl());
  ctx.localStore.assertWritable?.();
  const requestBody: Record<string, unknown> = {
    title: input.title,
    description: input.description,
    author: input.author,
    license: input.license,
    visibility: input.visibility,
    tags: input.tags,
    payload: input.payload,
  };
  if (
    input.payload.sourceMode === "zip" &&
    typeof input.packageZipBase64 === "string" &&
    input.packageZipBase64.length > 0
  ) {
    requestBody.packageZipBase64 = input.packageZipBase64;
  }

  const response = await ctx.requestWithTimeout(
    `${endpoint.baseUrl}/v1/community/shares/${input.kind}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    },
  );
  if (!response.ok) {
    throw new Error(await readRemoteErrorMessage(response));
  }

  const created = (await response.json()) as {
    shareId: string;
    token: string;
    version: number;
    shareUrl: string;
    deepLinkUrl: string;
    createdAt: string;
    updatedAt: string;
  };
  if (
    !isValidCommunityShareId(created.shareId) ||
    typeof created.token !== "string" ||
    created.token.trim().length === 0
  ) {
    throw new Error("Invalid response returned by community share server");
  }

  const contentDigest = computePackageShareContentDigest(
    input.title,
    input.description,
    input.license,
    input.payload,
    input.sourceDigest,
  );
  const publicRecord: CommunityShareLocalRecord = {
    shareId: created.shareId,
    kind: input.kind,
    assetId: input.assetId,
    version: created.version,
    visibility: input.visibility,
    title: input.title,
    description: input.description,
    tags: [...input.tags],
    author: input.author,
    license: input.license,
    shareUrl: created.shareUrl,
    deepLinkUrl: created.deepLinkUrl,
    serviceOrigin: endpoint.serviceOrigin,
    contentDigest,
    sourceDigest: input.sourceDigest,
    packageSourceMode: input.payload.sourceMode,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  };
  const saved = await persistCreatedShareWithRollback({
    localStore: ctx.localStore,
    publicRecord,
    token: created.token,
    endpointBaseUrl: endpoint.baseUrl,
    kind: input.kind,
    requestWithTimeout: ctx.requestWithTimeout,
  });

  return {
    record: { ...saved, hasPendingChanges: false },
    shareUrl: saved.shareUrl,
    deepLinkUrl: saved.deepLinkUrl,
    version: saved.version,
    redactions: [],
  };
}

/**
 * 更新已发布的 Skill / Plugin 社区商店条目（严格校验本地作者管理 Token 与服务源一致性）。
 *
 * @param ctx - 客户端请求上下文
 * @param input - 更新参数（含 shareId 与最新包载荷/可选新 ZIP）
 * @returns 更新后的发布结果
 * @throws {Error} 当 shareId 非法、缺少管理 Token、服务源不一致或远端拒绝时抛出异常
 */
export async function executeUpdatePackageShare(
  ctx: PackageShareClientContext,
  input: UpdatePreparedPackageShareInput,
): Promise<CommunitySharePublishResult> {
  if (!isCommunityPackageShareKind(input.kind) || !isValidCommunityShareId(input.shareId)) {
    throw new Error("Invalid package share kind or shareId");
  }
  const authContext = ctx.localStore.getManagementAuthContext(input.shareId);
  if (authContext === null) {
    throw new Error(
      "Management token not found on this device; cannot update this community package",
    );
  }
  const endpoint = resolveSecureEdgeEndpoint(ctx.resolveEdgeBaseUrl());
  if (
    !authContext.serviceOrigin ||
    authContext.serviceOrigin !== endpoint.serviceOrigin
  ) {
    throw new Error(
      `Refusing to send management token to mismatched service origin (expected ${authContext.serviceOrigin ?? "unknown"}, got ${endpoint.serviceOrigin})`,
    );
  }
  ctx.localStore.assertWritable?.();

  const requestBody: Record<string, unknown> = {
    title: input.title,
    description: input.description,
    author: input.author,
    license: input.license,
    visibility: input.visibility,
    tags: input.tags,
    payload: input.payload,
  };
  if (
    input.payload.sourceMode === "zip" &&
    typeof input.packageZipBase64 === "string" &&
    input.packageZipBase64.length > 0
  ) {
    requestBody.packageZipBase64 = input.packageZipBase64;
  }

  const response = await ctx.requestWithTimeout(
    `${endpoint.baseUrl}/v1/community/shares/${input.kind}/${input.shareId}`,
    {
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authContext.token}`,
      },
      body: JSON.stringify(requestBody),
    },
  );
  if (!response.ok) {
    throw new Error(await readRemoteErrorMessage(response));
  }

  const updated = (await response.json()) as {
    version: number;
    shareUrl: string;
    deepLinkUrl: string;
    updatedAt: string;
  };
  const contentDigest = computePackageShareContentDigest(
    input.title,
    input.description,
    input.license,
    input.payload,
    input.sourceDigest,
  );
  const saved = persistUpdatedShareOrThrow({
    localStore: ctx.localStore,
    shareId: input.shareId,
    remoteVersion: updated.version,
    patch: {
      title: input.title,
      description: input.description,
      tags: [...input.tags],
      author: input.author,
      license: input.license,
      visibility: input.visibility,
      version: updated.version,
      shareUrl: updated.shareUrl,
      deepLinkUrl: updated.deepLinkUrl,
      contentDigest,
      sourceDigest: input.sourceDigest,
      packageSourceMode: input.payload.sourceMode,
      updatedAt: updated.updatedAt,
    },
  });

  return {
    record: { ...saved, hasPendingChanges: false },
    shareUrl: saved.shareUrl,
    deepLinkUrl: saved.deepLinkUrl,
    version: saved.version,
    redactions: [],
  };
}

/**
 * 拉取单条社区 Skill / Plugin 分享详情（含下载端点与 SHA-256 校验元数据），并附带本地既有导入记录。
 *
 * @param ctx - 客户端请求上下文
 * @param kind - `skill` 或 `plugin`
 * @param shareId - 社区分享短 ID
 * @returns 完整的社区包详情对象
 * @throws {Error} 当参数非法、远端返回错误或身份不匹配时抛出异常
 */
export async function executeFetchPackageShareDetail(
  ctx: PackageShareClientContext,
  kind: CommunityPackageShareKind,
  shareId: string,
): Promise<CommunitySharePackageRemoteDetail> {
  if (!isCommunityPackageShareKind(kind) || !isValidCommunityShareId(shareId)) {
    throw new Error("Invalid package share kind or shareId");
  }
  const endpoint = resolveSecureEdgeEndpoint(ctx.resolveEdgeBaseUrl());
  const response = await ctx.requestWithTimeout(
    `${endpoint.baseUrl}/v1/community/shares/${kind}/${shareId}`,
    { method: "GET" },
  );
  if (!response.ok) {
    throw new Error(await readRemoteErrorMessage(response));
  }

  const remote = (await response.json()) as Omit<
    CommunitySharePackageRemoteDetail,
    "existingImport"
  >;
  if (
    !isValidCommunityShareId(remote.shareId) ||
    remote.shareId !== shareId ||
    remote.kind !== kind
  ) {
    throw new Error(
      `Remote package share identity mismatch (expected ${kind}/${shareId}, got ${String(remote.kind)}/${String(remote.shareId)})`,
    );
  }
  if (
    typeof remote.version !== "number" ||
    !Number.isInteger(remote.version) ||
    remote.version < 1
  ) {
    throw new Error("Remote package share returned an invalid version number");
  }
  if (
    !remote.payload ||
    remote.payload.kind !== kind ||
    (remote.payload.sourceMode !== "github" && remote.payload.sourceMode !== "zip")
  ) {
    throw new Error("Remote package share returned an invalid package payload");
  }

  const imported = ctx.localStore.findImportedSource(kind, shareId);
  let existingImport: CommunitySharePackageRemoteDetail["existingImport"];
  if (imported !== null) {
    existingImport = {
      assetId: imported.assetId,
      importedVersion: imported.importedVersion,
      hasUpdate: remote.version > imported.importedVersion,
    };
  }

  return {
    ...remote,
    deepLinkUrl: buildCommunityShareDeepLink(kind, shareId),
    existingImport,
  };
}
