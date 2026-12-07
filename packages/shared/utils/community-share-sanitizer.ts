import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareKind,
  type CommunityShareMcpInputSpec,
  type CommunityShareMcpPayload,
  type CommunityShareMcpRedaction,
  type CommunitySharePayload,
  type CommunityShareScanIssue,
} from "@prompthub/shared/types/community-share";
import {
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  PLACEHOLDER_VALUE_REGEX,
  scanTextForShareSecurityIssues,
  SENSITIVE_HEADER_KEY_REGEX,
  validateCommunityShareImageBytes,
} from "@prompthub/shared/utils/community-share-rules";

export {
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  scanTextForShareSecurityIssues,
  validateCommunityShareImageBytes,
};

/**
 * 将环境变量或 Header 键名标准化为 `${UPPER_SNAKE_KEY}` 占位符。
 *
 * @param key - 原始键名
 * @returns 占位符字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function buildPlaceholderName(key: string): string {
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

/** MCP 分享脱敏输入结构。 */
export interface McpShareSanitizeInput {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  tags?: string[];
}

/** MCP 分享脱敏输出结果（包含脱敏载荷、脱敏明细与阻断扫描结果）。 */
export interface McpShareSanitizeResult {
  payload: CommunityShareMcpPayload;
  redactions: CommunityShareMcpRedaction[];
  issues: CommunityShareScanIssue[];
}

