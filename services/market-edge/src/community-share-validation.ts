import {
  decodeBase64,
  detectImageMagic,
  sha256Hex,
} from "./community-share-crypto";
import type {
  CommunityShareEdgeKind,
  CommunityShareEdgeVisibility,
} from "./types";

const ALLOWED_LICENSES = new Set<string>([
  "CC0-1.0",
  "CC-BY-4.0",
  "MIT",
  "Apache-2.0",
]);
const ALLOWED_VISIBILITIES = new Set<string>(["public", "unlisted"]);

export const SHARE_MAX_TEXT_BYTES = 100 * 1024;
export const SHARE_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const SHARE_MAX_IMAGE_COUNT = 4;
export const SHARE_MAX_BODY_BYTES = 12 * 1024 * 1024;

const SECRET_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
    reason: "Secret API key detected (sk- prefix)",
  },
  {
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9]{20,})\b/,
    reason: "GitHub access token detected",
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    reason: "Cloud access key detected (AKIA/ASIA)",
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    reason: "Slack token detected",
  },
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    reason: "Private key PEM block detected",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    reason: "Google API key detected",
  },
  {
    pattern: /\bBearer\s+(?!\$\{)[A-Za-z0-9._~+/=-]{20,}\b/,
    reason: "Plaintext Bearer credential detected",
  },
];

const HIDDEN_CONTROL_CHAR_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

const DANGEROUS_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/i,
    reason: "Dangerous piped remote shell execution detected",
  },
  {
    pattern: /(?:~\/\.ssh\/|\/\.ssh\/id_(?:rsa|ed25519)|~\/\.aws\/credentials|\/etc\/shadow\b)/i,
    reason: "Sensitive local credential path access detected",
  },
  {
    pattern: /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\s+(?:\/|~|\$HOME)(?:\s|$)/,
    reason: "Destructive rm command detected",
  },
  {
    pattern: /\b(?:powershell|pwsh)\b[^\n]{0,120}(?:-enc|-encodedcommand|iex\s*\(\s*iwr)/i,
    reason: "Obfuscated PowerShell command detected",
  },
];

const AD_LINK_REGEX =
  /(?:https?:\/\/|www\.|\b[a-z0-9][a-z0-9-]{1,61}\.(?:com|cn|net|org|io|ai|app|dev|me|cc|xyz|top|vip|shop|site|link)\b|t\.me\/|bit\.ly\/|tinyurl\.com\/)/i;

