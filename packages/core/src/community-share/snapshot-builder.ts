import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isRuleFileId } from "@prompthub/shared";
import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityPackageShareKind,
  type CommunityPackageSourceMode,
  type CommunityShareKind,
  type CommunityShareLicense,
  type CommunityShareLocalRecord,
  type CommunityShareMcpRedaction,
  type CommunityShareMediaDraft,
  type CommunitySharePackagePayload,
  type CommunitySharePayload,
  type CommunityShareScanIssue,
  type CommunityShareVisibility,
  type McpTransport,
  type PackageShareInspectionResult,
  type PrepareCommunityShareRequest,
  type PreparedCommunitySharePreview,
  type Prompt,
  type RuleFileId,
} from "@prompthub/shared/types";
import {
  isCommunityPackageShareKind,
  isCommunityShareKind,
} from "@prompthub/shared/utils/community-share-deep-link";
import { containsAdvertisingLink } from "@prompthub/shared/utils/community-share-rules";
import {
  detectImageMimeFromMagicBytes,
  sanitizeMcpServerForShare,
  validateCommunityShareImageBytes,
  validateCommunityShareSubmission,
} from "@prompthub/shared/utils/community-share-sanitizer";

import type { CoreMcpLibraryService } from "../mcp-library";
import { computeShareContentDigest } from "./client-helpers";
import type { PublishPreparedPackageShareInput } from "./package-client";
import {
  buildVerifiedPackageZipBuffer,
  computePackageDirectoryContentDigest,
  parseGitHubRepoForShare,
} from "./package-share";
import {
  isStandaloneRuleAssetId,
  parseStandalonePackageAssetPath,
  parseStandaloneRuleAssetPath,
  readStandaloneRuleShareFile,
} from "./standalone-assets";

/** 默认分享协议。 */
export const DEFAULT_COMMUNITY_SHARE_LICENSE: CommunityShareLicense =
  "CC-BY-4.0";

/** 默认分享可见性。 */
export const DEFAULT_COMMUNITY_SHARE_VISIBILITY: CommunityShareVisibility =
  "public";

/** 最小 Prompt 只读接口（兼容 Core `PromptDB` 与 Desktop `PromptDB`）。 */
export interface CommunitySharePromptReader {
  getById: (id: string) => Prompt | null;
}

/** 社区分享快照与漂移检测所需依赖。 */
export interface CommunityShareSnapshotDeps {
  promptDB: CommunitySharePromptReader;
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
  /** 可选：解析托管 Skill / Plugin 的本地包目录，供 `resolveLocalRecordPendingChanges` 检测包内容漂移。 */
  resolvePackageDir?: (
    kind: CommunityPackageShareKind,
    assetId: string,
  ) => string | null;
}

/** 不含本地已分享记录字段的脱敏快照结果。 */
export type CommunityShareSnapshot = Omit<
  PreparedCommunitySharePreview,
  "existingShare"
>;

/** 独立本地规则文件的分享快照组装参数。 */
export interface StandaloneRuleShareSnapshotInput {
  assetId: string;
  fileName: string;
  content: string;
  targetFormat?: string;
  title?: string;
  description?: string;
  author?: string;
  license?: CommunityShareLicense;
  visibility?: CommunityShareVisibility;
  tags?: string[];
}

/** Skill / Plugin 包级分享组装输入参数。 */
export interface BuildCommunityPackagePublishInputParams {
  kind: CommunityPackageShareKind;
  assetId: string;
  name: string;
  description: string;
  packageDir: string;
  sourceUrl?: string;
  branch?: string;
  subpath?: string;
  sourceMode?: CommunityPackageSourceMode;
  title?: string;
  descriptionOverride?: string;
  author?: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  tags?: string[];
}

/** Skill / Plugin 包级分享组装结果（可直接提交给客户端或用于 dry-run 预览）。 */
export interface PreparedCommunityPackagePublish {
  inspection: PackageShareInspectionResult;
  effectiveMode: CommunityPackageSourceMode;
  zipByteLength: number;
  zipSha256: string;
  publishInput: PublishPreparedPackageShareInput;
}

