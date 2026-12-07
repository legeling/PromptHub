import fs from "node:fs";
import path from "node:path";

import {
  computeShareContentDigest,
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
import { isRuleFileId } from "@prompthub/shared";
import type {
  CommunityPackageShareKind,
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunityShareMcpRedaction,
  CommunityShareMediaDraft,
  CommunitySharePayload,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  CommunityShareScanIssue,
  CommunityShareVisibility,
  ExportSubmissionBundleResult,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  PackageShareInspectionResult,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
  PublishCommunityShareRequest,
  RuleFileId,
  UpdateCommunityShareRequest,
} from "@prompthub/shared/types";
import {
  sanitizeMcpServerForShare,
  validateCommunityShareSubmission,
} from "@prompthub/shared/utils/community-share-sanitizer";
import type { PromptDB } from "../database/prompt";
import type { SkillDB } from "../database/skill";
import {
  loadPromptShareMediaDrafts,
  sanitizeArchiveSlug,
  toShareMcpTransport,
} from "./community-share-helpers";
import { executeImportCommunityShare } from "./community-share-import";
import { createDesktopMcpLibraryService } from "./desktop-mcp-library";
import { fetchWithNetworkProxy } from "./network-proxy";
import {
  createProjectRule,
  listRuleDescriptors,
  readRuleContent,
  saveRuleContent,
} from "./rules-workspace";

const DEFAULT_LICENSE: CommunityShareLicense = "CC-BY-4.0";
const DEFAULT_VISIBILITY: CommunityShareVisibility = "public";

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
  createDistinctRule?: (preferredBaseName: string) => Promise<RuleFileId>;
  resolveImagesDir?: () => string;
  resolveDownloadsDir?: () => string;
  fetchFn?: typeof fetch;
}

/** 桌面主进程社区分享业务服务（严格对应 9 项 Preload/IPC 方法契约）。 */
export interface CommunityShareDesktopService {
  listLocalRecords: () => CommunityShareLocalRecord[];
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
  const createDistinctRule =
    deps.createDistinctRule ??
    (async (preferredBaseName: string): Promise<RuleFileId> => {
      const existingDescriptors = await listRuleDescriptors();
      const existingNames = new Set(
        existingDescriptors.map((item) => item.name.trim().toLowerCase()),
      );
      const baseSlug = sanitizeArchiveSlug(preferredBaseName);
      let candidateName = `${baseSlug}-copy`;
      let suffix = 2;
      while (existingNames.has(candidateName.toLowerCase())) {
        candidateName = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      const importRoot = path.join(getUserDataPath(), "data", "rule-files", "community-imports", candidateName);
      fs.mkdirSync(importRoot, { recursive: true });
      const created = await createProjectRule({ name: candidateName, rootPath: importRoot });
      return created.id;
    });
  const resolveImagesDir = deps.resolveImagesDir ?? getImagesDir;
  const resolveDownloadsDir =
    deps.resolveDownloadsDir ?? (() => path.join(getUserDataPath(), "exports"));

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
    const license = request.license ?? DEFAULT_LICENSE;
    const visibility = request.visibility ?? DEFAULT_VISIBILITY;
    const author = (request.author ?? "").trim();
    let title = (request.title ?? "").trim();
    let description = (request.description ?? "").trim();
    let payload: CommunitySharePayload;
    let media: CommunityShareMediaDraft[] = [];
    let redactions: CommunityShareMcpRedaction[] = [];
    const extraIssues: CommunityShareScanIssue[] = [];

    if (request.kind === "prompt") {
      const prompt = deps.promptDB.getById(request.assetId);
      if (prompt === null) {
        throw new Error(`Prompt not found: ${request.assetId}`);
      }
      if (title.length === 0) {
        title = prompt.title;
      }
      if (description.length === 0 && typeof prompt.description === "string") {
        description = prompt.description;
      }
      const tags = request.tags ?? prompt.tags ?? [];
      const variables = prompt.variables.map((item) => ({
        name: item.name,
        defaultValue: item.defaultValue,
        description: item.label,
        type: item.type,
        options: item.options,
        required: item.required,
      }));
      payload = {
        kind: "prompt",
        promptType: prompt.promptType ?? "text",
        content: prompt.userPrompt,
        systemPrompt: prompt.systemPrompt ?? undefined,
        variables,
        tags,
      };
      if (request.includeMedia !== false) {
        const loaded = loadPromptShareMediaDrafts(
          prompt.images,
          resolveImagesDir(),
        );
        media = loaded.media;
        extraIssues.push(...loaded.issues);
      }
    } else if (request.kind === "rule") {
      if (!isRuleFileId(request.assetId)) {
        throw new Error(`Invalid ruleId: ${request.assetId}`);
      }
      const rule = await readRule(request.assetId);
      if (title.length === 0) {
        title = rule.name;
      }
      payload = {
        kind: "rule",
        content: rule.content,
        fileName: rule.name,
        tags: request.tags ?? [],
      };
    } else {
      const server = mcpLibrary.getServer(request.assetId);
      if (server === null) {
        throw new Error(`MCP server not found: ${request.assetId}`);
      }
      if (title.length === 0) {
        title = server.displayName || server.name;
      }
      if (description.length === 0 && typeof server.description === "string") {
        description = server.description;
      }
      const mergedEnv: Record<string, string> = {
        ...(server.envRefs ?? {}),
        ...(server.env ?? {}),
      };
      const mergedHeaders: Record<string, string> = {
        ...(server.headerRefs ?? {}),
        ...(server.headers ?? {}),
      };
      const sanitized = sanitizeMcpServerForShare({
        name: server.name,
        transport: toShareMcpTransport(server.transport),
        command: server.command,
        args: server.args,
        url: server.url,
        env: mergedEnv,
        headers: mergedHeaders,
        tags: request.tags ?? server.tags ?? [],
      });
      payload = sanitized.payload;
      redactions = sanitized.redactions;
      extraIssues.push(...sanitized.issues);
    }

    const validation = validateCommunityShareSubmission({
      kind: request.kind,
      title,
      description,
      author,
      license,
      payload,
      mediaCount: media.length,
    });

    const mergedIssues = [...extraIssues, ...validation.issues];
    const blockingReasons = mergedIssues
      .filter((item) => item.severity === "error")
      .map((item) => item.message);
    const existingShare =
      localStore.getPublicRecordByAsset(request.kind, request.assetId) ??
      undefined;

    return {
      kind: request.kind,
      assetId: request.assetId,
      title,
      description,
      author,
      license,
      visibility,
      payload,
      media,
      redactions,
      issues: mergedIssues,
      blocked: blockingReasons.length > 0,
      blockingReasons,
      textBytes: validation.textBytes,
      contentDigest: computeShareContentDigest(
        title,
        description,
        license,
        payload,
      ),
      existingShare,
    };
  };

  return {
    listLocalRecords: () => localStore.listPublicRecords(),

    prepareShare,

    publishShare: async (request: PublishCommunityShareRequest) => {
      const prepared = await prepareShare(request);
      if (prepared.blocked) {
        throw new Error(
          `Publish blocked: ${prepared.blockingReasons.join("; ")}`,
        );
      }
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
      return client.fetchSharePreview(kind, shareId);
    },

    importShare: async (request: ImportCommunityShareRequest) => {
      return executeImportCommunityShare(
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
    },
  };
}