/**
 * 对本地 MCP 服务配置执行强制出站脱敏与路径/内网/密钥扫描。
 *
 * @param input - 本地 MCP 配置输入
 * @returns 脱敏后的 `CommunityShareMcpPayload`、脱敏对照项与安全问题列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeMcpServerForShare(
  input: McpShareSanitizeInput,
): McpShareSanitizeResult {
  const redactions: CommunityShareMcpRedaction[] = [];
  const inputSpecs: CommunityShareMcpInputSpec[] = [];
  const issues: CommunityShareScanIssue[] = [];

  const envPlaceholders: Record<string, string> = {};
  if (input.env !== undefined) {
    const envEntries = Object.entries(input.env).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    for (const [key, rawValue] of envEntries) {
      const trimmedKey = key.trim();
      if (trimmedKey.length === 0) {
        continue;
      }
      const placeholder = buildPlaceholderName(trimmedKey);
      envPlaceholders[trimmedKey] = placeholder;
      inputSpecs.push({
        key: trimmedKey,
        target: "env",
        placeholder,
        description: `环境变量 ${trimmedKey}（仅保存在导入方本机）`,
        required: rawValue.trim().length > 0,
        sensitive: true,
      });
      redactions.push({
        target: "env",
        key: trimmedKey,
        reason: "环境变量真实值已强制移除并转换为占位符",
        placeholder,
      });
    }
  }

  const headerPlaceholders: Record<string, string> = {};
  if (input.headers !== undefined) {
    const headerEntries = Object.entries(input.headers).sort(([left], [right]) =>
      left.localeCompare(right),
    );
    for (const [key, rawValue] of headerEntries) {
      const trimmedKey = key.trim();
      if (trimmedKey.length === 0) {
        continue;
      }
      const isSensitiveHeader =
        SENSITIVE_HEADER_KEY_REGEX.test(trimmedKey) ||
        scanTextForShareSecurityIssues(rawValue, `headers.${trimmedKey}`).length > 0;
      if (isSensitiveHeader) {
        const basePlaceholder = buildPlaceholderName(trimmedKey);
        let placeholder = basePlaceholder;
        if (/^Bearer\s+/i.test(rawValue)) {
          placeholder = `Bearer ${basePlaceholder}`;
        }
        headerPlaceholders[trimmedKey] = placeholder;
        inputSpecs.push({
          key: trimmedKey,
          target: "header",
          placeholder,
          description: `请求头 ${trimmedKey}（仅保存在导入方本机）`,
          required: rawValue.trim().length > 0,
          sensitive: true,
        });
        redactions.push({
          target: "header",
          key: trimmedKey,
          reason: "敏感请求头真实值已强制移除并转换为占位符",
          placeholder,
        });
      } else {
        headerPlaceholders[trimmedKey] = rawValue;
      }
    }
  }

  const cleanArgs: string[] = [];
  if (Array.isArray(input.args)) {
    for (let index = 0; index < input.args.length; index += 1) {
      const arg = input.args[index];
      if (typeof arg !== "string") {
        continue;
      }
      cleanArgs.push(arg);
      issues.push(...scanTextForShareSecurityIssues(arg, `args[${index}]`));
      if (containsLocalAbsolutePath(arg)) {
        issues.push({ code: "LOCAL_ABSOLUTE_PATH", severity: "error", field: `args[${index}]`, message: `MCP 启动参数包含本机绝对路径（args[${index}]），禁止直接分享` });
      }
      if (containsPrivateIntranetAddress(arg)) {
        issues.push({ code: "PRIVATE_INTRANET_ADDRESS", severity: "error", field: `args[${index}]`, message: `MCP 启动参数包含本机或内网地址（args[${index}]），禁止直接分享` });
      }
    }
  }
  if (typeof input.command === "string" && input.command.trim().length > 0) {
    issues.push(...scanTextForShareSecurityIssues(input.command, "command"));
    if (containsLocalAbsolutePath(input.command)) {
      issues.push({ code: "LOCAL_ABSOLUTE_PATH", severity: "error", field: "command", message: "MCP 启动命令包含本机绝对路径，禁止直接分享" });
    }
  }
  if (typeof input.url === "string" && input.url.trim().length > 0) {
    issues.push(...scanTextForShareSecurityIssues(input.url, "url"));
    if (containsPrivateIntranetAddress(input.url)) {
      issues.push({ code: "PRIVATE_INTRANET_ADDRESS", severity: "error", field: "url", message: "MCP 服务地址指向本机回环或私网地址，禁止直接分享" });
    }
    if (containsLocalAbsolutePath(input.url)) {
      issues.push({ code: "LOCAL_ABSOLUTE_PATH", severity: "error", field: "url", message: "MCP 服务地址包含本机绝对路径，禁止直接分享" });
    }
  }

  const normalizedTags: string[] = [];
  if (Array.isArray(input.tags)) {
    for (const tag of input.tags) {
      const trimmed = tag.trim();
      if (trimmed.length > 0 && !normalizedTags.includes(trimmed)) {
        normalizedTags.push(trimmed);
      }
    }
  }

  const payload: CommunityShareMcpPayload = {
    kind: "mcp",
    name: input.name.trim(),
    transport: input.transport,
    inputSpecs,
    tags: normalizedTags.slice(0, COMMUNITY_SHARE_LIMITS.MAX_TAGS),
  };
  if (typeof input.command === "string" && input.command.trim().length > 0) {
    payload.command = input.command.trim();
  }
  if (cleanArgs.length > 0) {
    payload.args = cleanArgs;
  }
  if (typeof input.url === "string" && input.url.trim().length > 0) {
    payload.url = input.url.trim();
  }
  if (Object.keys(envPlaceholders).length > 0) {
    payload.envPlaceholders = envPlaceholders;
  }
  if (Object.keys(headerPlaceholders).length > 0) {
    payload.headerPlaceholders = headerPlaceholders;
  }

  return { payload, redactions, issues };
}

/** 完整社区分享提交校验输入。 */
export interface ValidateCommunityShareInput {
  kind: CommunityShareKind;
  title: string;
  description: string;
  author: string;
  license: string;
  payload: CommunitySharePayload;
  mediaCount?: number;
}

/** 完整社区分享提交校验结果。 */
export interface ValidateCommunityShareResult {
  blocked: boolean;
  issues: CommunityShareScanIssue[];
  blockingReasons: string[];
  textBytes: number;
}

/**
 * 复验已脱敏 MCP 载荷中不存在任何残留明文环境变量、敏感请求头、本机路径或内网地址。
 *
 * @param payload - MCP 分享载荷
 * @param issues - 输出问题累积数组
 * @throws {Error} 本函数不主动抛出异常
 */
