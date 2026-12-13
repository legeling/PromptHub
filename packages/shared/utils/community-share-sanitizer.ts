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
  checkLocalAbsolutePathIssue,
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  deduplicateCommunityShareIssues,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  scanTextForShareSecurityIssues,
  validateCommunityShareImageBytes,
  validateCommunityShareMetadata,
  type ValidateCommunityShareMetadataInput,
} from "@prompthub/shared/utils/community-share-rules";

export {
  checkLocalAbsolutePathIssue,
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  deduplicateCommunityShareIssues,
  detectImageMimeFromMagicBytes,
  isValidCommunityShareLicense,
  measureUtf8Bytes,
  sanitizeMcpServerForShare,
  scanTextForShareSecurityIssues,
  validateCommunityShareImageBytes,
  validateCommunityShareMetadata,
  type McpShareSanitizeInput,
  type McpShareSanitizeResult,
  type ValidateCommunityShareMetadataInput,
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
 * 校验社区分享提交的元信息、协议、文本体积、外链广告、密钥/隐藏字符/高危命令与 MCP 脱敏完整性。
 *
 * @param input - 待校验的分享提交内容
 * @returns 结构化扫描结果（含是否阻断、详细问题及人类可读原因列表）
 * @throws {Error} 本函数不主动抛出异常
 */
export function validateCommunityShareSubmission(
  input: ValidateCommunityShareInput,
): ValidateCommunityShareResult {
  const title = input.title.trim();
  const description = input.description.trim();
  const author = input.author.trim();
  const issues: CommunityShareScanIssue[] = validateCommunityShareMetadata({
    title,
    description,
    author,
    license: input.license,
  });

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

  const deduplicated = deduplicateCommunityShareIssues(issues);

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
