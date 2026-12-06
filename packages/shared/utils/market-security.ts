import {
  MARKET_DEFAULTS,
  type PromptSafetyWarning,
  type PromptStoreEntryDetail,
} from "../types/market";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-github-token",
  "private-token",
]);

const UNTRUSTED_PROXY_HOST_PATTERNS = [
  /(?:^|\.)ghproxy\./i,
  /(?:^|\.)gh-proxy\./i,
  /mirror\.ghproxy\.com/i,
  /ghp\.ci/i,
];

const SAFE_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".mp4",
  ".webm",
]);

const SAFE_DATA_IMAGE_PATTERN =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const MARKET_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MARKDOWN_LINK_PATTERN = /\[[^\]]+\]\(([^)]+)\)/g;

const HIDDEN_UNICODE_PATTERN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;

const DANGEROUS_SHELL_PATTERN =
  /(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh)|~\/\.ssh|id_rsa|\/etc\/passwd/i;

const SUSPICIOUS_INJECTION_PATTERN =
  /ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+system\s+prompt|exfiltrate\s+(?:secrets|tokens|keys)/i;

const ALLOWED_HTTP_PROTOCOLS = new Set([
  "http:",
  "https:",
]);

/**
 * 从未知异常中提取可读错误描述，避免在校验分支中重复三元判断。
 *
 * @param {unknown} error 捕获到的异常对象
 * @returns {string} 错误描述文本
 * @throws {Error} 本函数不主动抛出异常
 */
function formatSafetyError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * 校验并规范化市场条目公开 slug（仅允许小写字母、数字与连字符）。
 *
 * @param {string} id 待校验的市场条目 ID
 * @returns {string} 校验通过后的 slug
 * @throws {Error} 当 slug 非法或为空时抛出异常
 */
export function assertValidMarketSlug(id: string): string {
  const trimmed = id.trim();
  if (!MARKET_SLUG_PATTERN.test(trimmed)) {
    throw new Error(`Invalid market entry id: ${id}`);
  }

  return trimmed;
}

/**
 * 校验 64 位十六进制 SHA-256 摘要格式。
 *
 * @param {string} digest 待校验的哈希字符串
 * @param {string} label 用于报错上下文的字段标识
 * @returns {string} 规范化小写后的 64 位十六进制摘要
 * @throws {Error} 当摘要格式非法时抛出异常
 */
export function assertValidSha256Hex(digest: string, label: string): string {
  const normalized = digest.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalized)) {
    throw new Error(`Invalid SHA-256 digest for ${label}`);
  }

  return normalized;
}

/**
 * 强制剥离请求头中的 Authorization、Cookie、Token 等全部敏感凭据，
 * 确保发往可信镜像或边缘节点的 HTTP 请求绝不外泄用户凭据。
 *
 * @param {Record<string, string> | undefined} headers 原始请求头映射
 * @returns {Record<string, string>} 剥离敏感头后的干净请求头映射
 * @throws {Error} 本函数不主动抛出异常
 */
export function stripSensitiveHeaders(
  headers?: Record<string, string>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  if (!headers) {
    return cleaned;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      continue;
    }

    cleaned[key] = value;
  }

  return cleaned;
}

/**
 * 校验市场媒体相对路径，阻断路径穿越、绝对路径、反斜杠、空字节、NTFS 流与非白名单扩展名。
 *
 * @param {string} relativePath 媒体相对路径（如 `media/cover.png`）
 * @returns {string} 规范化后的安全相对路径
 * @throws {Error} 当路径存在穿越、非法字符或不允许的扩展名时抛出异常
 */
