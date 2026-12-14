import fs from "node:fs";
import path from "node:path";

import {
  CorePluginLibraryService,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  createPromptStoreService,
  exportPackageSubmissionBundle,
  getImagesDir,
  getUserDataPath,
  inspectPackageDirectoryForShare,
  type CommunityShareClient,
  type CommunityShareLocalStore,
  type CoreMcpLibraryService,
} from "@prompthub/core";
import type {
  CommunityPackageShareKind,
  CommunityShareKind,
  CommunityShareListResponse,
  CommunityShareLocalRecord,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  CreateRuleProjectInput,
  ExportSubmissionBundleResult,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  LikeCommunityShareRequest,
  LikeCommunityShareResult,
  ListCommunitySharesRequest,
  PackageShareInspectionResult,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
  PublishCommunityShareRequest,
  ReportCommunityShareRequest,
  ReportCommunityShareResult,
  RuleFileDescriptor,
  RuleFileId,
  UpdateCommunityShareRequest,
} from "@prompthub/shared/types";
import type { PromptDB } from "../database/prompt";
import type { SkillDB } from "../database/skill";
import {
  createDistinctCommunityRule,
  sanitizeArchiveSlug,
} from "./community-share-helpers";
import {
  executeImportCommunityShare,
  reconcilePreviewExistingImport,
} from "./community-share-import";
import {
  buildCommunityShareSnapshot,
  computeLocalAssetSourceDigest,
  resolveLocalRecordPendingChanges,
  type CommunityShareSnapshotDeps,
} from "./community-share-snapshot";
import { createDesktopMcpLibraryService } from "./desktop-mcp-library";
import { fetchWithNetworkProxy } from "./network-proxy";
import {
  createProjectRule,
  listRuleDescriptors,
  readRuleContent,
  saveRuleContent,
} from "./rules-workspace";

/** 桌面主进程社区分享服务依赖注入接口（便于单测隔离）。 */
export interface CommunityShareDesktopServiceDeps {
  promptDB: PromptDB;
  skillDB: SkillDB;
  mcpLibrary?: CoreMcpLibraryService;
  pluginService?: CorePluginLibraryService;
  localStore?: CommunityShareLocalStore;
  client?: CommunityShareClient;
  resolveEdgeBaseUrl?: () => string;
  readRule?: (
    ruleId: RuleFileId,
  ) => Promise<{ name: string; content: string; exists?: boolean }>;
  saveRule?: (ruleId: RuleFileId, content: string) => Promise<unknown>;
  listRules?: () => Promise<RuleFileDescriptor[]>;
  createProjectRule?: (
    input: CreateRuleProjectInput,
  ) => Promise<RuleFileDescriptor>;
  resolveRuleImportsDir?: () => string;
  createDistinctRule?: (preferredBaseName: string) => Promise<RuleFileId>;
  resolveImagesDir?: () => string;
  resolveDownloadsDir?: () => string;
  fetchFn?: typeof fetch;
}

/** 桌面主进程社区分享业务服务（对应 Preload/IPC 强类型方法契约）。 */
export interface CommunityShareDesktopService {
  listLocalRecords: () => Promise<CommunityShareLocalRecord[]>;
  prepareShare: (
    request: PrepareCommunityShareRequest,
  ) => Promise<PreparedCommunitySharePreview>;
  publishShare: (
    request: PublishCommunityShareRequest,
  ) => Promise<CommunitySharePublishResult>;
  updateShare: (
    request: UpdateCommunityShareRequest,
  ) => Promise<CommunitySharePublishResult>;
  unpublishShare: (shareId: string) => Promise<void>;
  inspectPackageForShare: (request: {
    kind: CommunityPackageShareKind;
    assetId: string;
  }) => Promise<PackageShareInspectionResult>;
  exportSubmissionBundle: (request: {
    kind: CommunityPackageShareKind;
    assetId: string;
  }) => Promise<ExportSubmissionBundleResult>;
  fetchSharePreview: (
    kind: CommunityShareKind,
    shareId: string,
  ) => Promise<CommunityShareRemotePreview>;
  importShare: (
    request: ImportCommunityShareRequest,
  ) => Promise<ImportCommunityShareResult>;
  listCommunityShares: (
    request: ListCommunitySharesRequest,
  ) => Promise<CommunityShareListResponse>;
  likeShare: (
    request: LikeCommunityShareRequest,
  ) => Promise<LikeCommunityShareResult>;
  reportShare: (
    request: ReportCommunityShareRequest,
  ) => Promise<ReportCommunityShareResult>;
}

/**
 * 创建桌面主进程社区分享核心服务实例，统一承接轨道 B 发布/更新/下架/深链导入与轨道 A 预检/打包导出。
 *
 * @param deps - 本地 Prompt/Skill/MCP/Plugin/Rules 存储与网络依赖
 * @returns `CommunityShareDesktopService` 实例
 * @throws {Error} 本函数不主动抛出异常
 */
