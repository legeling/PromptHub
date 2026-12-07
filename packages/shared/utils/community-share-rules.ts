import {
  COMMUNITY_SHARE_LICENSES,
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareImageMimeType,
  type CommunityShareLicense,
  type CommunityShareScanIssue,
} from "@prompthub/shared/types/community-share";

interface PatternRule {
  code: string;
  regex: RegExp;
  message: string;
  suggestion: string;
}

const VALID_LICENSES = new Set<string>(COMMUNITY_SHARE_LICENSES);

const SECRET_RULES: readonly PatternRule[] = [
  {
    code: "SECRET_OPENAI_OR_API_KEY",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
    message: "检测到疑似明文 API 密钥（sk- 前缀），禁止上传分享",
    suggestion: "请将真实密钥替换为 ${API_KEY} 等占位变量后再分享",
  },
  {
    code: "SECRET_GITHUB_TOKEN",
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9]{20,})\b/,
    message: "检测到疑似 GitHub 访问令牌（ghp_/github_pat_），禁止上传分享",
    suggestion: "请移除真实令牌并改用环境变量占位符",
  },
  {
    code: "SECRET_AWS_ACCESS_KEY",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    message: "检测到疑似云服务访问密钥（AKIA/ASIA），禁止上传分享",
    suggestion: "请移除真实访问密钥后再分享",
  },
  {
    code: "SECRET_SLACK_TOKEN",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    message: "检测到疑似 Slack 令牌（xox*-），禁止上传分享",
    suggestion: "请移除真实令牌后再分享",
  },
  {
    code: "SECRET_PRIVATE_KEY_BLOCK",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    message: "检测到私钥 PEM 内容，禁止上传分享",
    suggestion: "请彻底删除私钥内容后再分享",
  },
  {
    code: "SECRET_GOOGLE_API_KEY",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    message: "检测到疑似 Google API 密钥（AIza 前缀），禁止上传分享",
    suggestion: "请移除真实密钥并改用占位变量",
  },
  {
    code: "SECRET_BEARER_TOKEN",
    regex: /\bBearer\s+(?!\$\{)[A-Za-z0-9._~+/=-]{20,}\b/,
    message: "检测到疑似明文 Bearer 凭据，禁止上传分享",
    suggestion: "请将 Bearer 令牌替换为 Bearer ${API_TOKEN}",
  },
];

const HIDDEN_CONTROL_CHAR_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;

const DANGEROUS_COMMAND_RULES: readonly PatternRule[] = [
  {
    code: "DANGEROUS_PIPE_SHELL",
    regex: /\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|pwsh|powershell)\b/i,
    message: "检测到远程脚本管道执行指令（curl/wget | sh），存在高危执行风险",
    suggestion: "请移除远程下载并直接执行脚本的危险命令",
  },
  {
    code: "DANGEROUS_SSH_OR_CREDENTIAL_READ",
    regex: /(?:~\/\.ssh\/|\/\.ssh\/id_(?:rsa|ed25519)|~\/\.aws\/credentials|\/etc\/shadow\b)/i,
    message: "检测到读取本机 SSH 私钥或系统敏感凭据路径的高危指令",
    suggestion: "请移除对本机凭据文件的直接读取",
  },
  {
    code: "DANGEROUS_DESTRUCTIVE_RM",
    regex: /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\s+(?:\/|~|\$HOME)(?:\s|$)/,
    message: "检测到高危破坏性删除命令（rm -rf / 或 ~）",
    suggestion: "请移除破坏性目录删除命令",
  },
  {
    code: "DANGEROUS_ENCODED_POWERSHELL",
    regex: /\b(?:powershell|pwsh)\b[^\n]{0,120}(?:-enc|-encodedcommand|iex\s*\(\s*iwr)/i,
    message: "检测到混淆或远程执行的 PowerShell 高危命令",
    suggestion: "请移除混淆执行指令",
  },
];