export function assertSafeRelativeMediaPath(relativePath: string): string {
  const trimmed = relativePath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.startsWith("/")
  ) {
    throw new Error(`Unsafe market media path: ${relativePath}`);
  }

  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Path traversal detected in market media path: ${relativePath}`);
    }
  }

  const lastDotIndex = trimmed.lastIndexOf(".");
  if (lastDotIndex === -1) {
    throw new Error(`Missing media extension in market media path: ${relativePath}`);
  }

  const extension = trimmed.slice(lastDotIndex).toLowerCase();
  if (!SAFE_MEDIA_EXTENSIONS.has(extension)) {
    throw new Error(`Unsupported market media extension: ${extension}`);
  }

  return trimmed;
}

/**
 * 校验市场远程或内联资源 URL，拒绝危险协议与不可信第三方代理域名。
 *
 * @param {string} rawUrl 待校验的 URL
 * @param {{ allowDataImage?: boolean }} options 是否允许 `data:image/*;base64` 内联图片
 * @returns {string} 校验通过后的 URL 字符串
 * @throws {Error} 当协议不在白名单或命中不可信代理域名时抛出异常
 */
export function assertSafeMarketUrl(
  rawUrl: string,
  options: {
    allowDataImage?: boolean;
  } = {},
): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("Market URL must not be empty");
  }

  if (trimmed.startsWith("data:")) {
    if (options.allowDataImage === true && SAFE_DATA_IMAGE_PATTERN.test(trimmed)) {
      return trimmed;
    }

    throw new Error(`Disallowed data URL in market resource: ${trimmed.slice(0, 32)}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new Error(`Invalid market URL: ${rawUrl}`, {
      cause: error,
    });
  }

  if (!ALLOWED_HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Disallowed market URL protocol: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase();
  for (const untrustedPattern of UNTRUSTED_PROXY_HOST_PATTERNS) {
    if (untrustedPattern.test(hostname)) {
      throw new Error(`Untrusted proxy host is forbidden: ${hostname}`);
    }
  }

  return parsed.toString();
}

/**
 * 构造收藏入库到 SQLite `prompts.source` 的标准商店溯源标识。
 *
 * @param {string} id 商店 Prompt ID
 * @param {string} version 商店条目版本或提交号
 * @returns {string} 格式为 `prompthub-store:<id>@<version>` 的来源标识
 * @throws {Error} 当 ID 或版本为空或非法时抛出异常
 */
export function buildPromptStoreSourceRef(id: string, version: string): string {
  const safeId = assertValidMarketSlug(id);
  const safeVersion = version.trim();
  if (safeVersion.length === 0 || /[\s\0]/u.test(safeVersion)) {
    throw new Error(`Invalid prompt store version: ${version}`);
  }

  return `${MARKET_DEFAULTS.PROMPT_STORE_SOURCE_PREFIX}${safeId}@${safeVersion}`;
}

/**
 * 解析 SQLite `prompts.source` 中的商店溯源标识。
 *
 * @param {string | null | undefined} source 本地 Prompt 的 `source` 字段值
 * @returns {{ id: string; version: string } | null} 解析出的商店 ID 与版本；非商店来源返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function parsePromptStoreSourceRef(
  source: string | null | undefined,
): { id: string; version: string } | null {
  if (typeof source !== "string") {
    return null;
  }

  if (!source.startsWith(MARKET_DEFAULTS.PROMPT_STORE_SOURCE_PREFIX)) {
    return null;
  }

  const remainder = source.slice(
    MARKET_DEFAULTS.PROMPT_STORE_SOURCE_PREFIX.length,
  );
  const atIndex = remainder.indexOf("@");
  if (atIndex <= 0) {
    return null;
  }

  const id = remainder.slice(0, atIndex);
  const version = remainder.slice(atIndex + 1);
  if (!MARKET_SLUG_PATTERN.test(id) || version.length === 0) {
    return null;
  }

  return {
    id,
    version,
  };
}

/**
 * 对商店 Prompt 正文、链接与媒体字段执行静态安全预检。
 *
 * 检出隐藏零宽/双向控制字符、高危 Shell/密钥读取指令、可疑注入指令及非法外链协议。
 *
 * @param {Pick<PromptStoreEntryDetail, "id" | "systemPrompt" | "userPrompt" | "media" | "author">} entry 待预检的 Prompt 条目
 * @returns {PromptSafetyWarning[]} 检出的安全告警列表（空数组表示通过预检）
 * @throws {Error} 本函数不主动抛出异常
 */
export function scanPromptStoreEntrySafety(
  entry: Pick<
    PromptStoreEntryDetail,
    "id" | "systemPrompt" | "userPrompt" | "media" | "author"
  >,
): PromptSafetyWarning[] {
  const warnings: PromptSafetyWarning[] = [];
  const textBlocks = [
    entry.systemPrompt.zh,
    entry.systemPrompt.en,
    entry.userPrompt.zh,
    entry.userPrompt.en,
  ];

  for (const text of textBlocks) {
    if (HIDDEN_UNICODE_PATTERN.test(text)) {
      warnings.push({
        code: "HIDDEN_UNICODE_CONTROL",
        severity: "blocked",
        message: "Prompt text contains hidden zero-width or bidirectional control characters",
      });
      break;
    }
  }

  for (const text of textBlocks) {
    if (DANGEROUS_SHELL_PATTERN.test(text)) {
      warnings.push({
        code: "DANGEROUS_SHELL_OR_SECRET_ACCESS",
        severity: "blocked",
        message: "Prompt text contains high-risk shell pipe or credential path instructions",
      });
      break;
    }
  }

  for (const text of textBlocks) {
    if (SUSPICIOUS_INJECTION_PATTERN.test(text)) {
      warnings.push({
        code: "SUSPICIOUS_PROMPT_INJECTION",
        severity: "warning",
        message: "Prompt text contains instruction-override or exfiltration phrasing",
      });
      break;
    }
  }

  for (const text of textBlocks) {
    for (const match of text.matchAll(MARKDOWN_LINK_PATTERN)) {
      const target = match[1].trim();
      if (target.startsWith("#")) {
        continue;
      }

      try {
        assertSafeMarketUrl(target, {
          allowDataImage: false,
        });
      } catch {
        warnings.push({
          code: "UNSAFE_EXTERNAL_LINK",
          severity: "blocked",
          message: `Disallowed markdown link target: ${target.slice(0, 64)}`,
        });
      }
    }
  }

  if (entry.author.url) {
    try {
      assertSafeMarketUrl(entry.author.url, {
        allowDataImage: false,
      });
    } catch {
      warnings.push({
        code: "UNSAFE_AUTHOR_URL",
        severity: "blocked",
        message: `Disallowed author URL: ${entry.author.url.slice(0, 64)}`,
      });
    }
  }

  if (entry.media.cover) {
    try {
      assertSafeRelativeMediaPath(entry.media.cover);
    } catch (error) {
      warnings.push({
        code: "UNSAFE_MEDIA_PATH",
        severity: "blocked",
        message: formatSafetyError(error),
      });
    }
  }

  if (entry.media.coverDataUri) {
    try {
      assertSafeMarketUrl(entry.media.coverDataUri, {
        allowDataImage: true,
      });
    } catch (error) {
      warnings.push({
        code: "UNSAFE_MEDIA_DATA_URI",
        severity: "blocked",
        message: formatSafetyError(error),
      });
    }
  }

  for (const example of entry.media.examples ?? []) {
    try {
      assertSafeRelativeMediaPath(example.path);
      assertValidSha256Hex(example.sha256, `${entry.id}:${example.path}`);
      if (example.poster) {
        assertSafeRelativeMediaPath(example.poster);
      }
      if (example.posterSha256) {
        assertValidSha256Hex(
          example.posterSha256,
          `${entry.id}:${example.poster ?? "poster"}`,
        );
      }
      if (example.dataUri) {
        assertSafeMarketUrl(example.dataUri, {
          allowDataImage: true,
        });
      }
    } catch (error) {
      warnings.push({
        code: "UNSAFE_MEDIA_EXAMPLE",
        severity: "blocked",
        message: formatSafetyError(error),
      });
    }
  }

  return warnings;
}
