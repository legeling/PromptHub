import {
  COMMUNITY_SHARE_ALL_KINDS,
  COMMUNITY_SHARE_LICENSES,
  type CommunityShareCatalogKind,
  type CommunityShareLicense,
  type CommunityShareLocalRecord,
  type CommunitySharePublishResult,
  type CommunityShareScanIssue,
  type CommunityShareVisibility,
  type PackageShareCheckItem,
} from "@prompthub/shared/types";
import { isValidCommunityShareId } from "@prompthub/shared/utils/community-share-deep-link";
import {
  isValidCommunityShareLicense,
  validateCommunityShareMetadata,
} from "@prompthub/shared/utils/community-share-rules";

import {
  buildCommunityPackagePublishInput,
  buildCommunityShareSnapshot,
  buildStandaloneRuleShareSnapshot,
  CommunityShareLocalStoreError,
  computeLocalAssetSourceDigest,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  DEFAULT_COMMUNITY_SHARE_LICENSE,
  DEFAULT_COMMUNITY_SHARE_VISIBILITY,
  inspectPackageDirectoryForShare,
  type CommunityShareLocalStore,
  type CommunityShareSnapshot,
  type CommunityShareSnapshotDeps,
  type PreparedCommunityPackagePublish,
} from "../community-share";
import { coreRulesWorkspaceService } from "../rules-workspace-default";
import { getImagesDir } from "../runtime-paths";
import {
  ensureNoUnknownOptions,
  optionalPositional,
  parseCsv,
  requirePositional,
  takeFlag,
  takeOption,
} from "./args";
import { emitSuccess } from "./io";
import {
  resolveRecordedAssetForUpdate,
  resolveShareMcpAsset,
  resolveSharePluginAsset,
  resolveSharePromptAsset,
  resolveShareRuleAsset,
  resolveShareServiceBaseUrl,
  resolveShareSkillAsset,
  type ResolvedSharePackageTarget,
  type ResolvedShareRuleTarget,
} from "./share-assets";
import {
  CliError,
  EXIT_CODES,
  type CliContext,
  type CliDatabaseHooks,
} from "./types";

export const SHARE_HELP = [
  "Share 命令（一键投稿到 PromptHub 社区商店与本机管理）",
  "",
  "用法:",
  "  prompthub share prompt <id|标题|关键词> [options]",
  "  prompthub share mcp <id|名称> [options]",
  "  prompthub share rule <id|名称|文件路径> [options]",
  "  prompthub share skill <id|名称|本地目录路径> [options]",
  "  prompthub share plugin <id|名称|本地目录路径> [options]",
  "  prompthub share list [--kind all|prompt|skill|mcp|plugin|rule]",
  "  prompthub share update <shareId> [options]",
  "  prompthub share remove <shareId> [--service-url <url>]",
  "",
  "可选参数（全部可选，默认零填表直接公开发布到社区商店）:",
  "  --title <text>              覆盖展示标题",
  "  --description <text>        覆盖简介",
  "  --author <name>             署作者名",
  "  --tags a,b                  覆盖标签（逗号分隔）",
  "  --license <license>         开源/知识共享协议：MIT|Apache-2.0|CC-BY-4.0|CC0-1.0（Skill/Plugin 优先沿用源包声明，其余默认 CC-BY-4.0）",
  "  --unlisted                  仅持链接可访问（默认 public 公开入社区商店）",
  "  --public                    更新时显式切换为公开入社区商店",
  "  --dry-run                   仅执行安全预检并输出脱敏摘要，不发出网络请求",
  "  --service-url <url>         覆盖社区商店边缘服务地址（测试或自建服务使用）",
  "",
  "说明:",
  "  1. 全 5 类资产均执行与桌面端一致的脱敏与安全检查（拦截 API Key、私钥、广告外链、本机隐私路径与非法软链）。",
  "  2. Skill / Plugin 自动判定 GitHub 公开源登记或安检后 ZIP 直传，无需手动选择模式。",
  "  3. 本地管理台账与桌面端共享 secrets/community-shares.json，支持跨端查看、更新与下架。",
  "  4. 若同一本地资产此前已发布，再次执行 share <kind> 会返回 CONFLICT 并提示改用 `prompthub share update <shareId>`。",
  "",
  "示例:",
  '  prompthub share prompt "Code Review"',
  "  prompthub share mcp github-mcp --dry-run",
  "  prompthub share rule ./CLAUDE.md",
  "  prompthub share skill ./my-skill --tags coding,review",
  "  prompthub share plugin my-plugin --license MIT",
  "  prompthub --output table share list",
  "  prompthub share update abcdef234567",
  "  prompthub share remove abcdef234567",
].join("\n");

