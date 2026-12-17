import type {
  CommunityPackageShareKind,
  CommunityShareCatalogKind,
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareListResponse,
  CommunityShareLocalRecord,
  CommunityShareMcpRedaction,
  CommunityShareMediaDraft,
  CommunitySharePackageRemoteDetail,
  CommunitySharePayload,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  CommunityShareSort,
  CommunityShareVisibility,
} from "@prompthub/shared/types";
import {
  buildCommunityShareDeepLink,
  isCommunityShareCatalogKind,
  isCommunityShareKind,
  isValidCommunityShareId,
} from "@prompthub/shared/utils/community-share-deep-link";
import { validateCommunityShareSubmission } from "@prompthub/shared/utils/community-share-sanitizer";
import {
  computeShareContentDigest,
  persistCreatedShareWithRollback,
  persistUpdatedShareOrThrow,
  readRemoteErrorMessage,
  removePersistedShareOrThrow,
  resolveSecureEdgeEndpoint,
} from "./client-helpers";
import type { CommunityShareLocalStore } from "./local-store";
import {
  executeFetchPackageShareDetail,
  executePublishPackageShare,
  executeUpdatePackageShare,
  type PublishPreparedPackageShareInput,
  type UpdatePreparedPackageShareInput,
} from "./package-client";

export { computeShareContentDigest };

const DEFAULT_TIMEOUT_MS = 15_000;