function validateMcpPayloadSecurity(
  payload: CommunityShareMcpPayload,
  issues: CommunityShareScanIssue[],
): void {
  if (payload.command !== undefined) {
    issues.push(...scanTextForShareSecurityIssues(payload.command, "payload.command"));
    if (containsLocalAbsolutePath(payload.command)) {
      issues.push({
        code: "LOCAL_ABSOLUTE_PATH",
        severity: "error",
        field: "payload.command",
        message: "MCP 启动命令包含本机绝对路径，禁止上传分享",
      });
    }
  }
  if (payload.url !== undefined) {
    issues.push(...scanTextForShareSecurityIssues(payload.url, "payload.url"));
    if (containsPrivateIntranetAddress(payload.url)) {
      issues.push({
        code: "PRIVATE_INTRANET_ADDRESS",
        severity: "error",
        field: "payload.url",
        message: "MCP 服务地址指向本机回环或内网地址，禁止上传分享",
      });
    }
    if (containsLocalAbsolutePath(payload.url)) {
      issues.push({
        code: "LOCAL_ABSOLUTE_PATH",
        severity: "error",
        field: "payload.url",
        message: "MCP 服务地址包含本机绝对路径，禁止上传分享",
      });
    }
  }
  if (Array.isArray(payload.args)) {
    for (let index = 0; index < payload.args.length; index += 1) {
      const arg = payload.args[index];
      if (typeof arg !== "string") {
        continue;
      }
      issues.push(...scanTextForShareSecurityIssues(arg, `payload.args[${index}]`));
      if (containsLocalAbsolutePath(arg)) {
        issues.push({
          code: "LOCAL_ABSOLUTE_PATH",
          severity: "error",
          field: `payload.args[${index}]`,
          message: "MCP 启动参数包含本机绝对路径，禁止上传分享",
        });
      }
      if (containsPrivateIntranetAddress(arg)) {
        issues.push({
          code: "PRIVATE_INTRANET_ADDRESS",
          severity: "error",
          field: `payload.args[${index}]`,
          message: "MCP 启动参数包含本机回环或内网地址，禁止上传分享",
        });
      }
    }
  }
  if (payload.envPlaceholders !== undefined) {
    for (const [key, value] of Object.entries(payload.envPlaceholders)) {
      if (!PLACEHOLDER_VALUE_REGEX.test(value)) {
        issues.push({
          code: "MCP_UNREDACTED_ENV_VALUE",
          severity: "error",
          field: `payload.envPlaceholders.${key}`,
          message: `MCP 环境变量 ${key} 未完成脱敏，禁止包含真实值`,
        });
      }
    }
  }
  if (payload.headerPlaceholders !== undefined) {
    for (const [key, value] of Object.entries(payload.headerPlaceholders)) {
      issues.push(
        ...scanTextForShareSecurityIssues(value, `payload.headerPlaceholders.${key}`),
      );
      if (SENSITIVE_HEADER_KEY_REGEX.test(key) && !PLACEHOLDER_VALUE_REGEX.test(value)) {
        issues.push({
          code: "MCP_UNREDACTED_HEADER_VALUE",
          severity: "error",
          field: `payload.headerPlaceholders.${key}`,
          message: `MCP 敏感请求头 ${key} 未完成脱敏，禁止包含真实凭据`,
        });
      }
    }
  }
}

/**
 * 校验社区分享提交的元信息、协议、文本体积、外链广告、密钥/隐藏字符/高危命令与 MCP 脱敏完整性。
 *
 * @param input - 待校验的分享提交内容
 * @returns 结构化扫描结果（含是否阻断、详细问题及人类可读原因列表）
 * @throws {Error} 本函数不主动抛出异常
 */