interface ParsedShareOptions {
  positionals: string[];
  title?: string;
  description?: string;
  author?: string;
  tags?: string[];
  license?: CommunityShareLicense;
  visibility?: CommunityShareVisibility;
  dryRun: boolean;
  serviceUrl?: string;
}

const VALID_LIST_KINDS = new Set<string>(["all", ...COMMUNITY_SHARE_ALL_KINDS]);
const VALUE_TAKING_SHARE_OPTIONS = new Set([
  "--title",
  "--description",
  "--author",
  "--tags",
  "--license",
  "--service-url",
  "--kind",
]);

function hasShareHelpFlag(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (VALUE_TAKING_SHARE_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (token === "--help" || token === "-h") {
      return true;
    }
  }
  return false;
}

function parseLicenseOption(
  rawValue: string | undefined,
): CommunityShareLicense | undefined {
  if (rawValue === undefined) {
    return undefined;
  }
  const trimmed = rawValue.trim();
  if (!isValidCommunityShareLicense(trimmed)) {
    throw new CliError(
      "USAGE_ERROR",
      `--license 必须是 ${COMMUNITY_SHARE_LICENSES.join("|")}，收到: ${rawValue}`,
      EXIT_CODES.USAGE,
    );
  }
  return trimmed;
}

function parseListKindOption(
  rawValue: string | undefined,
): "all" | CommunityShareCatalogKind {
  if (rawValue === undefined) {
    return "all";
  }
  const normalized = rawValue.trim().toLowerCase();
  if (!VALID_LIST_KINDS.has(normalized)) {
    throw new CliError(
      "USAGE_ERROR",
      `--kind 必须是 all|prompt|skill|mcp|plugin|rule，收到: ${rawValue}`,
      EXIT_CODES.USAGE,
    );
  }
  return normalized as "all" | CommunityShareCatalogKind;
}

function parseShareCommonOptions(
  args: string[],
  maxPositionals: number,
): ParsedShareOptions {
  const working = [...args];
  const title = takeOption(working, "--title");
  const description = takeOption(working, "--description");
  const author = takeOption(working, "--author");
  const rawTags = takeOption(working, "--tags");
  const tags = rawTags === undefined ? undefined : (parseCsv(rawTags) ?? []);
  const license = parseLicenseOption(takeOption(working, "--license"));
  const unlisted = takeFlag(working, "--unlisted");
  const isPublic = takeFlag(working, "--public");
  const dryRun = takeFlag(working, "--dry-run");
  const serviceUrl = takeOption(working, "--service-url");
  takeFlag(working, "--json");
  ensureNoUnknownOptions(working);

  const unexpectedShortFlags = working.filter(
    (token) => token.startsWith("-") && token.length > 1,
  );
  if (unexpectedShortFlags.length > 0) {
    throw new CliError(
      "USAGE_ERROR",
      `未知参数: ${unexpectedShortFlags.join(", ")}`,
      EXIT_CODES.USAGE,
    );
  }
  if (working.length > maxPositionals) {
    throw new CliError(
      "USAGE_ERROR",
      `多余的位置参数: ${working.slice(maxPositionals).join(" ")}`,
      EXIT_CODES.USAGE,
    );
  }
  if (unlisted && isPublic) {
    throw new CliError(
      "USAGE_ERROR",
      "--unlisted 与 --public 不能同时使用",
      EXIT_CODES.USAGE,
    );
  }

  return {
    positionals: working,
    title,
    description,
    author,
    tags,
    license,
    visibility: unlisted ? "unlisted" : isPublic ? "public" : undefined,
    dryRun,
    serviceUrl,
  };
}