/**
 * 将本地 MCP 传输协议映射为社区分享标准传输协议。
 *
 * @param transport - 本地 MCP 传输类型
 * @returns 社区分享协议值
 * @throws {Error} 本函数不主动抛出异常
 */
export function toShareMcpTransport(
  transport: McpTransport,
): "stdio" | "http" | "sse" {
  if (transport === "streamable-http") {
    return "http";
  }
  return transport;
}

/**
 * 将社区分享 MCP 传输协议还原为本地 `McpTransport`。
 *
 * @param transport - 社区分享协议值
 * @returns 本地 `McpTransport`
 * @throws {Error} 本函数不主动抛出异常
 */
export function fromShareMcpTransport(
  transport: "stdio" | "http" | "sse",
): McpTransport {
  if (transport === "http") {
    return "streamable-http";
  }
  return transport;
}

/**
 * 规范化可选包来源分支名。
 *
 * @param branch - 原始分支名
 * @returns 去空白后的非空分支名或 `undefined`
 */
export function normalizeOptionalPackageBranch(
  branch: string | null | undefined,
): string | undefined {
  if (typeof branch !== "string") {
    return undefined;
  }
  const trimmed = branch.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 规范化可选包仓库子路径。
 *
 * @param subpath - 原始子路径
 * @returns POSIX 风格相对子路径或 `undefined`
 */
export function normalizeOptionalPackageSubpath(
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

/**
 * 清理自动带入的包描述（剔除 `Installed from ...` 占位与含广告外链的文本）。
 *
 * @param rawDescription - 原始包简介
 * @returns 安全的默认简介文本
 */
export function sanitizeAutoPackageDescription(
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

/**
 * 从本地 Prompt 图片目录加载最多 4 张样例图片并校验魔数与 2MB 上限。
 *
 * @param imageNames - Prompt 关联图片文件名列表
 * @param imagesDir - 本地图片目录绝对路径
 * @returns 合法图片草稿数组与扫描问题数组
 * @throws {Error} 本函数不主动抛出异常
 */
export function loadPromptShareMediaDrafts(
  imageNames: string[] | undefined,
  imagesDir: string,
): { media: CommunityShareMediaDraft[]; issues: CommunityShareScanIssue[] } {
  const media: CommunityShareMediaDraft[] = [];
  const issues: CommunityShareScanIssue[] = [];
  if (!Array.isArray(imageNames) || imageNames.length === 0) {
    return { media, issues };
  }
  const root = path.resolve(imagesDir);
  if (imageNames.length > COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT) {
    issues.push({
      code: "MEDIA_TRUNCATED_WARNING",
      severity: "warning",
      field: "media",
      message: `最多支持上传 ${COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT} 张样例图，超出部分将不会上传`,
    });
  }
  const selected = imageNames.slice(0, COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT);
  for (const rawName of selected) {
    const safeName = path.basename(rawName);
    const fullPath = path.resolve(root, safeName);
    if (!fullPath.startsWith(`${root}${path.sep}`) || !fs.existsSync(fullPath)) {
      issues.push({
        code: "MEDIA_FILE_MISSING",
        severity: "warning",
        field: "media",
        message: `样例图片不存在，已跳过：${safeName}`,
      });
      continue;
    }
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      issues.push({
        code: "MEDIA_UNSAFE_PATH",
        severity: "error",
        field: "media",
        message: `样例图片路径不安全（拒绝符号链接或非常规文件）：${safeName}`,
      });
      continue;
    }
    const bytes = new Uint8Array(fs.readFileSync(fullPath));
    const detected = detectImageMimeFromMagicBytes(bytes);
    if (detected === null) {
      issues.push({
        code: "MEDIA_UNSUPPORTED_FORMAT",
        severity: "error",
        field: "media",
        message: `样例图片格式不受支持：${safeName}`,
      });
      continue;
    }
    const checkErr = validateCommunityShareImageBytes(bytes, detected);
    if (checkErr !== null) {
      issues.push({
        code: "MEDIA_VALIDATION_FAILED",
        severity: "error",
        field: "media",
        message: `${safeName}: ${checkErr}`,
      });
      continue;
    }
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    media.push({
      filename: safeName,
      mimeType: detected,
      base64Data: Buffer.from(bytes).toString("base64"),
      sizeBytes: bytes.byteLength,
      sha256,
    });
  }
  return { media, issues };
}

function finalizeCommunityShareSnapshot(params: {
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
  extraIssues: CommunityShareScanIssue[];
}): CommunityShareSnapshot {
  const validation = validateCommunityShareSubmission({
    kind: params.kind,
    title: params.title,
    description: params.description,
    author: params.author,
    license: params.license,
    payload: params.payload,
    mediaCount: params.media.length,
  });

  const mergedIssues = [...params.extraIssues, ...validation.issues];
  const blockingReasons = mergedIssues
    .filter((item) => item.severity === "error")
    .map((item) => item.message);

  return {
    kind: params.kind,
    assetId: params.assetId,
    title: params.title,
    description: params.description,
    author: params.author,
    license: params.license,
    visibility: params.visibility,
    payload: params.payload,
    media: params.media,
    redactions: params.redactions,
    issues: mergedIssues,
    blocked: blockingReasons.length > 0,
    blockingReasons,
    textBytes: validation.textBytes,
    contentDigest: computeShareContentDigest(
      params.title,
      params.description,
      params.license,
      params.payload,
    ),
  };
}

/**
 * 为直接传入的本地规则文件内容执行标准安全扫描并组装分享快照（用于 CLI 本地规则文件直投）。
 *
 * @param input - 本地规则文件内容与元信息
 * @returns 脱敏规则快照与扫描结果
 */
export function buildStandaloneRuleShareSnapshot(
  input: StandaloneRuleShareSnapshotInput,
): CommunityShareSnapshot {
  const license = input.license ?? DEFAULT_COMMUNITY_SHARE_LICENSE;
  const visibility = input.visibility ?? DEFAULT_COMMUNITY_SHARE_VISIBILITY;
  const author = (input.author ?? "").trim();
  const defaultTitle =
    path.basename(input.fileName, path.extname(input.fileName)).trim() ||
    input.fileName;
  const title = (input.title ?? "").trim() || defaultTitle;
  const description = (input.description ?? "").trim();
  const tags = (input.tags ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, COMMUNITY_SHARE_LIMITS.MAX_TAGS);

  const payload: CommunitySharePayload = {
    kind: "rule",
    content: input.content,
    targetFormat: input.targetFormat,
    fileName: input.fileName,
    tags,
  };

  return finalizeCommunityShareSnapshot({
    kind: "rule",
    assetId: input.assetId,
    title,
    description,
    author,
    license,
    visibility,
    payload,
    media: [],
    redactions: [],
    extraIssues: [],
  });
}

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
  const hasExplicitDescription = request.description !== undefined;
  let description = hasExplicitDescription ? request.description!.trim() : "";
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
    if (!hasExplicitDescription && typeof prompt.description === "string") {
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
    const standalonePath = parseStandaloneRuleAssetPath(request.assetId);
    if (standalonePath !== null) {
      const standaloneFile = readStandaloneRuleShareFile(standalonePath);
      return buildStandaloneRuleShareSnapshot({
        assetId: standaloneFile.assetId,
        fileName: standaloneFile.fileName,
        content: standaloneFile.content,
        targetFormat: standaloneFile.targetFormat,
        title: request.title,
        description: request.description,
        author: request.author,
        license,
        visibility,
        tags: request.tags,
      });
    }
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
    if (!hasExplicitDescription && typeof server.description === "string") {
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

  return finalizeCommunityShareSnapshot({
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
    extraIssues,
  });
}

/**
 * 计算本地原始资产本身的脱敏内容摘要基线（不叠加分享表单自定义标题/简介/标签，且跳过媒体磁盘读取）。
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
    if (isCommunityPackageShareKind(record.kind)) {
      if (
        typeof record.sourceDigest !== "string" ||
        record.sourceDigest.length === 0
      ) {
        return false;
      }
      const packageDir =
        parseStandalonePackageAssetPath(record.assetId) ??
        deps.resolvePackageDir?.(record.kind, record.assetId) ??
        null;
      if (!packageDir || !fs.existsSync(packageDir)) {
        return false;
      }
      const currentPackageDigest =
        computePackageDirectoryContentDigest(packageDir);
      return currentPackageDigest !== record.sourceDigest;
    }

    if (!isCommunityShareKind(record.kind)) {
      return false;
    }
    if (record.kind === "rule") {
      if (isStandaloneRuleAssetId(record.assetId)) {
        const standalonePath = parseStandaloneRuleAssetPath(record.assetId);
        if (standalonePath === null) {
          return false;
        }
        const standaloneFile = readStandaloneRuleShareFile(standalonePath);
        if (standaloneFile.content.trim().length === 0) {
          return false;
        }
      } else {
        if (!isRuleFileId(record.assetId)) {
          return false;
        }
        const rule = await deps.readRule(record.assetId);
        if (rule.exists === false && rule.content.trim().length === 0) {
          return false;
        }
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

/**
 * 统一执行 Skill / Plugin 包安全预检、单次读取打 ZIP、自动识别 GitHub 源或 ZIP 直传模式，
 * 并构造 Desktop 与 CLI 完全一致的社区发布载荷。
 *
 * @param params - 包元信息、目录路径与可选覆盖字段
 * @returns 校验通过的包发布载荷与预检摘要
 * @throws {Error} 当包安全预检未通过、ZIP 超限或指定 GitHub 模式但无合法仓库地址时抛出异常
 */
export function buildCommunityPackagePublishInput(
  params: BuildCommunityPackagePublishInputParams,
): PreparedCommunityPackagePublish {
  const built = buildVerifiedPackageZipBuffer({
    kind: params.kind,
    assetId: params.assetId,
    name: params.name,
    description: params.description,
    packageDir: params.packageDir,
    sourceUrl: params.sourceUrl,
    branch: params.branch,
    subpath: params.subpath,
  });
  const resolvedGitHub = parseGitHubRepoForShare(
    params.sourceUrl,
    params.branch,
    params.subpath,
  );
  const effectiveMode =
    params.sourceMode ?? (resolvedGitHub ? "github" : "zip");
  if (effectiveMode === "github" && resolvedGitHub === undefined) {
    throw new Error(
      "GitHub publish mode requires a valid public https://github.com/<owner>/<repo> URL",
    );
  }

  const tags = (params.tags ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, COMMUNITY_SHARE_LIMITS.MAX_TAGS);
  const safetySummary =
    built.inspection.checks.find((item) => item.id === "security")?.message ??
    "Local static safety scan passed";
  const payload: CommunitySharePackagePayload =
    effectiveMode === "github"
      ? {
          kind: params.kind,
          sourceMode: "github",
          name: params.name,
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
          kind: params.kind,
          sourceMode: "zip",
          name: params.name,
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

  return {
    inspection: built.inspection,
    effectiveMode,
    zipByteLength: built.zipBytes.byteLength,
    zipSha256: built.zipSha256,
    publishInput: {
      kind: params.kind,
      assetId: params.assetId,
      title: (params.title ?? params.name).trim() || params.name,
      description: (params.descriptionOverride ?? params.description).trim(),
      author: (params.author ?? "").trim(),
      license: params.license,
      visibility: params.visibility,
      tags,
      payload,
      packageZipBase64:
        effectiveMode === "zip"
          ? Buffer.from(built.zipBytes).toString("base64")
          : undefined,
      sourceDigest: built.contentDigest,
    },
  };
}
