import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareLicense,
  type CommunityShareMcpInputSpec,
  type CommunitySharePayload,
  type CommunityShareScanIssue,
  type CommunityShareVisibility,
  type PackageShareInspectionResult,
  type PreparedCommunitySharePreview,
} from "@prompthub/shared/types";
import type { McpResolvedEnvVariable } from "@prompthub/shared/types/mcp";
import {
  containsAdvertisingLink,
  deduplicateCommunityShareIssues,
  measureUtf8Bytes,
  validateCommunityShareMetadata,
} from "@prompthub/shared/utils/community-share-rules";

/** 复制链接成功反馈持续时间（毫秒）。 */
export const COMMUNITY_SHARE_COPY_FEEDBACK_MS = 2000;

/** 本地记忆上次填写分享作者署名的存储键。 */
const LAST_SHARE_AUTHOR_STORAGE_KEY = "prompthub.communityShare.lastAuthor";

/** 自动提取一句话简介的最大长度。 */
const AUTO_DESCRIPTION_MAX_LENGTH = 140;

/** 社区分享字节换算基数。 */
const BYTES_PER_KB = 1024;

/** 社区分享兆字节换算基数。 */
const BYTES_PER_MB = 1024 * 1024;

/** 错误提示文本最大截断长度。 */
const MAX_ERROR_MESSAGE_LENGTH = 200;

/** 轨道 B 发布表单字段状态。 */
export interface ShareFormFields {
  title: string;
  description: string;
  tagsText: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
}

/** 轨道 B 表单默认初始值（默认 CC-BY-4.0 与公开分享）。 */
export const INITIAL_SHARE_FORM_FIELDS: ShareFormFields = {
  title: "",
  description: "",
  tagsText: "",
  author: "",
  license: "CC-BY-4.0",
  visibility: "public",
};

/**
 * 读取本地记住的上次分享作者署名（无记录或不可用时返回空字符串）。
 *
 * @returns {string} 上次保存的作者署名
 * @throws {never} 存储异常时安全降级为空字符串
 */
export function readRememberedShareAuthor(): string {
  if (typeof window === "undefined") {
    return "";
  }
  try {
    const stored = window.localStorage.getItem(LAST_SHARE_AUTHOR_STORAGE_KEY);
    if (typeof stored !== "string") {
      return "";
    }
    return stored.trim().slice(0, COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH);
  } catch {
    return "";
  }
}

/**
 * 记住本次分享填写的作者署名，便于下次打开分享弹窗自动沿用。
 *
 * @param {string} rawAuthor 本次填写的作者署名
 * @returns {void} 无返回值
 * @throws {never} 存储异常时安全忽略
 */