function buildSecurityBlockedError(params: {
  kind: CommunityShareCatalogKind;
  dryRun: boolean;
  blockingReasons: string[];
  issues?: CommunityShareScanIssue[];
  checks?: PackageShareCheckItem[];
}): CliError {
  const suggestions = new Set<string>();
  for (const issue of params.issues ?? []) {
    if (issue.severity === "error" && issue.suggestion) {
      suggestions.add(issue.suggestion);
    }
  }
  for (const check of params.checks ?? []) {
    if (check.status === "error" && check.suggestion) {
      suggestions.add(check.suggestion);
    }
  }
  const suggestionList = [...suggestions];
  const suggestionSuffix =
    suggestionList.length > 0
      ? `；修复建议：${suggestionList.join("；")}`
      : "";
  return new CliError(
    "SHARE_SECURITY_BLOCKED",
    `安全扫描未通过，已阻止分享（${params.kind}）：${params.blockingReasons.join("；")}${suggestionSuffix}`,
    EXIT_CODES.CONFLICT,
    {
      kind: params.kind,
      dryRun: params.dryRun,
      blocked: true,
      blockingReasons: params.blockingReasons,
      ...(params.issues !== undefined ? { issues: params.issues } : {}),
      ...(params.checks !== undefined ? { checks: params.checks } : {}),
      suggestions: suggestionList,
    },
  );
}

function mapRemoteShareError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }
  if (error instanceof CommunityShareLocalStoreError) {
    const details: Record<string, unknown> = {};
    if (error.rollbackStatus !== undefined) {
      details.rollbackStatus = error.rollbackStatus;
    }
    if (error.remoteShareId !== undefined) {
      details.remoteShareId = error.remoteShareId;
    }
    if (error.remoteShareUrl !== undefined) {
      details.remoteShareUrl = error.remoteShareUrl;
    }
    if (error.remoteVersion !== undefined) {
      details.remoteVersion = error.remoteVersion;
    }
    return new CliError(
      error.code,
      error.message,
      EXIT_CODES.IO,
      Object.keys(details).length > 0 ? details : undefined,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("mismatched service origin")) {
    return new CliError("SHARE_ORIGIN_MISMATCH", message, EXIT_CODES.CONFLICT);
  }
  if (
    message.includes("Community share Edge API") ||
    message.includes("Invalid community share Edge API URL")
  ) {
    return new CliError("USAGE_ERROR", message, EXIT_CODES.USAGE);
  }
  if (message.includes("Management token not found")) {
    return new CliError("NOT_FOUND", message, EXIT_CODES.NOT_FOUND);
  }
  if (
    message.includes("blocked by security check") ||
    message.includes("publish blocked") ||
    message.includes("exceeds")
  ) {
    return new CliError("SHARE_SECURITY_BLOCKED", message, EXIT_CODES.CONFLICT);
  }
  return new CliError("SHARE_REMOTE_ERROR", message, EXIT_CODES.IO);
}

async function runWithAssetLock<T>(
  localStore: CommunityShareLocalStore,
  kind: CommunityShareCatalogKind,
  assetId: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    if (localStore.withAssetLock) {
      return await localStore.withAssetLock(kind, assetId, fn);
    }
    return await fn();
  } catch (error) {
    throw mapRemoteShareError(error);
  }
}

function resolveUpdateMetadataFallbacks(
  options: ParsedShareOptions,
  existing: CommunityShareLocalRecord,
): {
  description: string | undefined;
  tags: string[] | undefined;
} {
  const description =
    options.description !== undefined
      ? options.description
      : existing.description && existing.description.length > 0
        ? existing.description
        : undefined;
  const tags =
    options.tags !== undefined
      ? options.tags
      : existing.tags && existing.tags.length > 0
        ? [...existing.tags]
        : undefined;
  return { description, tags };
}

function assertNotAlreadyPublished(
  existing: CommunityShareLocalRecord | null,
): void {
  if (existing === null) {
    return;
  }
  throw new CliError(
    "CONFLICT",
    `该资产已发布到社区商店（shareId: ${existing.shareId}，v${existing.version}，${existing.shareUrl}）；请改用 \`prompthub share update ${existing.shareId}\` 更新版本`,
    EXIT_CODES.CONFLICT,
    {
      shareId: existing.shareId,
      kind: existing.kind,
      version: existing.version,
      shareUrl: existing.shareUrl,
      suggestion: `prompthub share update ${existing.shareId}`,
    },
  );
}

function formatPublishTableRows(
  result: CommunitySharePublishResult,
  sourceMode?: string,
): Array<Record<string, unknown>> {
  return [
    {
      shareId: result.record.shareId,
      kind: result.record.kind,
      title: result.record.title,
      version: result.version,
      visibility: result.record.visibility,
      license: result.record.license,
      ...(sourceMode ? { sourceMode } : {}),
      shareUrl: result.shareUrl,
    },
  ];
}

function formatListTableRows(
  records: CommunityShareLocalRecord[],
): Array<Record<string, unknown>> {
  return records.map((record) => ({
    shareId: record.shareId,
    kind: record.kind,
    title: record.title,
    version: record.version,
    visibility: record.visibility,
    shareUrl: record.shareUrl,
  }));
}

