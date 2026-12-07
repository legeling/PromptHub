import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareMcpInputSpec,
  type CommunityShareMcpPayload,
  type CommunityShareMcpRedaction,
  type CommunityShareScanIssue,
} from "@prompthub/shared/types/community-share";
import {
  buildPlaceholderName,
  containsLocalAbsolutePath,
  containsPrivateIntranetAddress,
  isSafePublicMcpHeader,
  PLACEHOLDER_VALUE_REGEX,
  scanTextForShareSecurityIssues,
  SENSITIVE_ARG_KEY_REGEX,
} from "@prompthub/shared/utils/community-share-rules";
import {
  pushUniqueMcpInputSpec as pushUniqueInputSpec,
  sanitizeMcpUrl,
  validateMcpPayloadSecurity,
} from "@prompthub/shared/utils/community-share-mcp-validator";
export { validateMcpPayloadSecurity };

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
 * 脱敏单条 `HeaderName: HeaderValue` 形式的命令行参数值（用于 `-H` / `--header` 或内联头）。
 *
 * @param headerExpr - `Key: Value` 表达式
 * @param inputSpecs - 参数规范列表
 * @param redactions - 脱敏记录列表
 * @returns 若命中脱敏则返回脱敏后表达式，否则返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function redactInlineHeaderArg(
  headerExpr: string,
  inputSpecs: CommunityShareMcpInputSpec[],
  redactions: CommunityShareMcpRedaction[],
): string | null {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(headerExpr.trim())) {
    return null;
  }
  const colonIdx = headerExpr.indexOf(":");
  if (colonIdx <= 0) {
    return null;
  }
  const headerName = headerExpr.slice(0, colonIdx).trim();
  const headerValue = headerExpr.slice(colonIdx + 1).trim();
  if (
    headerName.length === 0 ||
    headerValue.length === 0 ||
    !/^[A-Za-z][A-Za-z0-9-]{1,63}$/.test(headerName)
  ) {
    return null;
  }
  const isSafe =
    isSafePublicMcpHeader(headerName) &&
    scanTextForShareSecurityIssues(headerValue, `args.header.${headerName}`)
      .length === 0;
  if (isSafe || PLACEHOLDER_VALUE_REGEX.test(headerValue)) {
    return null;
  }
  const basePlaceholder = buildPlaceholderName(headerName);
  let placeholder = basePlaceholder;
  if (/^Bearer\s+/i.test(headerValue)) {
    placeholder = `Bearer ${basePlaceholder}`;
  }
  const specKey = basePlaceholder.slice(2, -1);
  pushUniqueInputSpec(inputSpecs, {
    key: specKey,
    target: "header",
    placeholder,
    description: `参数请求头 ${headerName}（仅保存在导入方本机）`,
    required: true,
    sensitive: true,
  });
  redactions.push({
    target: "arg",
    key: headerName,
    reason: "启动参数中的敏感请求头真实值已强制移除并转换为占位符",
    placeholder,
  });
  return `${headerName}: ${placeholder}`;
}

