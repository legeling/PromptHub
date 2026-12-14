import {
  computeShareContentDigest,
  type CoreMcpLibraryService,
} from "@prompthub/core";
import { isRuleFileId } from "@prompthub/shared";
import type {
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunityShareMcpRedaction,
  CommunityShareMediaDraft,
  CommunitySharePayload,
  CommunityShareScanIssue,
  CommunityShareVisibility,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
  RuleFileId,
} from "@prompthub/shared/types";
import { isCommunityShareKind } from "@prompthub/shared/utils/community-share-deep-link";
import {
  sanitizeMcpServerForShare,
  validateCommunityShareSubmission,
} from "@prompthub/shared/utils/community-share-sanitizer";
import type { PromptDB } from "../database/prompt";
import {
  loadPromptShareMediaDrafts,
  toShareMcpTransport,
} from "./community-share-helpers";

/** 默认分享协议。 */
export const DEFAULT_COMMUNITY_SHARE_LICENSE: CommunityShareLicense = "CC-BY-4.0";

/** 默认分享可见性。 */
export const DEFAULT_COMMUNITY_SHARE_VISIBILITY: CommunityShareVisibility = "public";

/** 社区分享快照与漂移检测所需依赖。 */
export interface CommunityShareSnapshotDeps {
  promptDB: PromptDB;
  mcpLibrary: CoreMcpLibraryService;
  readRule: (
    ruleId: RuleFileId,
  ) => Promise<{
    name: string;
    content: string;
    exists?: boolean;
    platformId?: string;
    platformName?: string;
  }>;
  resolveImagesDir: () => string;
}

/** 不含本地已分享记录字段的脱敏快照结果。 */
export type CommunityShareSnapshot = Omit<
  PreparedCommunitySharePreview,
  "existingShare"
>;

/**
 * 读取本地 Prompt / Rules / MCP 资产并执行脱敏与安全扫描，生成标准分享快照与内容摘要。
 *
 * @param deps - 本地资产读取依赖
 * @param request - 分享准备请求参数
 * @returns 脱敏载荷、媒体草稿、安全问题列表与 SHA-256 `contentDigest`
 * @throws {Error} 当目标 Prompt / Rule / MCP 不存在或 `ruleId` 非法时抛出异常
 */
export async function buildCommunityShareSnapshot(
  deps: CommunityShareSnapshotDeps,
  request: PrepareCommunityShareRequest,
): Promise<CommunityShareSnapshot> {
  const license = request.license ?? DEFAULT_COMMUNITY_SHARE_LICENSE;
  const visibility = request.visibility ?? DEFAULT_COMMUNITY_SHARE_VISIBILITY;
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
        deps.resolveImagesDir(),
      );
      media = loaded.media;
      extraIssues.push(...loaded.issues);
    }
  } else if (request.kind === "rule") {
    if (!isRuleFileId(request.assetId)) {
      throw new Error(`Invalid ruleId: ${request.assetId}`);
    }
    const rule = await deps.readRule(request.assetId);
    if (title.length === 0) {
      title = rule.name;
    }
    const rawTargetFormat = rule.platformName?.trim() || rule.platformId?.trim();
    const targetFormat =
      rawTargetFormat && rawTargetFormat !== "workspace"
        ? rawTargetFormat.slice(0, 64)
        : undefined;
    payload = {
      kind: "rule",
      content: rule.content,
      targetFormat,
      fileName: rule.name,
      tags: request.tags ?? [],
    };
  } else {
    const server = deps.mcpLibrary.getServer(request.assetId);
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
  };
}

/**
 * 计算本地原始资产本身的脱敏内容摘要基线（不叠加分享表单自定义标题/简介/标签，且跳过媒体磁盘读取）。
 * 用于与发布/更新时记录的 `sourceDigest` 比对，精准识别 Prompt / Rules / MCP 本地改动。
 *
 * @param deps - 本地资产读取依赖
 * @param kind - 资产类型
 * @param assetId - 本地资产 ID
 * @param license - 当前分享记录的协议类型
 * @returns 64 位小写十六进制 SHA-256 摘要
 * @throws {Error} 当目标本地资产不存在或读取失败时抛出异常
 */
export async function computeLocalAssetSourceDigest(
  deps: CommunityShareSnapshotDeps,
  kind: CommunityShareKind,
  assetId: string,
  license: CommunityShareLicense,
): Promise<string> {
  const snapshot = await buildCommunityShareSnapshot(deps, {
    kind,
    assetId,
    license,
    visibility: DEFAULT_COMMUNITY_SHARE_VISIBILITY,
    includeMedia: false,
  });
  return snapshot.contentDigest;
}

/**
 * 实时检测单条已发布本地分享记录是否存在未同步的本地修改（漂移态）。
 * 若对应本地资产已被删除或读取异常，安全降级返回 `false`，绝不阻断整体记录列表加载。
 *
 * @param deps - 本地资产读取依赖
 * @param record - 本地已分享记录
 * @returns 是否存在待同步修改
 * @throws {Error} 本函数内部兜底所有单条读取异常，不对外抛出
 */
export async function resolveLocalRecordPendingChanges(
  deps: CommunityShareSnapshotDeps,
  record: CommunityShareLocalRecord,
): Promise<boolean> {
  try {
    if (!isCommunityShareKind(record.kind)) {
      return false;
    }
    if (record.kind === "rule") {
      if (!isRuleFileId(record.assetId)) {
        return false;
      }
      const rule = await deps.readRule(record.assetId);
      if (rule.exists === false && rule.content.trim().length === 0) {
        return false;
      }
    }

    if (
      typeof record.sourceDigest === "string" &&
      record.sourceDigest.length > 0
    ) {
      const currentSourceDigest = await computeLocalAssetSourceDigest(
        deps,
        record.kind,
        record.assetId,
        record.license,
      );
      return currentSourceDigest !== record.sourceDigest;
    }

    const legacySnapshot = await buildCommunityShareSnapshot(deps, {
      kind: record.kind,
      assetId: record.assetId,
      title: record.title,
      author: record.author,
      license: record.license,
      visibility: record.visibility,
      includeMedia: false,
    });
    return legacySnapshot.contentDigest !== record.contentDigest;
  } catch {
    return false;
  }
}