const AD_LINK_REGEX =
  /(?:https?:\/\/|www\.|\b[a-z0-9][a-z0-9-]{1,61}\.(?:com|cn|net|org|io|ai|app|dev|me|cc|xyz|top|vip|shop|site|link)\b|t\.me\/|bit\.ly\/|tinyurl\.com\/)/i;

const LOCAL_ABSOLUTE_PATH_RULES: readonly RegExp[] = [
  /(?:^|[\s"'`=:(])\/(?:Users|home)\/[^\s"'`]+/,
  /(?:^|[\s"'`=:(])\/root\/[^\s"'`]+/,
  /(?:^|[\s"'`=:(])[A-Za-z]:\\(?:Users|Documents and Settings|Program Files|Windows)\\[^\s"'`]+/i,
  /(?:^|[\s"'`=:(])\\\\[A-Za-z0-9._-]+\\[^\s"'`]+/,
];

const PRIVATE_INTRANET_HOST_REGEX =
  /\b(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.(?:local|internal|lan|home\.arpa))\b/i;

const IPV6_LOOPBACK_REGEX = /(?:^|[\s"'/\[])(?:::1|\[::1\])(?:$|[\s"'/:?\]])/;

/** 敏感请求头键名匹配正则。 */
export const SENSITIVE_HEADER_KEY_REGEX =
  /(?:authorization|cookie|set-cookie|proxy-authorization|api[-_]?key|token|secret|auth|password|passwd|credential|session)/i;

/** 允许原样公开的极少数明确非敏感 MCP 请求头白名单（其余自定义头默认隐藏）。 */
export const SAFE_PUBLIC_MCP_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "user-agent",
]);

/** MCP URL query 参数中视为凭据/令牌的敏感键名正则。 */
export const SENSITIVE_QUERY_KEY_REGEX =
  /^(?:token|key|api[-_]?key|apikey|secret|auth|password|passwd|pwd|sig|signature|access[-_]?token|refresh[-_]?token|id[-_]?token|session|session[-_]?id|credential|jwt|bearer|client[-_]?secret|private[-_]?key)$/i;

/** MCP 启动参数中视为敏感凭据键的正则。 */
export const SENSITIVE_ARG_KEY_REGEX =
  /(?:api[-_]?key|apikey|token|secret|auth|password|passwd|pwd|credential|bearer|cookie|session|private[-_]?key|access[-_]?token|client[-_]?secret)/i;

/** 合法占位符值格式匹配正则（如 `${API_KEY}` 或 `Bearer ${TOKEN}`）。 */
export const PLACEHOLDER_VALUE_REGEX = /^\s*(?:Bearer\s+)?\$\{[A-Z0-9_]+\}\s*$/i;

/**
 * 判断 MCP 请求头是否属于明确公开白名单（非白名单头默认脱敏隐藏）。
 *
 * @param headerKey - 请求头名称
 * @returns 是否允许公开原始值
 * @throws {Error} 本函数不主动抛出异常
 */
export function isSafePublicMcpHeader(headerKey: string): boolean {
  return SAFE_PUBLIC_MCP_HEADERS.has(headerKey.trim().toLowerCase());
}

/**
 * 将环境变量、请求头、Query 或参数键名标准化为 `${UPPER_SNAKE_KEY}` 占位符。
 *
 * @param key - 原始键名
 * @returns 占位符字符串
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildPlaceholderName(key: string): string {
  const normalized = key
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (normalized.length === 0) {
    return "${SECRET_VALUE}";
  }
  return `\${${normalized}}`;
}

/**
 * 计算 UTF-8 字符串的精确字节长度。
 *
 * @param value - 原始文本
 * @returns UTF-8 字节数
 * @throws {Error} 本函数不主动抛出异常
 */
export function measureUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * 判断协议标识是否为合法的社区分享协议。
 *
 * @param license - 协议名称
 * @returns 是否在允许列表中
 * @throws {Error} 本函数不主动抛出异常
 */
export function isValidCommunityShareLicense(
  license: unknown,
): license is CommunityShareLicense {
  return typeof license === "string" && VALID_LICENSES.has(license);
}

/**
 * 检查文本是否包含本机绝对路径（macOS/Linux 家目录或 Windows 盘符/UNC 路径）。
 *
 * @param text - 待检测文本
 * @returns 是否命中本机绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
export function containsLocalAbsolutePath(text: string): boolean {
  for (const rule of LOCAL_ABSOLUTE_PATH_RULES) {
    if (rule.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查文本是否包含回环地址或内网私有地址（localhost/127.0.0.1/::1/RFC1918/.local/.internal）。
 *
 * @param text - 待检测文本
 * @returns 是否命中内网或回环地址
 * @throws {Error} 本函数不主动抛出异常
 */
export function containsPrivateIntranetAddress(text: string): boolean {
  return PRIVATE_INTRANET_HOST_REGEX.test(text) || IPV6_LOOPBACK_REGEX.test(text);
}

/**
 * 检查标题、简介或作者字段是否包含外链或广告域名。
 *
 * @param text - 元数据文本
 * @returns 是否包含广告或外链
 * @throws {Error} 本函数不主动抛出异常
 */
export function containsAdvertisingLink(text: string): boolean {
  return AD_LINK_REGEX.test(text);
}

/**
 * 对任意文本字段执行秘密密钥、隐藏控制字符与高危命令扫描。
 *
 * @param text - 待扫描文本
 * @param field - 所属字段标识
 * @returns 命中的阻断级问题列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function scanTextForShareSecurityIssues(
  text: string,
  field: string,
): CommunityShareScanIssue[] {
  const issues: CommunityShareScanIssue[] = [];
  if (text.length === 0) {
    return issues;
  }

  for (const rule of SECRET_RULES) {
    if (rule.regex.test(text)) {
      issues.push({
        code: rule.code,
        severity: "error",
        field,
        message: rule.message,
        suggestion: rule.suggestion,
      });
    }
  }

  if (HIDDEN_CONTROL_CHAR_REGEX.test(text)) {
    issues.push({
      code: "HIDDEN_CONTROL_CHARS",
      severity: "error",
      field,
      message: "检测到隐藏零宽字符或双向文本控制符（可能用于视觉欺骗）",
      suggestion: "请清除隐藏控制字符后再试",
    });
  }

  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.regex.test(text)) {
      issues.push({
        code: rule.code,
        severity: "error",
        field,
        message: rule.message,
        suggestion: rule.suggestion,
      });
    }
  }

  return issues;
}

/**
 * 根据二进制魔数识别 PNG / JPEG / WebP / GIF 类型。
 *
 * @param bytes - 原始字节数组
 * @returns 识别出的 MIME 类型；不匹配则返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function detectImageMimeFromMagicBytes(
  bytes: Uint8Array,
): CommunityShareImageMimeType | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

/**
 * 校验图片二进制魔数、体积与声明 MIME 类型是否一致。
 *
 * @param bytes - 图片原始字节
 * @param declaredMimeType - 声明的 MIME 类型
 * @returns 若合法返回 `null`，否则返回阻断级错误描述
 * @throws {Error} 本函数不主动抛出异常
 */
export function validateCommunityShareImageBytes(
  bytes: Uint8Array,
  declaredMimeType: CommunityShareImageMimeType,
): string | null {
  if (bytes.byteLength === 0) {
    return "图片内容为空";
  }
  if (bytes.byteLength > COMMUNITY_SHARE_LIMITS.MAX_IMAGE_BYTES) {
    return `单张样例图体积超过 2MB 上限（当前 ${bytes.byteLength} 字节）`;
  }
  const detected = detectImageMimeFromMagicBytes(bytes);
  if (detected === null) {
    return "无法识别的图片格式（仅支持 PNG / JPEG / WebP / GIF）";
  }
  if (detected !== declaredMimeType) {
    return `图片文件头格式（${detected}）与声明类型（${declaredMimeType}）不一致`;
  }
  return null;
}
