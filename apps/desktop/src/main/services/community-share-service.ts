import fs from "node:fs";
import path from "node:path";

import {
  CorePluginLibraryService,
  buildCommunityPackagePublishInput,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  createPromptStoreService,
  exportPackageSubmissionBundle,
  getImagesDir,
  getUserDataPath,
  inspectPackageDirectoryForShare,
  normalizeOptionalPackageBranch,
  normalizeOptionalPackageSubpath,
  parseStandalonePackageAssetPath,
  readStandalonePackageShareDirectory,
  sanitizeAutoPackageDescription,
  type CommunityShareClient,
  type CommunityShareLocalStore,
  type CoreMcpLibraryService,
} from "@prompthub/core";
import type {
  CommunityPackageShareKind,
  CommunityShareKind,
  CommunityShareListResponse,
  CommunityShareLocalRecord,
  CommunitySharePackageRemoteDetail,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  CreateRuleProjectInput,
  ExportSubmissionBundleResult,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  InstallCommunityPackageRequest,
  InstallCommunityPackageResult,
  LikeCommunityShareRequest,
  LikeCommunityShareResult,
  ListCommunitySharesRequest,
  PackageShareInspectionResult,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
  PublishCommunityPackageShareRequest,
  PublishCommunityShareRequest,
  ReportCommunityShareRequest,
  ReportCommunityShareResult,
  RuleFileDescriptor,
  RuleFileId,
  UpdateCommunityPackageShareRequest,
  UpdateCommunityShareRequest,
} from "@prompthub/shared/types";
import {
  isCommunityPackageShareKind,
  isCommunityShareKind,
} from "@prompthub/shared/utils/community-share-deep-link";
import type { PromptMediaFileSet } from "@prompthub/db";
import { getDatabase } from "../database";
import type { PromptDB } from "../database/prompt";
import type { SkillDB } from "../database/skill";
import { reclaimDesktopPromptMedia } from "./prompt-media-cleanup";
import {
  createDistinctCommunityRule,
  sanitizeArchiveSlug,
} from "./community-share-helpers";
import {
  executeImportCommunityShare,
  reconcilePreviewExistingImport,
  reconcileRulePreviewExistingImport,
} from "./community-share-import";
import {
  executeInstallCommunityPackage,
  reconcilePackageDetailExistingImport,
  type CommunitySharePackageInstallDeps,
} from "./community-share-package-install";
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
  ) => Promise<{
    name: string;
    content: string;
    exists?: boolean;
    platformId?: string;
    platformName?: string;
    syncStatus?: string;
    targetContent?: string;
  }>;
  saveRule?: (
    ruleId: RuleFileId,
    content: string,
    options?: { rejectOutOfSync?: boolean },
  ) => Promise<unknown>;
  listRules?: () => Promise<RuleFileDescriptor[]>;
  createProjectRule?: (
    input: CreateRuleProjectInput,
  ) => Promise<RuleFileDescriptor>;
  resolveRuleImportsDir?: () => string;
  createDistinctRule?: (preferredBaseName: string) => Promise<RuleFileId>;
  resolveImagesDir?: () => string;
  resolveDownloadsDir?: () => string;
  fetchFn?: typeof fetch;
  runPackageSafetyScan?: CommunitySharePackageInstallDeps["runSafetyScan"];
  materializeGitSkill?: CommunitySharePackageInstallDeps["materializeGitSkill"];
  saveSkillPackageFiles?: CommunitySharePackageInstallDeps["saveSkillPackageFiles"];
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
  publishPackageShare: (
    request: PublishCommunityPackageShareRequest,
  ) => Promise<CommunitySharePublishResult>;
  updatePackageShare: (
    request: UpdateCommunityPackageShareRequest,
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
  fetchPackageShareDetail: (
    kind: CommunityPackageShareKind,
    shareId: string,
  ) => Promise<CommunitySharePackageRemoteDetail>;
  importShare: (
    request: ImportCommunityShareRequest,
  ) => Promise<ImportCommunityShareResult>;
  installCommunityPackage: (
    request: InstallCommunityPackageRequest,
  ) => Promise<InstallCommunityPackageResult>;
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

  const resolvePackageDirForDrift = (
    kind: CommunityPackageShareKind,
    assetId: string,
  ): string | null => {
    const standaloneDir = parseStandalonePackageAssetPath(assetId);
    if (standaloneDir !== null) {
      return standaloneDir;
    }
    if (kind === "skill") {
      const skill = deps.skillDB.getById(assetId);
      return skill?.local_repo_path ?? null;
    }
    const plugin = pluginService
      .read()
      .plugins.find((entry) => entry.id === assetId);
    if (plugin === undefined) {
      return null;
    }
    return (
      plugin.localPackagePath ??
      plugin.localRepositoryPath ??
      plugin.managedPath ??
      null
    );
  };

  const snapshotDeps: CommunityShareSnapshotDeps = {
    promptDB: deps.promptDB,
    mcpLibrary,
    readRule,
    resolveImagesDir,
    resolvePackageDir: resolvePackageDirForDrift,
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
        fetchFn,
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
    defaultTags?: string[];
  } => {
    const standaloneDir = parseStandalonePackageAssetPath(assetId);
    if (standaloneDir !== null) {
      const target = readStandalonePackageShareDirectory(kind, standaloneDir);
      return {
        name: target.name,
        description: target.description,
        packageDir: target.packageDir,
        sourceUrl: target.sourceUrl,
        branch: target.branch,
        subpath: target.subpath,
        defaultTags: target.defaultTags,
      };
    }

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
        description: sanitizeAutoPackageDescription(skill.description),
        packageDir: skill.local_repo_path,
        sourceUrl: skill.source_url ?? undefined,
        branch: normalizeOptionalPackageBranch(skill.source_branch),
        subpath: normalizeOptionalPackageSubpath(skill.source_directory),
        defaultTags: skill.tags,
      };
    }

    const plugin = pluginService
      .read()
      .plugins.find((entry) => entry.id === assetId);
    if (plugin === undefined) {
      throw new Error(`Plugin not found: ${assetId}`);
    }
    const packageDir =
      plugin.localPackagePath ??
      plugin.localRepositoryPath ??
      plugin.managedPath;
    if (!packageDir || !fs.existsSync(packageDir)) {
      throw new Error(`Plugin package directory not found for: ${plugin.name}`);
    }
    return {
      name: plugin.displayName || plugin.name,
      description: sanitizeAutoPackageDescription(plugin.description),
      packageDir,
      sourceUrl:
        plugin.repository ?? plugin.source.url ?? plugin.source.repository,
      branch: normalizeOptionalPackageBranch(plugin.source.branch),
      subpath: normalizeOptionalPackageSubpath(plugin.source.packagePath),
      defaultTags: plugin.tags,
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

  const withAssetLock = <T>(
    kind: CommunityShareLocalRecord["kind"],
    assetId: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    if (localStore.withAssetLock) {
      return localStore.withAssetLock(kind, assetId, fn);
    }
    return fn();
  };

  const assertAssetNotAlreadyPublished = (
    kind: CommunityShareLocalRecord["kind"],
    assetId: string,
  ): void => {
    const existing = localStore.getPublicRecordByAsset(kind, assetId);
    if (existing !== null) {
      throw new Error(
        `Asset already published (shareId: ${existing.shareId}, v${existing.version}, ${existing.shareUrl}); use update instead`,
      );
    }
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
      return withAssetLock(request.kind, request.assetId, async () => {
        assertAssetNotAlreadyPublished(request.kind, request.assetId);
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
      });
    },

    updateShare: async (request: UpdateCommunityShareRequest) => {
      const initialExisting = localStore.getPublicRecordByShareId(
        request.shareId,
      );
      if (initialExisting === null) {
        throw new Error(`Local share record not found: ${request.shareId}`);
      }
      return withAssetLock(
        initialExisting.kind,
        initialExisting.assetId,
        async () => {
          const existing = localStore.getPublicRecordByShareId(request.shareId);
          if (existing === null) {
            throw new Error(`Local share record not found: ${request.shareId}`);
          }
          if (!isCommunityShareKind(existing.kind)) {
            throw new Error(
              `Use updatePackageShare for community ${existing.kind} shares`,
            );
          }
          const effectiveDescription =
            request.description !== undefined
              ? request.description
              : existing.description !== undefined
                ? existing.description
                : undefined;
          const effectiveTags =
            request.tags !== undefined
              ? request.tags
              : existing.tags !== undefined
                ? [...existing.tags]
                : undefined;
          const prepared = await prepareShare({
            kind: existing.kind,
            assetId: existing.assetId,
            title: request.title ?? existing.title,
            description: effectiveDescription,
            author: request.author ?? existing.author,
            license: request.license ?? existing.license,
            visibility: request.visibility ?? existing.visibility,
            tags: effectiveTags,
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
      );
    },

    unpublishShare: async (shareId: string) => {
      const existing = localStore.getPublicRecordByShareId(shareId);
      if (existing === null) {
        await client.unpublishShare(shareId);
        return;
      }
      await withAssetLock(existing.kind, existing.assetId, async () => {
        await client.unpublishShare(shareId);
      });
    },

    publishPackageShare: async (
      request: PublishCommunityPackageShareRequest,
    ) => {
      return withAssetLock(request.kind, request.assetId, async () => {
        assertAssetNotAlreadyPublished(request.kind, request.assetId);
        const meta = resolvePackageMetadata(request.kind, request.assetId);
        const prepared = buildCommunityPackagePublishInput({
          kind: request.kind,
          assetId: request.assetId,
          name: meta.name,
          description: meta.description,
          packageDir: meta.packageDir,
          sourceUrl: meta.sourceUrl,
          branch: meta.branch,
          subpath: meta.subpath,
          sourceMode: request.sourceMode,
          title: request.title,
          descriptionOverride: request.description,
          author: request.author,
          license: request.license,
          visibility: request.visibility,
          tags: request.tags ?? meta.defaultTags,
        });
        return client.publishPackageShare(prepared.publishInput);
      });
    },

    updatePackageShare: async (
      request: UpdateCommunityPackageShareRequest,
    ) => {
      const initialExisting = localStore.getPublicRecordByShareId(
        request.shareId,
      );
      if (initialExisting === null) {
        throw new Error(`Local share record not found: ${request.shareId}`);
      }
      return withAssetLock(
        initialExisting.kind,
        initialExisting.assetId,
        async () => {
          const existing = localStore.getPublicRecordByShareId(request.shareId);
          if (existing === null) {
            throw new Error(`Local share record not found: ${request.shareId}`);
          }
          if (!isCommunityPackageShareKind(existing.kind)) {
            throw new Error(
              `Use updateShare for community ${existing.kind} shares`,
            );
          }
          const meta = resolvePackageMetadata(existing.kind, existing.assetId);
          const effectiveDescription =
            request.description !== undefined
              ? request.description
              : existing.description !== undefined
                ? existing.description
                : undefined;
          const effectiveTags =
            request.tags !== undefined
              ? request.tags
              : existing.tags !== undefined
                ? [...existing.tags]
                : meta.defaultTags;
          const prepared = buildCommunityPackagePublishInput({
            kind: existing.kind,
            assetId: existing.assetId,
            name: meta.name,
            description: meta.description,
            packageDir: meta.packageDir,
            sourceUrl: meta.sourceUrl,
            branch: meta.branch,
            subpath: meta.subpath,
            sourceMode: request.sourceMode ?? existing.packageSourceMode,
            title: request.title ?? existing.title,
            descriptionOverride: effectiveDescription,
            author: request.author ?? existing.author,
            license: request.license ?? existing.license,
            visibility: request.visibility ?? existing.visibility,
            tags: effectiveTags,
          });
          return client.updatePackageShare({
            shareId: request.shareId,
            ...prepared.publishInput,
          });
        },
      );
    },

    inspectPackageForShare: async (request) => {
      const meta = resolvePackageMetadata(request.kind, request.assetId);
      const inspection = inspectPackageDirectoryForShare({
        kind: request.kind,
        assetId: request.assetId,
        name: meta.name,
        description: meta.description,
        packageDir: meta.packageDir,
        sourceUrl: meta.sourceUrl,
        branch: meta.branch,
        subpath: meta.subpath,
      });
      const existingShare =
        localStore.getPublicRecordByAsset(request.kind, request.assetId) ??
        undefined;
      return {
        ...inspection,
        serviceConfigured: resolveEdgeBaseUrl().trim().length > 0,
        existingShare,
      };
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
      return reconcileRulePreviewExistingImport(
        reconcilePreviewExistingImport(preview, {
          promptDB: deps.promptDB,
          mcpLibrary,
        }),
        listRules,
      );
    },

    fetchPackageShareDetail: async (kind, shareId) => {
      const detail = await client.fetchPackageShareDetail(kind, shareId);
      return reconcilePackageDetailExistingImport(detail, {
        skillDB: deps.skillDB,
        pluginService,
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
          listRules,
          saveRule,
          createDistinctRule,
          resolveImagesDir,
          resolveEdgeBaseUrl,
          fetchFn,
          reclaimPromptMedia: async (candidates: PromptMediaFileSet) => {
            const database = getDatabase();
            if (database !== null) {
              await reclaimDesktopPromptMedia(database, candidates, {
                imagesDir: resolveImagesDir(),
              });
            }
          },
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

    installCommunityPackage: async (
      request: InstallCommunityPackageRequest,
    ) => {
      const result = await executeInstallCommunityPackage(
        {
          client,
          localStore,
          skillDB: deps.skillDB,
          pluginService,
          resolveEdgeBaseUrl,
          fetchFn,
          runSafetyScan: deps.runPackageSafetyScan,
          materializeGitSkill: deps.materializeGitSkill,
          saveSkillPackageFiles: deps.saveSkillPackageFiles,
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
          // 匿名使用计数失败不阻断已完成的安装流程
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