const LOCAL_ABSOLUTE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s"'`=:(])\/(?:Users|home)\/[^\s"'`]+/,
  /(?:^|[\s"'`=:(])\/root\/[^\s"'`]+/,
  /(?:^|[\s"'`=:(])[A-Za-z]:\\(?:Users|Documents and Settings|Program Files|Windows)\\[^\s"'`]+/i,
  /(?:^|[\s"'`=:(])\\\\[A-Za-z0-9._-]+\\[^\s"'`]+/,
];

const PRIVATE_INTRANET_HOST_REGEX =
  /\b(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.(?:local|internal|lan|home\.arpa))\b/i;

const IPV6_LOOPBACK_REGEX = /(?:^|[\s"'/\[])(?:::1|\[::1\])(?:$|[\s"'/:?\]])/;
const SENSITIVE_HEADER_KEY_REGEX =
  /(?:authorization|cookie|set-cookie|proxy-authorization|api[-_]?key|token|secret|auth|password|passwd|credential|session)/i;
const PLACEHOLDER_VALUE_REGEX = /^\s*(?:Bearer\s+)?\$\{[A-Z0-9_]+\}\s*$/i;

/** 服务端解码后的单张样例图片结构。 */
export interface DecodedShareImage {
  filename: string;
  extension: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: Uint8Array;
  sha256: string;
  caption?: string;
}

/** 服务端复验通过后的规范化社区分享提交数据。 */
export interface ValidatedShareSubmission {
  kind: CommunityShareEdgeKind;
  title: string;
  description: string;
  author: string;
  license: string;
  visibility: CommunityShareEdgeVisibility;
  tags: string[];
  payload: Record<string, unknown>;
  payloadJson: string;
  images: DecodedShareImage[];
  hasMediaUpdate: boolean;
}

/** 服务端复验返回联合类型。 */
export type ValidateShareSubmissionOutcome =
  | { ok: true; data: ValidatedShareSubmission }
  | { ok: false; status: number; error: string; reasons: string[] };

/**
 * 扫描单个文本字段中的密钥、隐藏控制符与危险命令。
 *
 * @param text - 待扫描文本
 * @param field - 字段名
 * @param reasons - 阻断原因收集数组
 * @throws {Error} 本函数不主动抛出异常
 */
function scanTextField(text: string, field: string, reasons: string[]): void {
  if (text.length === 0) {
    return;
  }
  for (const item of SECRET_PATTERNS) {
    if (item.pattern.test(text)) {
      reasons.push(`${field}: ${item.reason}`);
    }
  }
  if (HIDDEN_CONTROL_CHAR_REGEX.test(text)) {
    reasons.push(`${field}: Hidden zero-width or BiDi control characters detected`);
  }
  for (const item of DANGEROUS_PATTERNS) {
    if (item.pattern.test(text)) {
      reasons.push(`${field}: ${item.reason}`);
    }
  }
}

/**
 * 检查文本是否含本机绝对路径。
 *
 * @param text - 待检测文本
 * @returns 是否命中
 * @throws {Error} 本函数不主动抛出异常
 */
function hasLocalPath(text: string): boolean {
  for (const pattern of LOCAL_ABSOLUTE_PATH_PATTERNS) {
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查文本是否含内网或回环地址。
 *
 * @param text - 待检测文本
 * @returns 是否命中
 * @throws {Error} 本函数不主动抛出异常
 */
function hasPrivateAddress(text: string): boolean {
  return PRIVATE_INTRANET_HOST_REGEX.test(text) || IPV6_LOOPBACK_REGEX.test(text);
}

/**
 * 校验并解码提交的图片数组（限 4 张，单张 <= 2MB，魔数与 MIME 一致）。
 *
 * @param rawMedia - 请求体中的 `media` 字段
 * @param reasons - 阻断原因累积数组
 * @returns 解码后的图片列表
 * @throws {Error} 当摘要计算不可用时抛出异常
 */
async function validateMediaItems(
  rawMedia: unknown,
  reasons: string[],
): Promise<DecodedShareImage[]> {
  const images: DecodedShareImage[] = [];
  if (rawMedia === undefined) {
    return images;
  }
  if (!Array.isArray(rawMedia)) {
    reasons.push("media must be an array");
    return images;
  }
  if (rawMedia.length > SHARE_MAX_IMAGE_COUNT) {
    reasons.push(`media count exceeds max ${SHARE_MAX_IMAGE_COUNT}`);
    return images;
  }

  for (let index = 0; index < rawMedia.length; index += 1) {
    const entry = rawMedia[index];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      reasons.push(`media[${index}] must be an object`);
      continue;
    }
    const record = entry as Record<string, unknown>;
    let rawBase64 = "";
    if (typeof record.base64Data === "string") {
      rawBase64 = record.base64Data;
    }
    let declaredMime = "";
    if (typeof record.mimeType === "string") {
      declaredMime = record.mimeType;
    }
    const decoded = decodeBase64(rawBase64);
    if (decoded === null || decoded.byteLength === 0) {
      reasons.push(`media[${index}] has invalid base64 image data`);
      continue;
    }
    if (decoded.byteLength > SHARE_MAX_IMAGE_BYTES) {
      reasons.push(`media[${index}] exceeds 2MB size limit`);
      continue;
    }
    const detected = detectImageMagic(decoded);
    if (detected === null) {
      reasons.push(`media[${index}] has unsupported image magic bytes`);
      continue;
    }
    if (declaredMime.length > 0 && declaredMime !== detected.mimeType) {
      reasons.push(`media[${index}] mimeType does not match image magic bytes`);
      continue;
    }
    const sha256 = await sha256Hex(decoded);
    let caption: string | undefined;
    if (typeof record.caption === "string" && record.caption.trim().length > 0) {
      caption = record.caption.trim().slice(0, 120);
      scanTextField(caption, `media[${index}].caption`, reasons);
    }
    images.push({
      filename: `image-${index + 1}.${detected.extension}`,
      extension: detected.extension,
      mimeType: detected.mimeType,
      bytes: decoded,
      sha256,
      caption,
    });
  }
  return images;
}

/**
 * 复验 MCP 载荷不含真实环境变量、敏感请求头、本机路径或内网地址。
 *
 * @param payload - MCP 载荷对象
 * @param reasons - 阻断原因收集数组
 * @throws {Error} 本函数不主动抛出异常
 */
function validateMcpServerPayload(
  payload: Record<string, unknown>,
  reasons: string[],
): void {
  if (typeof payload.command === "string") {
    scanTextField(payload.command, "payload.command", reasons);
    if (hasLocalPath(payload.command)) {
      reasons.push("payload.command must not contain local absolute paths");
    }
  }
  if (typeof payload.url === "string") {
    scanTextField(payload.url, "payload.url", reasons);
    if (hasPrivateAddress(payload.url)) {
      reasons.push("payload.url must not point to localhost or private networks");
    }
    if (hasLocalPath(payload.url)) {
      reasons.push("payload.url must not contain local absolute paths");
    }
  }
  if (Array.isArray(payload.args)) {
    for (let index = 0; index < payload.args.length; index += 1) {
      const arg = payload.args[index];
      if (typeof arg !== "string") {
        continue;
      }
      scanTextField(arg, `payload.args[${index}]`, reasons);
      if (hasLocalPath(arg)) {
        reasons.push(`payload.args[${index}] must not contain local absolute paths`);
      }
      if (hasPrivateAddress(arg)) {
        reasons.push(`payload.args[${index}] must not contain private addresses`);
      }
    }
  }
  if (
    typeof payload.envPlaceholders === "object" &&
    payload.envPlaceholders !== null &&
    !Array.isArray(payload.envPlaceholders)
  ) {
    for (const [key, value] of Object.entries(
      payload.envPlaceholders as Record<string, unknown>,
    )) {
      if (typeof value !== "string" || !PLACEHOLDER_VALUE_REGEX.test(value)) {
        reasons.push(`payload.envPlaceholders.${key} must use placeholder syntax`);
      }
    }
  }
  if (
    typeof payload.headerPlaceholders === "object" &&
    payload.headerPlaceholders !== null &&
    !Array.isArray(payload.headerPlaceholders)
  ) {
    for (const [key, value] of Object.entries(
      payload.headerPlaceholders as Record<string, unknown>,
    )) {
      if (typeof value !== "string") {
        reasons.push(`payload.headerPlaceholders.${key} must be a string`);
        continue;
      }
      scanTextField(value, `payload.headerPlaceholders.${key}`, reasons);
      if (SENSITIVE_HEADER_KEY_REGEX.test(key) && !PLACEHOLDER_VALUE_REGEX.test(value)) {
        reasons.push(
          `payload.headerPlaceholders.${key} must use placeholder syntax for sensitive header`,
        );
      }
    }
  }
}

/**
 * 对社区分享发布或更新请求体执行完整服务端安全复验（fail-closed，零降级）。
 *
 * @param kind - 路径中指定的资产类型
 * @param rawBody - 解析后的 JSON 请求体
 * @returns 校验成功后的结构化数据或明确阻断原因
 * @throws {Error} 当加密摘要计算不可用时抛出异常
 */
export async function validateShareRequestBody(
  kind: CommunityShareEdgeKind,
  rawBody: unknown,
): Promise<ValidateShareSubmissionOutcome> {
  if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
    return {
      ok: false,
      status: 400,
      error: "Request body must be a JSON object",
      reasons: ["Request body must be a JSON object"],
    };
  }

  const body = rawBody as Record<string, unknown>;
  const reasons: string[] = [];

  let title = "";
  if (typeof body.title === "string") {
    title = body.title.trim();
  }
  let description = "";
  if (typeof body.description === "string") {
    description = body.description.trim();
  }
  let author = "";
  if (typeof body.author === "string") {
    author = body.author.trim();
  }
  let license = "";
  if (typeof body.license === "string") {
    license = body.license.trim();
  }
  let rawVisibility = "public";
  if (typeof body.visibility === "string") {
    rawVisibility = body.visibility.trim();
  }

  if (title.length === 0 || title.length > 120) {
    reasons.push("title must be 1-120 characters");
  }
  if (description.length > 500) {
    reasons.push("description exceeds 500 characters");
  }
  if (author.length > 60) {
    reasons.push("author exceeds 60 characters");
  }
  if (!ALLOWED_LICENSES.has(license)) {
    reasons.push(`unsupported license: ${license}`);
  }
  if (!ALLOWED_VISIBILITIES.has(rawVisibility)) {
    reasons.push(`unsupported visibility: ${rawVisibility}`);
  }
  if (AD_LINK_REGEX.test(title)) {
    reasons.push("title must not contain URLs or advertising links");
  }
  if (AD_LINK_REGEX.test(description)) {
    reasons.push("description must not contain URLs or advertising links");
  }
  if (AD_LINK_REGEX.test(author)) {
    reasons.push("author must not contain URLs or advertising links");
  }

  scanTextField(title, "title", reasons);
  scanTextField(description, "description", reasons);
  scanTextField(author, "author", reasons);

  if (
    typeof body.payload !== "object" ||
    body.payload === null ||
    Array.isArray(body.payload)
  ) {
    reasons.push("payload must be an object");
    return { ok: false, status: 400, error: "Share validation failed", reasons };
  }

  const payload = body.payload as Record<string, unknown>;
  if (payload.kind !== kind) {
    reasons.push(`payload.kind must match route kind (${kind})`);
  }

  let rawTags: unknown[] = [];
  if (Array.isArray(body.tags)) {
    rawTags = body.tags;
  } else if (Array.isArray(payload.tags)) {
    rawTags = payload.tags;
  }
  const tags: string[] = [];
  for (const tag of rawTags) {
    if (typeof tag === "string") {
      const cleanTag = tag.trim();
      if (cleanTag.length > 0 && cleanTag.length <= 32 && !tags.includes(cleanTag)) {
        scanTextField(cleanTag, "tags", reasons);
        tags.push(cleanTag);
      }
    }
    if (tags.length >= 12) {
      break;
    }
  }

  const payloadJson = JSON.stringify(payload);
  const textBytes = new TextEncoder().encode(
    `${title}${description}${author}${payloadJson}`,
  ).byteLength;
  if (textBytes > SHARE_MAX_TEXT_BYTES) {
    reasons.push(`plain text size exceeds ${SHARE_MAX_TEXT_BYTES} bytes`);
  }

  if (kind === "prompt" || kind === "rule") {
    let content = "";
    if (typeof payload.content === "string") {
      content = payload.content;
    }
    if (content.trim().length === 0) {
      reasons.push("payload.content is required");
    }
    scanTextField(content, "payload.content", reasons);
    if (typeof payload.systemPrompt === "string") {
      scanTextField(payload.systemPrompt, "payload.systemPrompt", reasons);
    }
  } else if (kind === "mcp") {
    validateMcpServerPayload(payload, reasons);
  }

  const hasMediaUpdate = body.media !== undefined;
  const images = await validateMediaItems(body.media, reasons);

  if (reasons.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "Share submission rejected by security validation",
      reasons,
    };
  }

  return {
    ok: true,
    data: {
      kind,
      title,
      description,
      author,
      license,
      visibility: rawVisibility as CommunityShareEdgeVisibility,
      tags,
      payload,
      payloadJson,
      images,
      hasMediaUpdate,
    },
  };
}