function buildTrackBDryRunSummary(
  snapshot: CommunityShareSnapshot,
  serviceUrl: string,
  existingShare?: CommunityShareLocalRecord,
  action: "publish" | "update" = "publish",
): Record<string, unknown> {
  return {
    dryRun: true,
    action,
    kind: snapshot.kind,
    assetId: snapshot.assetId,
    title: snapshot.title,
    description: snapshot.description,
    author: snapshot.author,
    license: snapshot.license,
    visibility: snapshot.visibility,
    tags: snapshot.payload.tags,
    textBytes: snapshot.textBytes,
    mediaCount: snapshot.media.length,
    redactions: snapshot.redactions,
    warnings: snapshot.issues.filter((item) => item.severity === "warning"),
    blocked: false,
    contentDigest: snapshot.contentDigest,
    serviceUrl,
    ...(existingShare
      ? {
          existingShare: {
            shareId: existingShare.shareId,
            version: existingShare.version,
            shareUrl: existingShare.shareUrl,
            hint: `prompthub share update ${existingShare.shareId}`,
          },
        }
      : {}),
  };
}

function buildPackageDryRunSummary(
  prepared: PreparedCommunityPackagePublish,
  serviceUrl: string,
  existingShare?: CommunityShareLocalRecord,
  action: "publish" | "update" = "publish",
): Record<string, unknown> {
  return {
    dryRun: true,
    action,
    kind: prepared.publishInput.kind,
    assetId: prepared.publishInput.assetId,
    title: prepared.publishInput.title,
    description: prepared.publishInput.description,
    author: prepared.publishInput.author,
    license: prepared.publishInput.license,
    visibility: prepared.publishInput.visibility,
    tags: prepared.publishInput.tags,
    sourceMode: prepared.effectiveMode,
    fileCount: prepared.inspection.fileCount,
    totalBytes: prepared.inspection.totalBytes,
    ...(prepared.effectiveMode === "zip"
      ? {
          zipBytes: prepared.zipByteLength,
          zipSha256: prepared.zipSha256,
        }
      : {
          github: prepared.publishInput.payload.github,
        }),
    checks: prepared.inspection.checks,
    blocked: false,
    sourceDigest: prepared.publishInput.sourceDigest,
    serviceUrl,
    ...(existingShare
      ? {
          existingShare: {
            shareId: existingShare.shareId,
            version: existingShare.version,
            shareUrl: existingShare.shareUrl,
            hint: `prompthub share update ${existingShare.shareId}`,
          },
        }
      : {}),
  };
}

function prepareAndValidatePackagePublish(params: {
  target: ResolvedSharePackageTarget;
  title?: string;
  description?: string;
  author?: string;
  tags?: string[];
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  sourceMode?: "github" | "zip";
  dryRun: boolean;
}): PreparedCommunityPackagePublish {
  const effectiveTitle = (params.title ?? params.target.name).trim() || params.target.name;
  const effectiveDescription = (
    params.description ?? params.target.description
  ).trim();
  const effectiveAuthor = (
    params.author ??
    params.target.defaultAuthor ??
    ""
  ).trim();
  const effectiveTags = params.tags ?? params.target.defaultTags ?? [];

  const metadataIssues = validateCommunityShareMetadata({
    title: effectiveTitle,
    description: effectiveDescription,
    author: effectiveAuthor,
    license: params.license,
  });
  const inspection = inspectPackageDirectoryForShare({
    kind: params.target.kind,
    assetId: params.target.assetId,
    name: params.target.name,
    description: effectiveDescription,
    packageDir: params.target.packageDir,
    sourceUrl: params.target.sourceUrl,
    branch: params.target.branch,
    subpath: params.target.subpath,
  });

  const metadataBlocking = metadataIssues
    .filter((item) => item.severity === "error")
    .map((item) => item.message);
  const allBlockingReasons = [
    ...metadataBlocking,
    ...inspection.blockingReasons,
  ];
  if (allBlockingReasons.length > 0) {
    throw buildSecurityBlockedError({
      kind: params.target.kind,
      dryRun: params.dryRun,
      blockingReasons: allBlockingReasons,
      issues: metadataIssues,
      checks: inspection.checks,
    });
  }

  try {
    return buildCommunityPackagePublishInput({
      kind: params.target.kind,
      assetId: params.target.assetId,
      name: params.target.name,
      description: params.target.description,
      packageDir: params.target.packageDir,
      sourceUrl: params.target.sourceUrl,
      branch: params.target.branch,
      subpath: params.target.subpath,
      sourceMode: params.sourceMode,
      title: effectiveTitle,
      descriptionOverride: effectiveDescription,
      author: effectiveAuthor,
      license: params.license,
      visibility: params.visibility,
      tags: effectiveTags,
    });
  } catch (error) {
    throw buildSecurityBlockedError({
      kind: params.target.kind,
      dryRun: params.dryRun,
      blockingReasons: [error instanceof Error ? error.message : String(error)],
      checks: inspection.checks,
    });
  }
}

