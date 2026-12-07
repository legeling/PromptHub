import type {
  CommunityShareMcpInputSpec,
  CommunityShareMcpPayload,
  CommunityShareMcpRedaction,
  CommunityShareScanIssue,
} from "@prompthub/shared/types/community-share";
import {
  buildPlaceholderName,
  containsAdvertisingLink,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  isSafePublicMcpHeader,
  PLACEHOLDER_VALUE_REGEX,
  scanTextForShareSecurityIssues,
  SENSITIVE_QUERY_KEY_REGEX,
} from "@prompthub/shared/utils/community-share-rules";

/**
 * 向 `inputSpecs` 追加去重后的参数规范条目。
 *
 * @param list - 参数规范列表
 * @param spec - 待添加规范
 * @throws {Error} 本函数不主动抛出异常
 */
export function pushUniqueMcpInputSpec(
  list: CommunityShareMcpInputSpec[],
  spec: CommunityShareMcpInputSpec,
): void {
  const exists = list.some(
    (item) => item.target === spec.target && item.key === spec.key,
  );
  if (!exists) {
    list.push(spec);
  }
}

/**
 * 结构化解析 MCP URL，剥离内嵌 `username:password@` 及常见凭据 Query 参数并生成 `inputSpecs` / `redactions`。
 *
 * @param rawUrl - 原始服务地址
 * @param inputSpecs - 输出参数规范列表
 * @param redactions - 输出脱敏记录列表
 * @returns 脱敏后的 URL 字符串
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeMcpUrl(
  rawUrl: string,
  inputSpecs: CommunityShareMcpInputSpec[],
  redactions: CommunityShareMcpRedaction[],
): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  let modified = false;
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    modified = true;
    const key = "MCP_URL_CREDENTIALS";
    const placeholder = buildPlaceholderName(key);
    parsed.username = "";
    parsed.password = "";
    pushUniqueMcpInputSpec(inputSpecs, {
      key,
      target: "env",
      placeholder,
      description: "URL 认证凭据已从连接地址剥离（仅保存在导入方本机）",
      required: true,
      sensitive: true,
    });
    redactions.push({
      target: "url",
      key,
      reason: "URL 内嵌用户名/密码凭据已强制剥离",
      placeholder,
    });
  }

  const queryPairs: string[] = [];
  for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
    const needsRedaction =
      SENSITIVE_QUERY_KEY_REGEX.test(paramKey) ||
      scanTextForShareSecurityIssues(paramValue, `url.query.${paramKey}`).length >
        0;
    if (needsRedaction && !PLACEHOLDER_VALUE_REGEX.test(paramValue)) {
      modified = true;
      const specKey = paramKey
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      let finalKey = "MCP_URL_TOKEN";
      if (specKey.length > 0) {
        finalKey = specKey;
      }
      const placeholder = buildPlaceholderName(finalKey);
      pushUniqueMcpInputSpec(inputSpecs, {
        key: finalKey,
        target: "env",
        placeholder,
        description: `URL 查询参数 ${paramKey}（仅保存在导入方本机）`,
        required: paramValue.trim().length > 0,
        sensitive: true,
      });
      redactions.push({
        target: "url",
        key: paramKey,
        reason: "URL 中的敏感查询参数真实值已强制移除并转换为占位符",
        placeholder,
      });
      queryPairs.push(`${encodeURIComponent(paramKey)}=${placeholder}`);
    } else {
      queryPairs.push(
        `${encodeURIComponent(paramKey)}=${encodeURIComponent(paramValue)}`,
      );
    }
  }

  if (!modified) {
    return trimmed;
  }
  const baseWithoutQuery = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  let rebuilt = baseWithoutQuery;
  if (queryPairs.length > 0) {
    rebuilt = `${rebuilt}?${queryPairs.join("&")}`;
  }
  if (parsed.hash.length > 0) {
    rebuilt = `${rebuilt}${parsed.hash}`;
  }
  return rebuilt;
}

/**
 * 复验已脱敏 MCP 载荷中不存在任何明文环境变量、非白名单请求头真实值、URL 凭据、本机路径、内网地址或畸形 `inputSpecs`。
 *
 * @param payload - MCP 分享载荷
 * @param issues - 输出问题累积数组
 * @throws {Error} 本函数不主动抛出异常
 */
export function validateMcpPayloadSecurity(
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
    try {
      const parsed = new URL(payload.url);
      if (parsed.username.length > 0 || parsed.password.length > 0) {
        issues.push({
          code: "MCP_UNREDACTED_URL_CREDENTIALS",
          severity: "error",
          field: "payload.url",
          message: "MCP 服务地址包含内嵌认证凭据，禁止上传分享",
        });
      }
      for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
        if (
          SENSITIVE_QUERY_KEY_REGEX.test(paramKey) &&
          !PLACEHOLDER_VALUE_REGEX.test(paramValue)
        ) {
          issues.push({
            code: "MCP_UNREDACTED_URL_QUERY_SECRET",
            severity: "error",
            field: `payload.url.${paramKey}`,
            message: `MCP 服务地址查询参数 ${paramKey} 未完成脱敏，禁止包含真实凭据`,
          });
        }
      }
    } catch {
      // 非标准 URL 文本已由前序规则扫描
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
      if (!isSafePublicMcpHeader(key) && !PLACEHOLDER_VALUE_REGEX.test(value)) {
        issues.push({
          code: "MCP_UNREDACTED_HEADER_VALUE",
          severity: "error",
          field: `payload.headerPlaceholders.${key}`,
          message: `MCP 非白名单请求头 ${key} 未完成脱敏，禁止包含真实值`,
        });
      }
    }
  }
  if (Array.isArray(payload.inputSpecs)) {
    for (let index = 0; index < payload.inputSpecs.length; index += 1) {
      const spec = payload.inputSpecs[index];
      const fields: Array<[string, string | undefined]> = [
        ["key", spec.key],
        ["placeholder", spec.placeholder],
        ["description", spec.description],
      ];
      for (const [fieldName, value] of fields) {
        if (typeof value !== "string" || value.length === 0) {
          continue;
        }
        const fieldPath = `payload.inputSpecs[${index}].${fieldName}`;
        issues.push(...scanTextForShareSecurityIssues(value, fieldPath));
        if (containsAdvertisingLink(value)) {
          issues.push({
            code: "AD_LINK_IN_METADATA",
            severity: "error",
            field: fieldPath,
            message: `MCP 参数规范 ${fieldPath} 禁止包含外部网址或广告链接`,
          });
        }
      }
    }
  }
}