export function createCommunityShareDesktopService(
  deps: CommunityShareDesktopServiceDeps,
): CommunityShareDesktopService {
  const localStore = deps.localStore ?? createCommunityShareLocalStore();
  const mcpLibrary = deps.mcpLibrary ?? createDesktopMcpLibraryService();
  const pluginService =
    deps.pluginService ??
    new CorePluginLibraryService({
      fetchFn: fetchWithNetworkProxy,
      materializePackages: true,
    });
  const fetchFn = deps.fetchFn ?? fetchWithNetworkProxy;
  const readRule = deps.readRule ?? readRuleContent;
  const saveRule = deps.saveRule ?? saveRuleContent;
  const listRules = deps.listRules ?? listRuleDescriptors;
  const createRule = deps.createProjectRule ?? createProjectRule;
  const resolveRuleImportsDir =
    deps.resolveRuleImportsDir ??
    (() => path.join(getUserDataPath(), "data", "rule-files", "community-imports"));
  const createDistinctRule =
    deps.createDistinctRule ??
    (async (preferredBaseName: string): Promise<RuleFileId> => {
      return createDistinctCommunityRule({
        preferredBaseName,
        importsBaseDir: resolveRuleImportsDir(),
        listRules,
        createRule,
      });
    });
  const resolveImagesDir = deps.resolveImagesDir ?? getImagesDir;
  const resolveDownloadsDir =
    deps.resolveDownloadsDir ?? (() => path.join(getUserDataPath(), "exports"));

  const snapshotDeps: CommunityShareSnapshotDeps = {
    promptDB: deps.promptDB,
    mcpLibrary,
    readRule,
    resolveImagesDir,
  };

  const resolveEdgeBaseUrl =
    deps.resolveEdgeBaseUrl ??
    (() => {
      const envUrl = process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
      if (typeof envUrl === "string" && envUrl.trim().length > 0) {
        return envUrl.trim();
      }
      const storeService = createPromptStoreService({
        promptDb: deps.promptDB,
      });
      return storeService.getPreferences().edgeBaseUrl ?? "";
    });

  const client =
    deps.client ??
    createCommunityShareClient({
      resolveEdgeBaseUrl,
      localStore,
      fetchFn,
    });

  const resolvePackageMetadata = (
    kind: CommunityPackageShareKind,
    assetId: string,
  ): {
    name: string;
    description: string;
    packageDir: string;
    sourceUrl?: string;
    branch?: string;
    subpath?: string;
  } => {
    if (kind === "skill") {
      const skill = deps.skillDB.getById(assetId);
      if (skill === null) {
        throw new Error(`Skill not found: ${assetId}`);
      }
      if (!skill.local_repo_path || !fs.existsSync(skill.local_repo_path)) {
        throw new Error(`Skill package directory not found for: ${skill.name}`);
      }
      return {
        name: skill.name,
        description: skill.description ?? "",
        packageDir: skill.local_repo_path,
        sourceUrl: skill.source_url ?? undefined,
      };
    }

    const plugin = pluginService
      .read()
      .plugins.find((entry) => entry.id === assetId);
    if (plugin === undefined) {
      throw new Error(`Plugin not found: ${assetId}`);
    }
    const packageDir =
      plugin.managedPath ??
      plugin.localPackagePath ??
      plugin.localRepositoryPath;
    if (!packageDir || !fs.existsSync(packageDir)) {
      throw new Error(`Plugin package directory not found for: ${plugin.name}`);
    }
    return {
      name: plugin.displayName || plugin.name,
      description: plugin.description ?? "",
      packageDir,
      sourceUrl:
        plugin.repository ?? plugin.source.url ?? plugin.source.repository,
      branch: plugin.source.branch,
      subpath: plugin.source.packagePath,
    };
  };

  const prepareShare = async (
    request: PrepareCommunityShareRequest,
  ): Promise<PreparedCommunitySharePreview> => {
    const existingShareRecord =
      localStore.getPublicRecordByAsset(request.kind, request.assetId) ??
      undefined;
    const effectiveRequest: PrepareCommunityShareRequest = {
      ...request,
      license: request.license ?? existingShareRecord?.license,
      visibility: request.visibility ?? existingShareRecord?.visibility,
      author: request.author ?? existingShareRecord?.author,
    };
    const snapshot = await buildCommunityShareSnapshot(
      snapshotDeps,
      effectiveRequest,
    );

    let existingShare: CommunityShareLocalRecord | undefined;
    if (existingShareRecord !== undefined) {
      const hasPendingChanges = await resolveLocalRecordPendingChanges(
        snapshotDeps,
        existingShareRecord,
      );
      existingShare = {
        ...existingShareRecord,
        hasPendingChanges,
      };
    }

    return {
      ...snapshot,
      serviceConfigured: resolveEdgeBaseUrl().trim().length > 0,
      existingShare,
    };
  };

  return {
    listLocalRecords: async () => {
      const records = localStore.listPublicRecords();
      const enriched: CommunityShareLocalRecord[] = [];
      for (const record of records) {
        const hasPendingChanges = await resolveLocalRecordPendingChanges(
          snapshotDeps,
          record,
        );
        enriched.push({
          ...record,
          hasPendingChanges,
        });
      }
      return enriched;
    },

    prepareShare,

    publishShare: async (request: PublishCommunityShareRequest) => {
      const prepared = await prepareShare(request);
      if (prepared.blocked) {
        throw new Error(
          `Publish blocked: ${prepared.blockingReasons.join("; ")}`,
        );
      }
      const sourceDigest = await computeLocalAssetSourceDigest(
        snapshotDeps,
        prepared.kind,
        prepared.assetId,
        prepared.license,
      );
      return client.publishShare({
        kind: prepared.kind,
        assetId: prepared.assetId,
        title: prepared.title,
        description: prepared.description,
        author: prepared.author,
        license: prepared.license,
        visibility: prepared.visibility,
        payload: prepared.payload,
        media: prepared.media,
        redactions: prepared.redactions,
        sourceDigest,
      });
    },

    updateShare: async (request: UpdateCommunityShareRequest) => {
      const existing = localStore.getPublicRecordByShareId(request.shareId);
      if (existing === null) {
        throw new Error(`Local share record not found: ${request.shareId}`);
      }
      const prepared = await prepareShare({
        kind: existing.kind,
        assetId: existing.assetId,
        title: request.title ?? existing.title,
        description: request.description,
        author: request.author ?? existing.author,
        license: request.license ?? existing.license,
        visibility: request.visibility ?? existing.visibility,
        tags: request.tags,
        includeMedia: request.includeMedia,
      });
      if (prepared.blocked) {
        throw new Error(
          `Update blocked: ${prepared.blockingReasons.join("; ")}`,
        );
      }
      const sourceDigest = await computeLocalAssetSourceDigest(
        snapshotDeps,
        existing.kind,
        existing.assetId,
        prepared.license,
      );
      return client.updateShare({
        shareId: request.shareId,
        kind: existing.kind,
        assetId: existing.assetId,
        title: prepared.title,
        description: prepared.description,
        author: prepared.author,
        license: prepared.license,
        visibility: prepared.visibility,
        payload: prepared.payload,
        media: prepared.media,
        redactions: prepared.redactions,
        sourceDigest,
      });
    },

    unpublishShare: async (shareId: string) => {
      await client.unpublishShare(shareId);
    },

    inspectPackageForShare: async (request) => {
      const meta = resolvePackageMetadata(request.kind, request.assetId);
      return inspectPackageDirectoryForShare({
        kind: request.kind,
        assetId: request.assetId,
        name: meta.name,
        description: meta.description,
        packageDir: meta.packageDir,
        sourceUrl: meta.sourceUrl,
        branch: meta.branch,
        subpath: meta.subpath,
      });
    },

    exportSubmissionBundle: async (request) => {
      const meta = resolvePackageMetadata(request.kind, request.assetId);
      const slug = sanitizeArchiveSlug(meta.name);
      const outputPath = path.join(
        resolveDownloadsDir(),
        `${request.kind}-${slug}-submission.zip`,
      );
      return exportPackageSubmissionBundle({
        kind: request.kind,
        assetId: request.assetId,
        name: meta.name,
        description: meta.description,
        packageDir: meta.packageDir,
        sourceUrl: meta.sourceUrl,
        branch: meta.branch,
        subpath: meta.subpath,
        outputPath,
      });
    },

    fetchSharePreview: async (kind, shareId) => {
      const preview = await client.fetchSharePreview(kind, shareId);
      return reconcilePreviewExistingImport(preview, {
        promptDB: deps.promptDB,
        mcpLibrary,
      });
    },

    importShare: async (request: ImportCommunityShareRequest) => {
      const result = await executeImportCommunityShare(
        {
          client,
          localStore,
          promptDB: deps.promptDB,
          mcpLibrary,
          readRule,
          saveRule,
          createDistinctRule,
          resolveImagesDir,
          resolveEdgeBaseUrl,
          fetchFn,
        },
        request,
      );
      void client
        .reportShareUse(
          request.kind,
          request.shareId,
          localStore.getOrCreateDeviceHash(),
        )
        .catch(() => {
          // 匿名使用计数失败不阻断已完成的导入流程
        });
      return result;
    },

    listCommunityShares: async (request: ListCommunitySharesRequest) => {
      return client.listCommunityShares({
        kind: request.kind,
        sort: request.sort,
        query: request.query,
        page: request.page,
        pageSize: request.pageSize,
      });
    },

    likeShare: async (request: LikeCommunityShareRequest) => {
      const deviceHash = localStore.getOrCreateDeviceHash();
      const response = await client.likeShare(
        request.kind,
        request.shareId,
        deviceHash,
        request.unlike === true,
      );
      return {
        shareId: request.shareId,
        kind: request.kind,
        liked: response.liked,
        likes: response.likes,
      };
    },

    reportShare: async (request: ReportCommunityShareRequest) => {
      const deviceHash = localStore.getOrCreateDeviceHash();
      const response = await client.reportShareAbuse(
        request.kind,
        request.shareId,
        deviceHash,
        request.reason,
        request.details,
      );
      return {
        shareId: request.shareId,
        kind: request.kind,
        reported: response.reported,
        reports: response.reports,
      };
    },
  };
}