/** 社区分享客户端构造选项。 */
export interface CommunityShareClientOptions {
  resolveEdgeBaseUrl: () => string;
  localStore: CommunityShareLocalStore;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/** 发布轨道 B 资产参数。 */
export interface PublishPreparedShareInput {
  kind: CommunityShareKind;
  assetId: string;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  payload: CommunitySharePayload;
  media: CommunityShareMediaDraft[];
  redactions: CommunityShareMcpRedaction[];
  sourceDigest?: string;
}

/** 更新已发布轨道 B 资产参数。 */
export interface UpdatePreparedShareInput {
  shareId: string;
  kind: CommunityShareKind;
  assetId: string;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  payload: CommunitySharePayload;
  media?: CommunityShareMediaDraft[];
  redactions: CommunityShareMcpRedaction[];
  sourceDigest?: string;
}

/** 社区公开目录查询参数。 */
export interface ListRemoteSharesInput {
  kind: CommunityShareCatalogKind;
  sort?: CommunityShareSort;
  query?: string;
  page?: number;
  pageSize?: number;
}

/** 社区分享核心客户端接口（轨道 B 与轨道 A 统一入口）。 */
export interface CommunityShareClient {
  computeContentDigest: (
    title: string,
    description: string,
    license: string,
    payload: CommunitySharePayload,
  ) => string;
  publishShare: (
    input: PublishPreparedShareInput,
  ) => Promise<CommunitySharePublishResult>;
  updateShare: (
    input: UpdatePreparedShareInput,
  ) => Promise<CommunitySharePublishResult>;
  publishPackageShare: (
    input: PublishPreparedPackageShareInput,
  ) => Promise<CommunitySharePublishResult>;
  updatePackageShare: (
    input: UpdatePreparedPackageShareInput,
  ) => Promise<CommunitySharePublishResult>;
  unpublishShare: (shareId: string) => Promise<void>;
  fetchSharePreview: (
    kind: CommunityShareKind,
    shareId: string,
  ) => Promise<CommunityShareRemotePreview>;
  fetchPackageShareDetail: (
    kind: CommunityPackageShareKind,
    shareId: string,
  ) => Promise<CommunitySharePackageRemoteDetail>;
  listCommunityShares: (
    input: ListRemoteSharesInput,
  ) => Promise<CommunityShareListResponse>;
  likeShare: (
    kind: CommunityShareCatalogKind,
    shareId: string,
    deviceHash: string,
    unlike?: boolean,
  ) => Promise<{ liked: boolean; likes: number }>;
  reportShareUse: (
    kind: CommunityShareCatalogKind,
    shareId: string,
    deviceHash: string,
  ) => Promise<{ uses: number }>;
  reportShareAbuse: (
    kind: CommunityShareCatalogKind,
    shareId: string,
    deviceHash: string,
    reason: string,
    details?: string,
  ) => Promise<{ reported: boolean; reports: number }>;
}

/**
 * 创建轨道 B 社区分享核心 HTTP 客户端（对接 market-edge Worker 与本地 `0600` 存储）。
 *
 * @param options - 根地址解析器、本地私有存储与可选自定义 `fetchFn`
 * @returns `CommunityShareClient` 实例
 * @throws {Error} 本函数不主动抛出异常
 */
export function createCommunityShareClient(
  options: CommunityShareClientOptions,
): CommunityShareClient {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const requestWithTimeout = async (
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchFn(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    computeContentDigest: computeShareContentDigest,

    publishShare: async (input: PublishPreparedShareInput) => {
      const validation = validateCommunityShareSubmission({
        kind: input.kind,
        title: input.title,
        description: input.description,
        author: input.author,
        license: input.license,
        payload: input.payload,
        mediaCount: input.media.length,
      });
      if (validation.blocked) {
        throw new Error(
          `Share blocked by security check: ${validation.blockingReasons.join("; ")}`,
        );
      }

      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      options.localStore.assertWritable?.();
      const response = await requestWithTimeout(
        `${endpoint.baseUrl}/v1/community/shares/${input.kind}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: input.title,
            description: input.description,
            author: input.author,
            license: input.license,
            visibility: input.visibility,
            tags: input.payload.tags,
            payload: input.payload,
            media: input.media.map((item) => ({
              filename: item.filename,
              mimeType: item.mimeType,
              base64Data: item.base64Data,
              caption: item.caption,
            })),
          }),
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
      if (!isValidCommunityShareId(created.shareId) || typeof created.token !== "string") {
        throw new Error("Invalid response returned by community share server");
      }

      const contentDigest = computeShareContentDigest(
        input.title,
        input.description,
        input.license,
        input.payload,
      );
      const publicRecord: CommunityShareLocalRecord = {
        shareId: created.shareId,
        kind: input.kind,
        assetId: input.assetId,
        version: created.version,
        visibility: input.visibility,
        title: input.title,
        description: input.description,
        tags: [...(input.payload.tags ?? [])],
        author: input.author,
        license: input.license,
        shareUrl: created.shareUrl,
        deepLinkUrl: created.deepLinkUrl,
        serviceOrigin: endpoint.serviceOrigin,
        contentDigest,
        sourceDigest: input.sourceDigest,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      };
      const saved = await persistCreatedShareWithRollback({
        localStore: options.localStore,
        publicRecord,
        token: created.token,
        endpointBaseUrl: endpoint.baseUrl,
        kind: input.kind,
        requestWithTimeout,
      });

      return {
        record: { ...saved, hasPendingChanges: false },
        shareUrl: saved.shareUrl,
        deepLinkUrl: saved.deepLinkUrl,
        version: saved.version,
        redactions: input.redactions,
      };
    },

    updateShare: async (input: UpdatePreparedShareInput) => {
      if (!isValidCommunityShareId(input.shareId)) {
        throw new Error(`Invalid shareId: ${input.shareId}`);
      }
      const authContext = options.localStore.getManagementAuthContext(
        input.shareId,
      );
      if (authContext === null) {
        throw new Error(
          "Management token not found on this device; cannot update this share",
        );
      }

      let mediaCount = 0;
      if (input.media !== undefined) {
        mediaCount = input.media.length;
      }
      const validation = validateCommunityShareSubmission({
        kind: input.kind,
        title: input.title,
        description: input.description,
        author: input.author,
        license: input.license,
        payload: input.payload,
        mediaCount,
      });
      if (validation.blocked) {
        throw new Error(
          `Share update blocked by security check: ${validation.blockingReasons.join("; ")}`,
        );
      }

      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      if (
        !authContext.serviceOrigin ||
        authContext.serviceOrigin !== endpoint.serviceOrigin
      ) {
        throw new Error(
          `Refusing to send management token to mismatched service origin (expected ${authContext.serviceOrigin ?? "unknown"}, got ${endpoint.serviceOrigin})`,
        );
      }
      options.localStore.assertWritable?.();

      const requestBody: Record<string, unknown> = {
        title: input.title,
        description: input.description,
        author: input.author,
        license: input.license,
        visibility: input.visibility,
        tags: input.payload.tags,
        payload: input.payload,
      };
      if (input.media !== undefined) {
        requestBody.media = input.media.map((item) => ({
          filename: item.filename,
          mimeType: item.mimeType,
          base64Data: item.base64Data,
          caption: item.caption,
        }));
      }

      const response = await requestWithTimeout(
        `${endpoint.baseUrl}/v1/community/shares/${input.kind}/${input.shareId}`,
        {
          method: "PUT",
          redirect: "error",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${authContext.token}` },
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
      const contentDigest = computeShareContentDigest(
        input.title,
        input.description,
        input.license,
        input.payload,
      );
      const saved = persistUpdatedShareOrThrow({
        localStore: options.localStore,
        shareId: input.shareId,
        remoteVersion: updated.version,
        patch: {
          title: input.title,
          description: input.description,
          tags: [...(input.payload.tags ?? [])],
          author: input.author,
          license: input.license,
          visibility: input.visibility,
          version: updated.version,
          shareUrl: updated.shareUrl,
          deepLinkUrl: updated.deepLinkUrl,
          contentDigest,
          sourceDigest: input.sourceDigest,
          updatedAt: updated.updatedAt,
        },
      });

      return {
        record: { ...saved, hasPendingChanges: false },
        shareUrl: saved.shareUrl,
        deepLinkUrl: saved.deepLinkUrl,
        version: saved.version,
        redactions: input.redactions,
      };
    },

    publishPackageShare: async (input: PublishPreparedPackageShareInput) => {
      return executePublishPackageShare(
        {
          resolveEdgeBaseUrl: options.resolveEdgeBaseUrl,
          localStore: options.localStore,
          requestWithTimeout,
        },
        input,
      );
    },

    updatePackageShare: async (input: UpdatePreparedPackageShareInput) => {
      return executeUpdatePackageShare(
        {
          resolveEdgeBaseUrl: options.resolveEdgeBaseUrl,
          localStore: options.localStore,
          requestWithTimeout,
        },
        input,
      );
    },

    fetchPackageShareDetail: async (
      kind: CommunityPackageShareKind,
      shareId: string,
    ) => {
      return executeFetchPackageShareDetail(
        {
          resolveEdgeBaseUrl: options.resolveEdgeBaseUrl,
          localStore: options.localStore,
          requestWithTimeout,
        },
        kind,
        shareId,
      );
    },

    unpublishShare: async (shareId: string) => {
      if (!isValidCommunityShareId(shareId)) {
        throw new Error(`Invalid shareId: ${shareId}`);
      }
      const record = options.localStore.getPublicRecordByShareId(shareId);
      const authContext = options.localStore.getManagementAuthContext(shareId);
      if (record === null || authContext === null) {
        throw new Error("Local share record or management token not found");
      }

      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      if (
        !authContext.serviceOrigin ||
        authContext.serviceOrigin !== endpoint.serviceOrigin
      ) {
        throw new Error(
          `Refusing to send management token to mismatched service origin (expected ${authContext.serviceOrigin ?? "unknown"}, got ${endpoint.serviceOrigin})`,
        );
      }
      options.localStore.assertWritable?.();

      const response = await requestWithTimeout(
        `${endpoint.baseUrl}/v1/community/shares/${record.kind}/${shareId}`,
        { method: "DELETE", redirect: "error", headers: { Authorization: `Bearer ${authContext.token}` } },
      );
      if (!response.ok && response.status !== 404) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      removePersistedShareOrThrow(options.localStore, shareId);
    },

    fetchSharePreview: async (kind: CommunityShareKind, shareId: string) => {
      if (!isCommunityShareKind(kind) || !isValidCommunityShareId(shareId)) {
        throw new Error("Invalid share kind or shareId");
      }
      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      const response = await requestWithTimeout(
        `${endpoint.baseUrl}/v1/community/shares/${kind}/${shareId}`,
        { method: "GET" },
      );
      if (!response.ok) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      const remote = (await response.json()) as Omit<
        CommunityShareRemotePreview,
        "safetyIssues" | "blocked" | "existingImport"
      >;
      if (
        !isValidCommunityShareId(remote.shareId) ||
        remote.shareId !== shareId ||
        remote.kind !== kind
      ) {
        throw new Error(
          `Remote share identity mismatch (expected ${kind}/${shareId}, got ${String(remote.kind)}/${String(remote.shareId)})`,
        );
      }
      if (typeof remote.version !== "number" || !Number.isInteger(remote.version) || remote.version < 1) {
        throw new Error("Remote share returned an invalid version number");
      }
      let remoteMediaCount = 0;
      if (Array.isArray(remote.media)) {
        remoteMediaCount = remote.media.length;
      }
      const safety = validateCommunityShareSubmission({
        kind,
        title: remote.title,
        description: remote.description,
        author: remote.author,
        license: remote.license,
        payload: remote.payload,
        mediaCount: remoteMediaCount,
      });

      const imported = options.localStore.findImportedSource(kind, shareId);
      let existingImport: CommunityShareRemotePreview["existingImport"];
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
        safetyIssues: safety.issues,
        blocked: safety.blocked,
        existingImport,
      };
    },

    listCommunityShares: async (input: ListRemoteSharesInput) => {
      if (!isCommunityShareCatalogKind(input.kind)) {
        throw new Error(`Invalid community share kind: ${String(input.kind)}`);
      }
      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      const params = new URLSearchParams();
      if (input.sort !== undefined) {
        params.set("sort", input.sort);
      }
      if (input.query !== undefined && input.query.trim().length > 0) {
        params.set("q", input.query.trim());
      }
      if (input.page !== undefined) {
        params.set("page", String(input.page));
      }
      if (input.pageSize !== undefined) {
        params.set("pageSize", String(input.pageSize));
      }
      const queryString = params.toString();
      let requestUrl = `${endpoint.baseUrl}/v1/community/shares/${input.kind}`;
      if (queryString.length > 0) {
        requestUrl = `${requestUrl}?${queryString}`;
      }
      const response = await requestWithTimeout(requestUrl, { method: "GET" });
      if (!response.ok) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      return (await response.json()) as CommunityShareListResponse;
    },

    likeShare: async (kind, shareId, deviceHash, unlike = false) => {
      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      const response = await requestWithTimeout(`${endpoint.baseUrl}/v1/community/shares/like`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, shareId, deviceHash, unlike }),
      });
      if (!response.ok) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      return (await response.json()) as { liked: boolean; likes: number };
    },

    reportShareUse: async (kind, shareId, deviceHash) => {
      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      const response = await requestWithTimeout(`${endpoint.baseUrl}/v1/community/shares/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, shareId, deviceHash }),
      });
      if (!response.ok) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      return (await response.json()) as { uses: number };
    },

    reportShareAbuse: async (kind, shareId, deviceHash, reason, details) => {
      if (!isCommunityShareCatalogKind(kind) || !isValidCommunityShareId(shareId)) {
        throw new Error("Invalid share kind or shareId");
      }
      const trimmedReason = reason.trim();
      if (trimmedReason.length === 0) {
        throw new Error("Report reason is required");
      }
      const endpoint = resolveSecureEdgeEndpoint(options.resolveEdgeBaseUrl());
      const bodyPayload: Record<string, unknown> = {
        kind,
        shareId,
        deviceHash,
        reason: trimmedReason,
      };
      if (typeof details === "string" && details.trim().length > 0) {
        bodyPayload.details = details.trim();
      }
      const response = await requestWithTimeout(
        `${endpoint.baseUrl}/v1/community/shares/report`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(bodyPayload),
        },
      );
      if (!response.ok) {
        throw new Error(await readRemoteErrorMessage(response));
      }
      const data = (await response.json()) as {
        reported?: unknown;
        reports?: unknown;
      };
      if (data.reported !== true) {
        throw new Error(
          "Community share service did not confirm abuse report submission",
        );
      }
      let reports = 1;
      if (typeof data.reports === "number" && Number.isFinite(data.reports)) {
        reports = data.reports;
      }
      return {
        reported: true,
        reports,
      };
    },
  };
}