async function buildTrackBSnapshotForRuleTarget(
  ruleTarget: ResolvedShareRuleTarget,
  options: {
    title?: string;
    description?: string;
    author?: string;
    tags?: string[];
    license: CommunityShareLicense;
    visibility: CommunityShareVisibility;
  },
  snapshotDeps: CommunityShareSnapshotDeps,
): Promise<{ snapshot: CommunityShareSnapshot; sourceDigest: string }> {
  if (ruleTarget.source === "file") {
    const snapshot = buildStandaloneRuleShareSnapshot({
      assetId: ruleTarget.assetId,
      fileName: ruleTarget.fileName,
      content: ruleTarget.content,
      targetFormat: ruleTarget.targetFormat,
      title: options.title,
      description: options.description,
      author: options.author,
      license: options.license,
      visibility: options.visibility,
      tags: options.tags,
    });
    const baseline = buildStandaloneRuleShareSnapshot({
      assetId: ruleTarget.assetId,
      fileName: ruleTarget.fileName,
      content: ruleTarget.content,
      targetFormat: ruleTarget.targetFormat,
      license: options.license,
      visibility: DEFAULT_COMMUNITY_SHARE_VISIBILITY,
    });
    return { snapshot, sourceDigest: baseline.contentDigest };
  }

  const snapshot = await buildCommunityShareSnapshot(snapshotDeps, {
    kind: "rule",
    assetId: ruleTarget.assetId,
    title: options.title,
    description: options.description,
    author: options.author,
    license: options.license,
    visibility: options.visibility,
    tags: options.tags,
  });
  const sourceDigest = await computeLocalAssetSourceDigest(
    snapshotDeps,
    "rule",
    ruleTarget.assetId,
    snapshot.license,
  );
  return { snapshot, sourceDigest };
}

function createCliSnapshotDeps(partial: {
  promptDB?: CommunityShareSnapshotDeps["promptDB"];
  mcpLibrary?: CommunityShareSnapshotDeps["mcpLibrary"];
}): CommunityShareSnapshotDeps {
  return {
    promptDB:
      partial.promptDB ??
      ({
        getById: () => null,
      } satisfies CommunityShareSnapshotDeps["promptDB"]),
    mcpLibrary:
      partial.mcpLibrary ??
      ({
        getServer: () => null,
      } as unknown as CommunityShareSnapshotDeps["mcpLibrary"]),
    readRule: (ruleId) => coreRulesWorkspaceService.readRuleContent(ruleId),
    resolveImagesDir: getImagesDir,
  };
}

/**
 * 处理 `prompthub share <prompt|mcp|rule|skill|plugin|list|update|remove>` 顶层命令组。
 *
 * @param args - 去除 `share` 后的参数列表
 * @param context - CLI 上下文（IO / 输出格式 / 静默模式）
 * @param databaseHooks - 延迟 SQLite 初始化钩子（`--help` / `list` / 本地文件与目录不触碰 SQLite）
 */