export function validateCommunityShareSubmission(
  input: ValidateCommunityShareInput,
): ValidateCommunityShareResult {
  const issues: CommunityShareScanIssue[] = [];
  const title = input.title.trim();
  const description = input.description.trim();
  const author = input.author.trim();

  if (title.length === 0) {
    issues.push({ code: "TITLE_REQUIRED", severity: "error", field: "title", message: "分享标题不能为空" });
  } else if (title.length > COMMUNITY_SHARE_LIMITS.MAX_TITLE_LENGTH) {
    issues.push({ code: "TITLE_TOO_LONG", severity: "error", field: "title", message: `分享标题超过 ${COMMUNITY_SHARE_LIMITS.MAX_TITLE_LENGTH} 字符上限` });
  }
  if (description.length > COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH) {
    issues.push({ code: "DESCRIPTION_TOO_LONG", severity: "error", field: "description", message: `分享简介超过 ${COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH} 字符上限` });
  }
  if (author.length > COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH) {
    issues.push({ code: "AUTHOR_TOO_LONG", severity: "error", field: "author", message: `作者名称超过 ${COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH} 字符上限` });
  }
  if (!isValidCommunityShareLicense(input.license)) {
    issues.push({
      code: "INVALID_LICENSE",
      severity: "error",
      field: "license",
      message: `不支持的分享协议：${input.license}`,
    });
  }
  if (containsAdvertisingLink(title)) {
    issues.push({
      code: "AD_LINK_IN_METADATA",
      severity: "error",
      field: "title",
      message: "标题禁止包含外部网址或广告推广链接",
    });
  }
  if (containsAdvertisingLink(description)) {
    issues.push({
      code: "AD_LINK_IN_METADATA",
      severity: "error",
      field: "description",
      message: "简介禁止包含外部网址或广告推广链接",
    });
  }
  if (containsAdvertisingLink(author)) {
    issues.push({
      code: "AD_LINK_IN_METADATA",
      severity: "error",
      field: "author",
      message: "作者名称禁止包含外部网址或广告推广链接",
    });
  }

  issues.push(...scanTextForShareSecurityIssues(title, "title"));
  issues.push(...scanTextForShareSecurityIssues(description, "description"));
  issues.push(...scanTextForShareSecurityIssues(author, "author"));

  if (input.payload.kind !== input.kind) {
    issues.push({
      code: "PAYLOAD_KIND_MISMATCH",
      severity: "error",
      field: "payload.kind",
      message: "载荷类型与目标分享通道不匹配",
    });
  }

  const textBytes =
    measureUtf8Bytes(title) +
    measureUtf8Bytes(description) +
    measureUtf8Bytes(author) +
    measureUtf8Bytes(JSON.stringify(input.payload));
  if (textBytes > COMMUNITY_SHARE_LIMITS.MAX_TEXT_BYTES) {
    issues.push({
      code: "TEXT_SIZE_EXCEEDED",
      severity: "error",
      field: "payload",
      message: `纯文本总大小超过 100KB 上限（当前 ${textBytes} 字节）`,
    });
  }
  if (
    input.mediaCount !== undefined &&
    input.mediaCount > COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT
  ) {
    issues.push({
      code: "MEDIA_COUNT_EXCEEDED",
      severity: "error",
      field: "media",
      message: `样例图片数量超过上限（最多 ${COMMUNITY_SHARE_LIMITS.MAX_IMAGE_COUNT} 张）`,
    });
  }

  if (input.payload.kind === "prompt") {
    if (input.payload.content.trim().length === 0) {
      issues.push({
        code: "CONTENT_REQUIRED",
        severity: "error",
        field: "payload.content",
        message: "Prompt 正文不能为空",
      });
    }
    issues.push(...scanTextForShareSecurityIssues(input.payload.content, "payload.content"));
    if (typeof input.payload.systemPrompt === "string") {
      issues.push(
        ...scanTextForShareSecurityIssues(input.payload.systemPrompt, "payload.systemPrompt"),
      );
    }
  } else if (input.payload.kind === "rule") {
    if (input.payload.content.trim().length === 0) {
      issues.push({
        code: "CONTENT_REQUIRED",
        severity: "error",
        field: "payload.content",
        message: "Rules 正文不能为空",
      });
    }
    issues.push(...scanTextForShareSecurityIssues(input.payload.content, "payload.content"));
  } else if (input.payload.kind === "mcp") {
    validateMcpPayloadSecurity(input.payload, issues);
  }

  const seen = new Set<string>();
  const deduplicated: CommunityShareScanIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}|${issue.field ?? ""}|${issue.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(issue);
    }
  }

  const blockingReasons = deduplicated
    .filter((issue) => issue.severity === "error")
    .map((issue) => issue.message);
  return {
    blocked: blockingReasons.length > 0,
    issues: deduplicated,
    blockingReasons,
    textBytes,
  };
}
