import fs from "node:fs";
import path from "node:path";

import {
  CorePluginLibraryService,
  buildVerifiedPackageZipBuffer,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  createPromptStoreService,
  exportPackageSubmissionBundle,
  getImagesDir,
  getUserDataPath,
  inspectPackageDirectoryForShare,
  parseGitHubRepoForShare,
  type CommunityShareClient,
  type CommunityShareLocalStore,
  type CoreMcpLibraryService,
} from "@prompthub/core";
import type {
  CommunityPackageShareKind,
  CommunityShareKind,
  CommunityShareListResponse,
  CommunityShareLocalRecord,
  CommunitySharePackagePayload,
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
import { containsAdvertisingLink } from "@prompthub/shared/utils/community-share-rules";
import type { PromptDB } from "../database/prompt";
import type { SkillDB } from "../database/skill";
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

function normalizeOptionalPackageBranch(
  branch: string | null | undefined,
): string | undefined {
  if (typeof branch !== "string") {
    return undefined;
  }
  const trimmed = branch.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalPackageSubpath(
  subpath: string | null | undefined,
): string | undefined {
  if (typeof subpath !== "string") {
    return undefined;
  }
  const normalized = subpath
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\/+|\/+$/gu, "");
  if (normalized.length === 0 || normalized === ".") {
    return undefined;
  }
  return normalized;
}

function sanitizeAutoPackageDescription(
  rawDescription: string | null | undefined,
): string {
  const trimmed = rawDescription?.trim() ?? "";
  if (trimmed.length === 0) {
    return "";
  }
  if (
    /^installed from\s+/iu.test(trimmed) ||
    containsAdvertisingLink(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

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
        description: sanitizeAutoPackageDescription(skill.description),
        packageDir: skill.local_repo_path,
        sourceUrl: skill.source_url ?? undefined,
        branch: normalizeOptionalPackageBranch(skill.source_branch),
        subpath: normalizeOptionalPackageSubpath(skill.source_directory),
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
      if (!isCommunityShareKind(existing.kind)) {
        throw new Error(
          `Use updatePackageShare for community ${existing.kind} shares`,
        );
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

    publishPackageShare: async (
      request: PublishCommunityPackageShareRequest,
    ) => {
      const meta = resolvePackageMetadata(request.kind, request.assetId);
      const built = buildVerifiedPackageZipBuffer({
        kind: request.kind,
        assetId: request.assetId,
        name: meta.name,
        description: meta.description,
        packageDir: meta.packageDir,
        sourceUrl: meta.sourceUrl,
        branch: meta.branch,
        subpath: meta.subpath,
      });
      const resolvedGitHub = parseGitHubRepoForShare(
        meta.sourceUrl,
        meta.branch,
        meta.subpath,
      );
      const effectiveMode =
        request.sourceMode ?? (resolvedGitHub ? "github" : "zip");
      if (effectiveMode === "github" && resolvedGitHub === undefined) {
        throw new Error(
          "GitHub publish mode requires a valid public https://github.com/<owner>/<repo> URL",
        );
      }
      const tags = (request.tags ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 12);
      const safetySummary =
        built.inspection.checks.find((item) => item.id === "security")
          ?.message ?? "Local static safety scan passed";
      const payload: CommunitySharePackagePayload =
        effectiveMode === "github"
          ? {
              kind: request.kind,
              sourceMode: "github",
              name: meta.name,
              fileCount: built.inspection.fileCount,
              totalBytes: built.inspection.totalBytes,
              tags,
              safetySummary,
              github: {
                repoUrl: resolvedGitHub!.repoUrl,
                owner: resolvedGitHub!.owner,
                repo: resolvedGitHub!.repo,
                ref: resolvedGitHub!.branch,
                packagePath: resolvedGitHub!.subpath,
              },
              readmeExcerpt: built.readmeExcerpt,
            }
          : {
              kind: request.kind,
              sourceMode: "zip",
              name: meta.name,
              fileCount: built.inspection.fileCount,
              totalBytes: built.inspection.totalBytes,
              tags,
              safetySummary,
              packageArchive: {
                sha256: built.zipSha256,
                byteSize: built.zipBytes.byteLength,
                fileCount: built.inspection.fileCount,
              },
              readmeExcerpt: built.readmeExcerpt,
            };

      return client.publishPackageShare({
        kind: request.kind,
        assetId: request.assetId,
        title: (request.title ?? meta.name).trim() || meta.name,
        description: (request.description ?? meta.description).trim(),
        author: (request.author ?? "").trim(),
        license: request.license,
        visibility: request.visibility,
        tags,
        payload,
        packageZipBase64:
          effectiveMode === "zip"
            ? Buffer.from(built.zipBytes).toString("base64")
            : undefined,
        sourceDigest: built.contentDigest,
      });
    },

    updatePackageShare: async (
      request: UpdateCommunityPackageShareRequest,
    ) => {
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
      const built = buildVerifiedPackageZipBuffer({
        kind: existing.kind,
        assetId: existing.assetId,
        name: meta.name,
        description: meta.description,
        packageDir: meta.packageDir,
        sourceUrl: meta.sourceUrl,
        branch: meta.branch,
        subpath: meta.subpath,
      });
      const resolvedGitHub = parseGitHubRepoForShare(
        meta.sourceUrl,
        meta.branch,
        meta.subpath,
      );
      const effectiveMode =
        request.sourceMode ??
        existing.packageSourceMode ??
        (resolvedGitHub ? "github" : "zip");
      if (effectiveMode === "github" && resolvedGitHub === undefined) {
        throw new Error(
          "GitHub publish mode requires a valid public https://github.com/<owner>/<repo> URL",
        );
      }
      const tags = (request.tags ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 12);
      const safetySummary =
        built.inspection.checks.find((item) => item.id === "security")
          ?.message ?? "Local static safety scan passed";
      const payload: CommunitySharePackagePayload =
        effectiveMode === "github"
          ? {
              kind: existing.kind,
              sourceMode: "github",
              name: meta.name,
              fileCount: built.inspection.fileCount,
              totalBytes: built.inspection.totalBytes,
              tags,
              safetySummary,
              github: {
                repoUrl: resolvedGitHub!.repoUrl,
                owner: resolvedGitHub!.owner,
                repo: resolvedGitHub!.repo,
                ref: resolvedGitHub!.branch,
                packagePath: resolvedGitHub!.subpath,
              },
              readmeExcerpt: built.readmeExcerpt,
            }
          : {
              kind: existing.kind,
              sourceMode: "zip",
              name: meta.name,
              fileCount: built.inspection.fileCount,
              totalBytes: built.inspection.totalBytes,
              tags,
              safetySummary,
              packageArchive: {
                sha256: built.zipSha256,
                byteSize: built.zipBytes.byteLength,
                fileCount: built.inspection.fileCount,
              },
              readmeExcerpt: built.readmeExcerpt,
            };

      return client.updatePackageShare({
        shareId: request.shareId,
        kind: existing.kind,
        assetId: existing.assetId,
        title: (request.title ?? existing.title).trim() || meta.name,
        description: (request.description ?? meta.description).trim(),
        author: (request.author ?? existing.author).trim(),
        license: request.license ?? existing.license,
        visibility: request.visibility ?? existing.visibility,
        tags,
        payload,
        packageZipBase64:
          effectiveMode === "zip"
            ? Buffer.from(built.zipBytes).toString("base64")
            : undefined,
        sourceDigest: built.contentDigest,
      });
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