export async function handleShareCommand(
  args: string[],
  context: CliContext,
  databaseHooks: CliDatabaseHooks,
): Promise<void> {
  if (args.length === 0 || hasShareHelpFlag(args)) {
    context.io.stdout(SHARE_HELP);
    return;
  }

  const action = requirePositional(args, 0, "share 子命令");
  const localStore = createCommunityShareLocalStore();

  if (action === "list") {
    const listArgs = args.slice(1);
    const kind = parseListKindOption(takeOption(listArgs, "--kind"));
    takeFlag(listArgs, "--json");
    ensureNoUnknownOptions(listArgs);
    if (listArgs.length > 0) {
      throw new CliError(
        "USAGE_ERROR",
        `share list 不接受多余位置参数: ${listArgs.join(" ")}`,
        EXIT_CODES.USAGE,
      );
    }
    const allRecords = localStore.listPublicRecords();
    const items =
      kind === "all"
        ? allRecords
        : allRecords.filter((record) => record.kind === kind);
    emitSuccess(
      context,
      { kind, total: items.length, items },
      formatListTableRows(items),
    );
    return;
  }

  if (action === "remove") {
    const removeArgs = args.slice(1);
    const serviceUrl = takeOption(removeArgs, "--service-url");
    takeFlag(removeArgs, "--json");
    ensureNoUnknownOptions(removeArgs);
    const shareId = requirePositional(removeArgs, 0, "shareId").trim();
    if (removeArgs.length > 1) {
      throw new CliError(
        "USAGE_ERROR",
        `多余的位置参数: ${removeArgs.slice(1).join(" ")}`,
        EXIT_CODES.USAGE,
      );
    }
    if (!isValidCommunityShareId(shareId)) {
      throw new CliError(
        "USAGE_ERROR",
        `无效的 shareId 格式（应为 12 位小写 base32）: ${shareId}`,
        EXIT_CODES.USAGE,
      );
    }

    const existing = localStore.getPublicRecordByShareId(shareId);
    if (existing === null) {
      throw new CliError(
        "NOT_FOUND",
        `本地未找到分享记录: ${shareId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    const resolvedBaseUrl = resolveShareServiceBaseUrl(serviceUrl);
    const client = createCommunityShareClient({
      resolveEdgeBaseUrl: () => resolvedBaseUrl,
      localStore,
    });
    const removedRecord = await runWithAssetLock(
      localStore,
      existing.kind,
      existing.assetId,
      async () => {
        const lockedExisting = localStore.getPublicRecordByShareId(shareId);
        if (lockedExisting === null) {
          throw new CliError(
            "NOT_FOUND",
            `本地未找到分享记录: ${shareId}`,
            EXIT_CODES.NOT_FOUND,
          );
        }
        await client.unpublishShare(shareId);
        return lockedExisting;
      },
    );

    const payload = {
      removed: true,
      shareId,
      kind: removedRecord.kind,
      title: removedRecord.title,
      shareUrl: removedRecord.shareUrl,
    };
    emitSuccess(context, payload, [payload]);
    return;
  }

  if (action === "update") {
    const options = parseShareCommonOptions(args.slice(1), 1);
    const shareId = requirePositional(options.positionals, 0, "shareId").trim();
    if (!isValidCommunityShareId(shareId)) {
      throw new CliError(
        "USAGE_ERROR",
        `无效的 shareId 格式（应为 12 位小写 base32）: ${shareId}`,
        EXIT_CODES.USAGE,
      );
    }
    const initialExisting = localStore.getPublicRecordByShareId(shareId);
    if (initialExisting === null) {
      throw new CliError(
        "NOT_FOUND",
        `本地未找到分享记录: ${shareId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    const resolvedBaseUrl = resolveShareServiceBaseUrl(options.serviceUrl);
    const client = createCommunityShareClient({
      resolveEdgeBaseUrl: () => resolvedBaseUrl,
      localStore,
    });

    const executeUpdate = async (): Promise<void> => {
      const existing = localStore.getPublicRecordByShareId(shareId);
      if (existing === null) {
        throw new CliError(
          "NOT_FOUND",
          `本地未找到分享记录: ${shareId}`,
          EXIT_CODES.NOT_FOUND,
        );
      }
      const effectiveLicense = options.license ?? existing.license;
      const effectiveVisibility = options.visibility ?? existing.visibility;
      const effectiveTitle = options.title ?? existing.title;
      const effectiveAuthor = options.author ?? existing.author;
      const { description: effectiveDescription, tags: effectiveTags } =
        resolveUpdateMetadataFallbacks(options, existing);

      const resolved = await resolveRecordedAssetForUpdate(
        existing,
        databaseHooks,
      );

      if (resolved.kind === "skill" || resolved.kind === "plugin") {
        const prepared = prepareAndValidatePackagePublish({
          target: resolved.packageTarget,
          title: effectiveTitle,
          description: effectiveDescription,
          author: effectiveAuthor,
          tags: effectiveTags,
          license: effectiveLicense,
          visibility: effectiveVisibility,
          sourceMode: existing.packageSourceMode,
          dryRun: options.dryRun,
        });
        if (options.dryRun) {
          const preview = buildPackageDryRunSummary(
            prepared,
            resolvedBaseUrl,
            existing,
            "update",
          );
          emitSuccess(context, preview);
          return;
        }
        const result = await client.updatePackageShare({
          shareId,
          ...prepared.publishInput,
        });
        emitSuccess(
          context,
          result,
          formatPublishTableRows(result, prepared.effectiveMode),
        );
        return;
      }

      let snapshot: CommunityShareSnapshot;
      let sourceDigest: string;
      if (resolved.kind === "rule") {
        const deps = createCliSnapshotDeps({});
        const built = await buildTrackBSnapshotForRuleTarget(
          resolved.ruleTarget,
          {
            title: effectiveTitle,
            description: effectiveDescription,
            author: effectiveAuthor,
            tags: effectiveTags,
            license: effectiveLicense,
            visibility: effectiveVisibility,
          },
          deps,
        );
        snapshot = built.snapshot;
        sourceDigest = built.sourceDigest;
      } else {
        const deps = createCliSnapshotDeps(
          resolved.kind === "prompt"
            ? { promptDB: resolved.promptDb }
            : { mcpLibrary: resolved.mcpLibrary },
        );
        snapshot = await buildCommunityShareSnapshot(deps, {
          kind: resolved.kind,
          assetId: resolved.assetId,
          title: effectiveTitle,
          description: effectiveDescription,
          author: effectiveAuthor,
          license: effectiveLicense,
          visibility: effectiveVisibility,
          tags: effectiveTags,
        });
        sourceDigest = await computeLocalAssetSourceDigest(
          deps,
          resolved.kind,
          resolved.assetId,
          snapshot.license,
        );
      }

      if (snapshot.blocked) {
        throw buildSecurityBlockedError({
          kind: snapshot.kind,
          dryRun: options.dryRun,
          blockingReasons: snapshot.blockingReasons,
          issues: snapshot.issues,
        });
      }
      if (options.dryRun) {
        const preview = buildTrackBDryRunSummary(
          snapshot,
          resolvedBaseUrl,
          existing,
          "update",
        );
        emitSuccess(context, preview);
        return;
      }

      const result = await client.updateShare({
        shareId,
        kind: snapshot.kind,
        assetId: snapshot.assetId,
        title: snapshot.title,
        description: snapshot.description,
        author: snapshot.author,
        license: snapshot.license,
        visibility: snapshot.visibility,
        payload: snapshot.payload,
        media: snapshot.media,
        redactions: snapshot.redactions,
        sourceDigest,
      });
      emitSuccess(context, result, formatPublishTableRows(result));
    };

    if (options.dryRun) {
      await executeUpdate();
      return;
    }
    await runWithAssetLock(
      localStore,
      initialExisting.kind,
      initialExisting.assetId,
      executeUpdate,
    );
    return;
  }

  if (
    action !== "prompt" &&
    action !== "mcp" &&
    action !== "rule" &&
    action !== "skill" &&
    action !== "plugin"
  ) {
    throw new CliError(
      "USAGE_ERROR",
      `不支持的 share 子命令: ${action}（支持 prompt | mcp | rule | skill | plugin | list | update | remove）`,
      EXIT_CODES.USAGE,
    );
  }

  const options = parseShareCommonOptions(args.slice(1), 1);
  const targetIdentifier =
    action === "prompt"
      ? optionalPositional(options.positionals, 0)
      : requirePositional(options.positionals, 0, `${action} 标识或路径`);
  const resolvedBaseUrl = resolveShareServiceBaseUrl(options.serviceUrl);
  const client = createCommunityShareClient({
    resolveEdgeBaseUrl: () => resolvedBaseUrl,
    localStore,
  });

  if (action === "skill" || action === "plugin") {
    const target =
      action === "skill"
        ? resolveShareSkillAsset(databaseHooks, targetIdentifier!)
        : resolveSharePluginAsset(databaseHooks, targetIdentifier!);
    const runPackagePublish = async (): Promise<void> => {
      const existing = localStore.getPublicRecordByAsset(action, target.assetId);
      if (!options.dryRun) {
        assertNotAlreadyPublished(existing);
      }
      const prepared = prepareAndValidatePackagePublish({
        target,
        title: options.title,
        description: options.description,
        author: options.author,
        tags: options.tags,
        license:
          options.license ??
          target.defaultLicense ??
          DEFAULT_COMMUNITY_SHARE_LICENSE,
        visibility: options.visibility ?? DEFAULT_COMMUNITY_SHARE_VISIBILITY,
        dryRun: options.dryRun,
      });
      if (options.dryRun) {
        const preview = buildPackageDryRunSummary(
          prepared,
          resolvedBaseUrl,
          existing ?? undefined,
          "publish",
        );
        emitSuccess(context, preview);
        return;
      }

      const result = await client.publishPackageShare(prepared.publishInput);
      emitSuccess(
        context,
        result,
        formatPublishTableRows(result, prepared.effectiveMode),
      );
    };

    if (options.dryRun) {
      await runPackagePublish();
      return;
    }
    await runWithAssetLock(localStore, action, target.assetId, runPackagePublish);
    return;
  }

  const effectiveLicense = options.license ?? DEFAULT_COMMUNITY_SHARE_LICENSE;
  const effectiveVisibility =
    options.visibility ?? DEFAULT_COMMUNITY_SHARE_VISIBILITY;

  let resolvedAssetId: string;
  let buildTrackBSnapshot: () => Promise<{
    snapshot: CommunityShareSnapshot;
    sourceDigest: string;
  }>;

  if (action === "prompt") {
    const resolved = await resolveSharePromptAsset(
      context,
      databaseHooks,
      targetIdentifier,
    );
    resolvedAssetId = resolved.assetId;
    buildTrackBSnapshot = async () => {
      const deps = createCliSnapshotDeps({ promptDB: resolved.promptDb });
      const snapshot = await buildCommunityShareSnapshot(deps, {
        kind: "prompt",
        assetId: resolved.assetId,
        title: options.title,
        description: options.description,
        author: options.author,
        license: effectiveLicense,
        visibility: effectiveVisibility,
        tags: options.tags,
      });
      const sourceDigest = await computeLocalAssetSourceDigest(
        deps,
        "prompt",
        resolved.assetId,
        snapshot.license,
      );
      return { snapshot, sourceDigest };
    };
  } else if (action === "mcp") {
    const resolved = await resolveShareMcpAsset(
      context,
      databaseHooks,
      targetIdentifier!,
    );
    resolvedAssetId = resolved.assetId;
    buildTrackBSnapshot = async () => {
      const deps = createCliSnapshotDeps({ mcpLibrary: resolved.mcpLibrary });
      const snapshot = await buildCommunityShareSnapshot(deps, {
        kind: "mcp",
        assetId: resolved.assetId,
        title: options.title,
        description: options.description,
        author: options.author,
        license: effectiveLicense,
        visibility: effectiveVisibility,
        tags: options.tags,
      });
      const sourceDigest = await computeLocalAssetSourceDigest(
        deps,
        "mcp",
        resolved.assetId,
        snapshot.license,
      );
      return { snapshot, sourceDigest };
    };
  } else {
    const ruleTarget = await resolveShareRuleAsset(context, targetIdentifier!);
    resolvedAssetId = ruleTarget.assetId;
    buildTrackBSnapshot = async () => {
      const deps = createCliSnapshotDeps({});
      return buildTrackBSnapshotForRuleTarget(
        ruleTarget,
        {
          title: options.title,
          description: options.description,
          author: options.author,
          tags: options.tags,
          license: effectiveLicense,
          visibility: effectiveVisibility,
        },
        deps,
      );
    };
  }

  const runTrackBPublish = async (): Promise<void> => {
    const existing = localStore.getPublicRecordByAsset(action, resolvedAssetId);
    if (!options.dryRun) {
      assertNotAlreadyPublished(existing);
    }
    const { snapshot, sourceDigest } = await buildTrackBSnapshot();
    if (snapshot.blocked) {
      throw buildSecurityBlockedError({
        kind: snapshot.kind,
        dryRun: options.dryRun,
        blockingReasons: snapshot.blockingReasons,
        issues: snapshot.issues,
      });
    }
    if (options.dryRun) {
      const preview = buildTrackBDryRunSummary(
        snapshot,
        resolvedBaseUrl,
        existing ?? undefined,
        "publish",
      );
      emitSuccess(context, preview);
      return;
    }

    const result = await client.publishShare({
      kind: snapshot.kind,
      assetId: snapshot.assetId,
      title: snapshot.title,
      description: snapshot.description,
      author: snapshot.author,
      license: snapshot.license,
      visibility: snapshot.visibility,
      payload: snapshot.payload,
      media: snapshot.media,
      redactions: snapshot.redactions,
      sourceDigest,
    });
    emitSuccess(context, result, formatPublishTableRows(result));
  };

  if (options.dryRun) {
    await runTrackBPublish();
    return;
  }
  await runWithAssetLock(localStore, action, resolvedAssetId, runTrackBPublish);
}