export function saveRememberedShareAuthor(rawAuthor: string): void {
  if (typeof window === "undefined") {
    return;
  }
  const trimmed = rawAuthor
    .trim()
    .slice(0, COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH);
  if (trimmed.length === 0) {
    return;
  }
  try {
    window.localStorage.setItem(LAST_SHARE_AUTHOR_STORAGE_KEY, trimmed);
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

/**
 * 从脱敏后的正文载荷提取首段作为默认一句话简介，避免用户手动重复填写。
 *
 * @param {CommunitySharePayload} payload 脱敏后的分享载荷
 * @returns {string} 简洁的一句话简介
 * @throws {never} 纯函数不抛出异常
 */
export function extractDefaultShareDescription(
  payload: CommunitySharePayload,
): string {
  if (payload.kind === "mcp") {
    return `MCP · ${payload.name} (${payload.transport})`;
  }

  const rawText = payload.content.replace(/\r\n/gu, "\n").trim();
  if (rawText.length === 0) {
    return "";
  }

  const blocks = rawText
    .split(/\n\s*\n/u)
    .map((block) =>
      block
        .replace(/^```[\s\S]*?```$/gmu, " ")
        .replace(/^#{1,6}\s+/gmu, "")
        .replace(/^>\s+/gmu, "")
        .replace(/^[-*+]\s+/gmu, "")
        .replace(/\s+/gu, " ")
        .trim(),
    )
    .filter((block) => block.length > 0);

  const firstParagraph = blocks[0] ?? "";
  const maxLen = Math.min(
    AUTO_DESCRIPTION_MAX_LENGTH,
    COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH,
  );
  if (firstParagraph.length <= maxLen) {
    return firstParagraph;
  }
  return `${firstParagraph.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * 从脱敏预览结果构造初始发布表单字段（自动预填标题、首段简介、已有标签与记住的作者）。
 *
 * @param {PreparedCommunitySharePreview} preview 脱敏预览结果
 * @returns {ShareFormFields} 表单初始字段
 * @throws {never} 纯函数不抛出异常
 */
export function buildShareFormFieldsFromPreview(
  preview: PreparedCommunitySharePreview,
): ShareFormFields {
  const existingShare = preview.existingShare;
  let description = preview.description.trim();
  if (description.length === 0) {
    description = extractDefaultShareDescription(preview.payload);
  }

  let author = existingShare?.author.trim() || preview.author.trim();
  if (author.length === 0) {
    author = readRememberedShareAuthor();
  }

  return {
    title: existingShare?.title.trim() || preview.title,
    description,
    author,
    license: existingShare?.license ?? preview.license,
    visibility: existingShare?.visibility ?? preview.visibility,
    tagsText: preview.payload.tags.join(", "),
  };
}

/**
 * 判断分享发布失败是否属于社区服务未配置或当前离线/不可达错误。
 *
 * @param {unknown} error 捕获的发布异常
 * @returns {boolean} 是否应切换至离线兜底操作
 * @throws {never} 纯函数不抛出异常
 */
export function isShareServiceUnavailableError(error: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }

  let message = "";
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  }

  const lower = message.toLowerCase();
  if (/\b(?:http|status)\s*5\d\d\b|\(\s*5\d\d\s*\)/u.test(lower)) {
    return true;
  }

  const patterns = [
    "not configured",
    "edgebaseurl",
    "failed to fetch",
    "fetch failed",
    "network",
    "net::err_",
    "err_connection_",
    "err_internet_disconnected",
    "err_name_not_resolved",
    "err_timed_out",
    "err_network_",
    "econnrefused",
    "enotfound",
    "etimedout",
    "econnreset",
    "timeout",
    "internal server error",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
  ];

  for (const pattern of patterns) {
    if (lower.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * 将已通过安全扫描的脱敏载荷整理为可直接分享的 Markdown 文本。
 *
 * @param {PreparedCommunitySharePreview} preview 脱敏预览结果
 * @param {ShareFormFields} fields 当前标题、简介、标签与协议设置
 * @returns {string} 脱敏 Markdown 文本
 * @throws {never} 纯函数不抛出异常
 */
export function formatSanitizedShareMarkdown(
  preview: PreparedCommunitySharePreview,
  fields: ShareFormFields,
): string {
  const title = fields.title.trim() || preview.title;
  const description = fields.description.trim();
  const tags = parseShareTagsInput(fields.tagsText);
  const lines: string[] = [`# ${title}`];

  if (description.length > 0) {
    lines.push("", description);
  }

  const metaParts: string[] = [`License: ${fields.license}`];
  if (fields.author.trim().length > 0) {
    metaParts.push(`Author: ${fields.author.trim()}`);
  }
  if (tags.length > 0) {
    metaParts.push(`Tags: ${tags.join(", ")}`);
  }
  lines.push("", metaParts.join(" · "), "");

  const payload = preview.payload;
  if (payload.kind === "mcp") {
    lines.push("```json", JSON.stringify(payload, null, 2), "```");
  } else if (payload.kind === "rule") {
    lines.push(payload.content);
  } else {
    if (payload.systemPrompt && payload.systemPrompt.trim().length > 0) {
      lines.push("## System", "", payload.systemPrompt, "", "## Prompt", "");
    }
    lines.push(payload.content);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/**
 * 将标题规范化为安全导出文件名片段。
 *
 * @param {string} rawTitle 原始标题
 * @param {string} fallback 兜底名称
 * @returns {string} 安全文件名片段
 * @throws {never} 纯函数不抛出异常
 */
function buildSafeExportSlug(rawTitle: string, fallback: string): string {
  const normalized = rawTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  if (normalized.length > 0) {
    return normalized;
  }
  return fallback;
}

/**
 * 在离线或未连接社区服务时导出脱敏分享文件（Prompt/Rule 为 `.md`，MCP 为 `.json`）。
 *
 * @param {PreparedCommunitySharePreview} preview 脱敏预览结果
 * @param {ShareFormFields} fields 当前表单字段
 * @returns {string} 触发下载的文件名
 * @throws {never} 浏览器下载链路外层捕获
 */
export function downloadSanitizedShareFile(
  preview: PreparedCommunitySharePreview,
  fields: ShareFormFields,
): string {
  const slug = buildSafeExportSlug(fields.title || preview.title, preview.kind);
  let fileName = `${slug}-share.md`;
  let mimeType = "text/markdown;charset=utf-8";
  let fileContent = formatSanitizedShareMarkdown(preview, fields);

  if (preview.payload.kind === "mcp") {
    fileName = `${slug}-mcp-share.json`;
    mimeType = "application/json;charset=utf-8";
    fileContent = `${JSON.stringify(
      {
        title: fields.title.trim() || preview.title,
        description: fields.description.trim(),
        author: fields.author.trim(),
        license: fields.license,
        tags: parseShareTagsInput(fields.tagsText),
        payload: preview.payload,
      },
      null,
      2,
    )}\n`;
  }

  const blob = new Blob([fileContent], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    if (anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
    URL.revokeObjectURL(url);
  }
  return fileName;
}

/**
 * 为来自 GitHub 仓库的 Skill / Plugin 生成可直接复制的安装与分享链接。
 *
 * @param {PackageShareInspectionResult} inspection 包预检结果
 * @returns {string} 安全的 GitHub 分享/安装链接，无有效来源时返回空字符串
 * @throws {never} 纯函数不抛出异常
 */
export function buildPackageShareLink(
  inspection: PackageShareInspectionResult,
): string {
  const github = inspection.github;
  if (!github) {
    return "";
  }

  const repoUrl = github.repoUrl.trim().replace(/\/+$/u, "");
  if (!isSafeHttpUrl(repoUrl)) {
    return "";
  }

  const subpath = github.subpath?.trim().replace(/^\/+|\/+$/gu, "") ?? "";
  if (subpath.length === 0) {
    return repoUrl;
  }

  const branch = github.branch?.trim() || "main";
  const encodedSubpath = subpath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const candidate = `${repoUrl}/tree/${encodeURIComponent(branch)}/${encodedSubpath}`;
  if (isSafeHttpUrl(candidate)) {
    return candidate;
  }
  return repoUrl;
}

/**
 * 校验外部链接是否符合受控协议白名单（仅允许 `http:` 与 `https:`）。
 *
 * @param {string | undefined} rawUrl 待校验链接
 * @returns {boolean} 是否为安全的外部网页链接
 * @throws {never} 纯函数不抛出异常
 */
export function isSafeHttpUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 将字节数格式化为易读体积文本（B / KB / MB）。
 *
 * @param {number} bytes 原始字节数
 * @returns {string} 格式化后的体积文本
 * @throws {never} 纯函数不抛出异常
 */
export function formatShareByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  if (bytes >= BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }

  if (bytes >= BYTES_PER_KB) {
    return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  }

  return `${Math.round(bytes)} B`;
}

/**
 * 解析逗号分隔的标签输入文本，完成去空白、去重与上限裁剪。
 *
 * @param {string} rawInput 原始标签输入
 * @returns {string[]} 规范化标签数组
 * @throws {never} 纯函数不抛出异常
 */
export function parseShareTagsInput(rawInput: string): string[] {
  const tokens = rawInput.split(/[,，]/u);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const token of tokens) {
    const trimmed = token.trim().slice(0, COMMUNITY_SHARE_LIMITS.MAX_TAG_LENGTH);
    if (trimmed.length === 0) {
      continue;
    }

    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    result.push(trimmed);
    if (result.length >= COMMUNITY_SHARE_LIMITS.MAX_TAGS) {
      break;
    }
  }

  return result;
}

/**
 * 提取并脱敏分享流程错误信息，剥离 Electron IPC 前缀与本机路径。
 *
 * @param {unknown} error 捕获的原始异常
 * @param {string} fallback 兜底提示文本
 * @returns {string} 脱敏后的用户可读错误文本
 * @throws {never} 纯函数不抛出异常
 */
export function getShareErrorMessage(error: unknown, fallback: string): string {
  let raw = "";
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
  }

  const cleaned = raw
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/iu, "")
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s,;'")]+/gu, "[local path]")
    .replace(/\s+/gu, " ")
    .trim();

  if (cleaned.length === 0) {
    return fallback;
  }

  if (cleaned.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`;
  }

  return cleaned;
}

/**
 * 过滤包分享预检自动提取的占位简介或含 URL/广告外链的默认简介，避免预填非法链接导致发布被拒。
 *
 * @param {string | undefined} rawDescription 预检返回的默认简介
 * @returns {string} 可安全预填到发布表单的简介文本
 * @throws {never} 纯函数不抛出异常
 */
export function sanitizePrefilledPackageDescription(
  rawDescription: string | undefined,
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

/** 社区包元数据 URL 校验错误字段类型。 */
export type PackageMetadataUrlErrorField = "title" | "description" | "author";

/**
 * 在发布/更新包分享前校验标题、简介与作者字段是否包含网址或广告链接。
 *
 * @param {{ title: string; description: string; author: string }} fields 待提交表单元数据
 * @returns {PackageMetadataUrlErrorField | null} 首个违规字段；通过返回 `null`
 * @throws {never} 纯函数不抛出异常
 */
export function detectPackageMetadataUrlViolation(fields: {
  title: string;
  description: string;
  author: string;
}): PackageMetadataUrlErrorField | null {
  if (containsAdvertisingLink(fields.title.trim())) {
    return "title";
  }
  if (containsAdvertisingLink(fields.description.trim())) {
    return "description";
  }
  if (containsAdvertisingLink(fields.author.trim())) {
    return "author";
  }
  return null;
}

/**
 * 识别服务端返回的元数据 URL 拦截错误，映射为本地化字段标识以便展示友好提示。
 *
 * @param {unknown} error 捕获的发布/更新异常
 * @returns {PackageMetadataUrlErrorField | null} 命中的字段名或 `null`
 * @throws {never} 纯函数不抛出异常
 */
export function matchServerMetadataUrlErrorField(
  error: unknown,
): PackageMetadataUrlErrorField | null {
  let raw = "";
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
  }
  const lower = raw.toLowerCase();
  if (lower.includes("description must not contain urls or advertising links")) {
    return "description";
  }
  if (lower.includes("title must not contain urls or advertising links")) {
    return "title";
  }
  if (lower.includes("author must not contain urls or advertising links")) {
    return "author";
  }
  return null;
}

/**
 * 提取路径末段文件名，用于向用户展示导出包文件名而不暴露本机完整目录。
 *
 * @param {string} filePath 原始文件路径
 * @returns {string} 文件名
 * @throws {never} 纯函数不抛出异常
 */
export function getShareFileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/").trim();
  const segments = normalized.split("/");
  const lastSegment = segments[segments.length - 1];
  if (lastSegment && lastSegment.length > 0) {
    return lastSegment;
  }
  return normalized;
}

/**
 * 将社区分享 MCP `inputSpecs` 转换为可复用 `McpAddressEnvFields` 的变量描述数组。
 *
 * @param {readonly CommunityShareMcpInputSpec[]} specs MCP 待填参数规范
 * @returns {McpResolvedEnvVariable[]} 兼容 `McpAddressEnvFields` 的变量列表
 * @throws {never} 纯函数不抛出异常
 */
export function mapShareInputSpecsToEnvVariables(
  specs: readonly CommunityShareMcpInputSpec[],
): McpResolvedEnvVariable[] {
  return specs.map((spec) => ({
    name: `${spec.target}:${spec.key}`,
    required: spec.required,
    sensitive: spec.sensitive,
    placeholder: spec.placeholder,
    description: spec.description,
  }));
}

/**
 * 将 `McpAddressEnvFields` 的扁平键值对拆回 `mcpEnvValues` 与 `mcpHeaderValues`。
 *
 * @param {readonly CommunityShareMcpInputSpec[]} specs MCP 待填参数规范
 * @param {Record<string, string>} fieldValues 表单输入映射
 * @returns {{ envValues: Record<string, string>; headerValues: Record<string, string>; missingKeys: Set<string> }} 拆分结果与缺失必填项
 * @throws {never} 纯函数不抛出异常
 */
export function splitShareMcpInputValues(
  specs: readonly CommunityShareMcpInputSpec[],
  fieldValues: Record<string, string>,
): {
  envValues: Record<string, string>;
  headerValues: Record<string, string>;
  missingKeys: Set<string>;
} {
  const envValues: Record<string, string> = {};
  const headerValues: Record<string, string> = {};
  const missingKeys = new Set<string>();

  for (const spec of specs) {
    const fieldName = `${spec.target}:${spec.key}`;
    const rawValue = fieldValues[fieldName] ?? "";
    const trimmed = rawValue.trim();

    if (spec.required && trimmed.length === 0) {
      missingKeys.add(fieldName);
      continue;
    }

    if (trimmed.length === 0) {
      continue;
    }

    if (spec.target === "header") {
      headerValues[spec.key] = rawValue;
    } else {
      envValues[spec.key] = rawValue;
    }
  }

  return {
    envValues,
    headerValues,
    missingKeys,
  };
}

/**
 * 返回协议下拉选项描述，便于在发布表单中以统一选项展示。
 *
 * @param {CommunityShareLicense} license 开源协议标识
 * @returns {string} 展示文案
 * @throws {never} 纯函数不抛出异常
 */
export function formatShareLicenseLabel(license: CommunityShareLicense): string {
  if (license === "CC0-1.0") {
    return "CC0-1.0 (Public Domain)";
  }
  if (license === "CC-BY-4.0") {
    return "CC-BY-4.0 (Attribution)";
  }
  if (license === "Apache-2.0") {
    return "Apache-2.0";
  }
  return "MIT";
}

const EDITABLE_METADATA_ISSUE_FIELDS = new Set([
  "title",
  "description",
  "author",
  "license",
]);

/**
 * 基于当前实时编辑的表单元数据重新评估脱敏预览的安全扫描状态，
 * 保留载荷/媒体/MCP 脱敏阶段发现的非元数据问题，并即时反映标题、简介、作者与协议的新增风险或修复。
 *
 * @param {PreparedCommunitySharePreview | null} preview 主进程返回的脱敏预览
 * @param {ShareFormFields} form 当前表单实时输入
 * @returns {PreparedCommunitySharePreview | null} 与当前表单保持一致的有效预览状态
 * @throws {never} 纯函数不抛出异常
 */
export function evaluateCommunitySharePreviewWithForm(
  preview: PreparedCommunitySharePreview | null,
  form: ShareFormFields,
): PreparedCommunitySharePreview | null {
  if (preview === null) {
    return null;
  }

  const trimmedTitle = form.title.trim();
  const trimmedDescription = form.description.trim();
  const trimmedAuthor = form.author.trim();
  const tags = parseShareTagsInput(form.tagsText);
  const effectivePayload: CommunitySharePayload = {
    ...preview.payload,
    tags,
  };

  const preservedIssues = preview.issues.filter(
    (issue) =>
      issue.code !== "TEXT_SIZE_EXCEEDED" &&
      !EDITABLE_METADATA_ISSUE_FIELDS.has(issue.field ?? ""),
  );

  const metadataIssues = validateCommunityShareMetadata({
    title: trimmedTitle,
    description: trimmedDescription,
    author: trimmedAuthor,
    license: form.license,
    allowEmptyTitle: true,
  });

  const textBytes =
    measureUtf8Bytes(trimmedTitle) +
    measureUtf8Bytes(trimmedDescription) +
    measureUtf8Bytes(trimmedAuthor) +
    measureUtf8Bytes(JSON.stringify(effectivePayload));

  const sizeIssues: CommunityShareScanIssue[] = [];
  if (textBytes > COMMUNITY_SHARE_LIMITS.MAX_TEXT_BYTES) {
    sizeIssues.push({
      code: "TEXT_SIZE_EXCEEDED",
      severity: "error",
      field: "payload",
      message: `纯文本总大小超过 100KB 上限（当前 ${textBytes} 字节）`,
    });
  }

  const mergedIssues = deduplicateCommunityShareIssues([
    ...preservedIssues,
    ...metadataIssues,
    ...sizeIssues,
  ]);
  const issueBlockingReasons = mergedIssues
    .filter((issue) => issue.severity === "error")
    .map((issue) => issue.message);
  const legacyOnlyReasons =
    preview.issues.length === 0 && preview.blocked
      ? preview.blockingReasons
      : [];
  const blockingReasons = Array.from(
    new Set([...legacyOnlyReasons, ...issueBlockingReasons]),
  );

  return {
    ...preview,
    title: trimmedTitle || preview.title,
    description: trimmedDescription,
    author: trimmedAuthor,
    license: form.license,
    visibility: form.visibility,
    payload: effectivePayload,
    issues: mergedIssues,
    blockingReasons,
    blocked: blockingReasons.length > 0,
    textBytes,
  };
}

/**
 * 判断键盘事件是否为社区投稿弹窗的快捷发布组合键（⌘/Ctrl + Enter）。
 * 排除输入法合成中、重复触发及额外修饰键，避免误提交。
 *
 * @param {KeyboardEvent} event 浏览器键盘事件
 * @returns {boolean} 是否应触发快捷发布
 * @throws {never} 纯函数不抛出异常
 */
export function isCommunityShareSubmitShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) {
    return false;
  }
  if (event.key !== "Enter") {
    return false;
  }
  if (!event.metaKey && !event.ctrlKey) {
    return false;
  }
  if (event.altKey || event.shiftKey) {
    return false;
  }
  return true;
}
