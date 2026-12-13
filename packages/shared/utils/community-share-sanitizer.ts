import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareKind,
  type CommunitySharePayload,
  type CommunityShareScanIssue,
} from "@prompthub/shared/types/community-share";
import {
  sanitizeMcpServerForShare,
  validateMcpPayloadSecurity,
  type McpShareSanitizeInput,
  type McpShareSanitizeResult,
} from "@prompthub/shared/utils/community-share-mcp-sanitizer";
import {
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  scanTextForShareSecurityIssues,
  validateCommunityShareImageBytes,
} from "@prompthub/shared/utils/community-share-rules";

export {
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  sanitizeMcpServerForShare,
  scanTextForShareSecurityIssues,
  validateCommunityShareImageBytes,
  type McpShareSanitizeInput,
  type McpShareSanitizeResult,
};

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
 * 检查文本字段是否包含本机绝对路径（可能泄露用户名或本地目录结构），命中时写入阻断级问题。
 *
 * @param text - 待检查文本
 * @param field - 字段标识
 * @param issues - 问题收集数组
 * @throws {Error} 本函数不主动抛出异常
 */
function checkLocalAbsolutePathIssue(
  text: string,
  field: string,
  issues: CommunityShareScanIssue[],
): void {
  if (text.length === 0 || !containsLocalAbsolutePath(text)) {
    return;
  }
  issues.push({
    code: "LOCAL_ABSOLUTE_PATH",
    severity: "error",
    field,
    message: "检测到疑似本机隐私路径（如用户主目录绝对路径），禁止上传分享",
    suggestion: "请移除或将本机绝对路径替换为相对路径或占位变量后再重新检查",
  });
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
    issues.push({
      code: "TITLE_REQUIRED",
      severity: "error",
      field: "title",
      message: "分享标题不能为空",
    });
  } else if (title.length > COMMUNITY_SHARE_LIMITS.MAX_TITLE_LENGTH) {
    issues.push({
      code: "TITLE_TOO_LONG",
      severity: "error",
      field: "title",
      message: `分享标题超过 ${COMMUNITY_SHARE_LIMITS.MAX_TITLE_LENGTH} 字符上限`,
    });
  }
  if (description.length > COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH) {
    issues.push({
      code: "DESCRIPTION_TOO_LONG",
      severity: "error",
      field: "description",
      message: `分享简介超过 ${COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH} 字符上限`,
    });
  }
  if (author.length > COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH) {
    issues.push({
      code: "AUTHOR_TOO_LONG",
      severity: "error",
      field: "author",
      message: `作者名称超过 ${COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH} 字符上限`,
    });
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
  checkLocalAbsolutePathIssue(title, "title", issues);
  checkLocalAbsolutePathIssue(description, "description", issues);
  checkLocalAbsolutePathIssue(author, "author", issues);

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
    issues.push(
      ...scanTextForShareSecurityIssues(input.payload.content, "payload.content"),
    );
    checkLocalAbsolutePathIssue(input.payload.content, "payload.content", issues);
    if (typeof input.payload.systemPrompt === "string") {
      issues.push(
        ...scanTextForShareSecurityIssues(
          input.payload.systemPrompt,
          "payload.systemPrompt",
        ),
      );
      checkLocalAbsolutePathIssue(
        input.payload.systemPrompt,
        "payload.systemPrompt",
        issues,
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
    issues.push(
      ...scanTextForShareSecurityIssues(input.payload.content, "payload.content"),
    );
    checkLocalAbsolutePathIssue(input.payload.content, "payload.content", issues);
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