/**
 * 扫描并脱敏 MCP 启动参数中的内联凭据与敏感键值参数（`--api-key=...`、`--token <val>`、`-H "Authorization: ..."` 等）。
 *
 * @param rawArgs - 原始参数数组
 * @param inputSpecs - 参数规范列表
 * @param redactions - 脱敏记录列表
 * @returns 脱敏后的参数数组
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeMcpArgs(
  rawArgs: string[],
  inputSpecs: CommunityShareMcpInputSpec[],
  redactions: CommunityShareMcpRedaction[],
): string[] {
  const result: string[] = [];
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (typeof arg !== "string") {
      continue;
    }

    // 1) 双 token 标志：--header / -H 后紧跟 "Key: Value"
    if (
      (arg === "-H" || arg === "--header") &&
      index + 1 < rawArgs.length &&
      typeof rawArgs[index + 1] === "string"
    ) {
      result.push(arg);
      const nextVal = rawArgs[index + 1];
      const redactedHeader = redactInlineHeaderArg(
        nextVal,
        inputSpecs,
        redactions,
      );
      if (redactedHeader !== null) {
        result.push(redactedHeader);
      } else {
        result.push(nextVal);
      }
      index += 1;
      continue;
    }

    // 2) 双 token 敏感标志：--api-key <secret> / --token <secret>
    const flagOnlyMatch = /^--?([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(arg);
    if (
      flagOnlyMatch !== null &&
      SENSITIVE_ARG_KEY_REGEX.test(flagOnlyMatch[1]) &&
      index + 1 < rawArgs.length &&
      typeof rawArgs[index + 1] === "string" &&
      !rawArgs[index + 1].startsWith("-")
    ) {
      const flagKey = flagOnlyMatch[1];
      const nextVal = rawArgs[index + 1];
      result.push(arg);
      if (!PLACEHOLDER_VALUE_REGEX.test(nextVal) && nextVal.trim().length > 0) {
        const placeholder = buildPlaceholderName(flagKey);
        const specKey = placeholder.slice(2, -1);
        pushUniqueInputSpec(inputSpecs, {
          key: specKey,
          target: "env",
          placeholder,
          description: `启动参数 ${arg}（仅保存在导入方本机）`,
          required: true,
          sensitive: true,
        });
        redactions.push({
          target: "arg",
          key: arg,
          reason: "启动参数敏感标志值已强制移除并转换为占位符",
          placeholder,
        });
        result.push(placeholder);
      } else {
        result.push(nextVal);
      }
      index += 1;
      continue;
    }

    // 3) 单 token URI 参数（http/https/ws/wss）：优先按 URL 规则脱敏，防止含 `:` / `=` 的合法 URL 被误判为请求头或键值标志
    if (/^(?:https?|wss?):\/\//i.test(arg)) {
      result.push(sanitizeMcpUrl(arg, inputSpecs, redactions));
      continue;
    }

    // 4) 单 token 等号赋值：--api-key=secret / KEY=secret
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const leftPart = arg.slice(0, eqIndex);
      const rightVal = arg.slice(eqIndex + 1);
      const keyName = leftPart.replace(/^--+/, "");
      const isSensitiveKey =
        SENSITIVE_ARG_KEY_REGEX.test(keyName) ||
        scanTextForShareSecurityIssues(rightVal, `args[${index}]`).length > 0;
      if (
        isSensitiveKey &&
        rightVal.trim().length > 0 &&
        !PLACEHOLDER_VALUE_REGEX.test(rightVal)
      ) {
        const placeholder = buildPlaceholderName(keyName);
        const specKey = placeholder.slice(2, -1);
        pushUniqueInputSpec(inputSpecs, {
          key: specKey,
          target: "env",
          placeholder,
          description: `启动参数 ${leftPart}（仅保存在导入方本机）`,
          required: true,
          sensitive: true,
        });
        redactions.push({
          target: "arg",
          key: leftPart,
          reason: "启动参数内联凭据值已强制移除并转换为占位符",
          placeholder,
        });
        result.push(`${leftPart}=${placeholder}`);
        continue;
      }
    }

    // 5) 单 token 独立请求头："Authorization: Bearer xxx"
    const inlineHeader = redactInlineHeaderArg(arg, inputSpecs, redactions);
    if (inlineHeader !== null) {
      result.push(inlineHeader);
      continue;
    }

    result.push(arg);
  }
  return result;
}

/**
 * 对本地 MCP 服务配置执行强制出站脱敏与路径/内网/密钥扫描。
 *
 * - 强制剥离全部 `env` 真实值；
 * - 仅放行极少数明确非敏感白名单 `headers`（`Accept`/`Content-Type`/`User-Agent` 等），其余自定义 header 默认隐藏；
 * - 结构化解析 `url` 剥离内嵌 `username:password@` 与敏感 query 参数；
 * - 扫描并脱敏 `args` 中的内联凭据与敏感标志值。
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
      pushUniqueInputSpec(inputSpecs, {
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
      const allowPublic =
        isSafePublicMcpHeader(trimmedKey) &&
        scanTextForShareSecurityIssues(rawValue, `headers.${trimmedKey}`)
          .length === 0;
      if (!allowPublic) {
        const basePlaceholder = buildPlaceholderName(trimmedKey);
        let placeholder = basePlaceholder;
        if (/^Bearer\s+/i.test(rawValue)) {
          placeholder = `Bearer ${basePlaceholder}`;
        }
        headerPlaceholders[trimmedKey] = placeholder;
        pushUniqueInputSpec(inputSpecs, {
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
          reason: "非白名单或敏感请求头真实值已强制隐藏并转换为占位符",
          placeholder,
        });
      } else {
        headerPlaceholders[trimmedKey] = rawValue;
      }
    }
  }

  let cleanArgs: string[] = [];
  if (Array.isArray(input.args)) {
    cleanArgs = sanitizeMcpArgs(input.args, inputSpecs, redactions);
  }
  for (let index = 0; index < cleanArgs.length; index += 1) {
    const arg = cleanArgs[index];
    issues.push(...scanTextForShareSecurityIssues(arg, `args[${index}]`));
    if (containsLocalAbsolutePath(arg)) {
      issues.push({
        code: "LOCAL_ABSOLUTE_PATH",
        severity: "error",
        field: `args[${index}]`,
        message: `MCP 启动参数包含本机绝对路径（args[${index}]），禁止直接分享`,
      });
    }
    if (containsPrivateIntranetAddress(arg)) {
      issues.push({
        code: "PRIVATE_INTRANET_ADDRESS",
        severity: "error",
        field: `args[${index}]`,
        message: `MCP 启动参数包含本机或内网地址（args[${index}]），禁止直接分享`,
      });
    }
  }

  if (typeof input.command === "string" && input.command.trim().length > 0) {
    issues.push(...scanTextForShareSecurityIssues(input.command, "command"));
    if (containsLocalAbsolutePath(input.command)) {
      issues.push({
        code: "LOCAL_ABSOLUTE_PATH",
        severity: "error",
        field: "command",
        message: "MCP 启动命令包含本机绝对路径，禁止直接分享",
      });
    }
  }

  let sanitizedUrl: string | undefined;
  if (typeof input.url === "string" && input.url.trim().length > 0) {
    sanitizedUrl = sanitizeMcpUrl(input.url, inputSpecs, redactions);
    issues.push(...scanTextForShareSecurityIssues(sanitizedUrl, "url"));
    if (containsPrivateIntranetAddress(sanitizedUrl)) {
      issues.push({
        code: "PRIVATE_INTRANET_ADDRESS",
        severity: "error",
        field: "url",
        message: "MCP 服务地址指向本机回环或私网地址，禁止直接分享",
      });
    }
    if (containsLocalAbsolutePath(sanitizedUrl)) {
      issues.push({
        code: "LOCAL_ABSOLUTE_PATH",
        severity: "error",
        field: "url",
        message: "MCP 服务地址包含本机绝对路径，禁止直接分享",
      });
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
  if (sanitizedUrl !== undefined) {
    payload.url = sanitizedUrl;
  }
  if (Object.keys(envPlaceholders).length > 0) {
    payload.envPlaceholders = envPlaceholders;
  }
  if (Object.keys(headerPlaceholders).length > 0) {
    payload.headerPlaceholders = headerPlaceholders;
  }

  return { payload, redactions, issues };
}
