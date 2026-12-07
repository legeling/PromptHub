import type { CommunityShareEdgeKind } from "./types";

const ALLOWED_PROMPT_TYPES = new Set<string>(["text", "image", "video"]);
const ALLOWED_MCP_TRANSPORTS = new Set<string>(["stdio", "http", "sse"]);
const ALLOWED_INPUT_SPEC_TARGETS = new Set<string>(["env", "header"]);
const SAFE_PUBLIC_MCP_HEADERS = new Set<string>([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "user-agent",
]);
const SENSITIVE_QUERY_KEY_REGEX =
  /^(?:token|key|api[-_]?key|apikey|secret|auth|password|passwd|pwd|sig|signature|access[-_]?token|refresh[-_]?token|id[-_]?token|session|session[-_]?id|credential|jwt|bearer|client[-_]?secret|private[-_]?key)$/i;
const PLACEHOLDER_VALUE_REGEX = /^\s*(?:Bearer\s+)?\$\{[A-Z0-9_]+\}\s*$/i;

/** 白名单重建所需的扫描回调函数集合。 */
export interface PayloadWhitelistScanners {
  scanText: (text: string, field: string, reasons: string[]) => void;
  hasAdLink: (text: string) => boolean;
  hasLocalPath: (text: string) => boolean;
  hasPrivateAddress: (text: string) => boolean;
}

/**
 * 校验并提取有界字符串数组（仅保留安全非空字符串）。
 *
 * @param raw - 原始数组
 * @param field - 字段路径
 * @param maxItems - 最大条目数
 * @param maxItemLen - 单项最大字符长度
 * @param scanners - 扫描器集合
 * @param reasons - 阻断原因数组
 * @returns 清理后的字符串数组
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeStringArrayField(
  raw: unknown,
  field: string,
  maxItems: number,
  maxItemLen: number,
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): string[] {
  if (!Array.isArray(raw)) {
    reasons.push(`${field} must be an array of strings`);
    return [];
  }
  const output: string[] = [];
  for (let index = 0; index < raw.length && output.length < maxItems; index += 1) {
    const entry = raw[index];
    if (typeof entry !== "string") {
      reasons.push(`${field}[${index}] must be a string`);
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.length > maxItemLen) {
      reasons.push(`${field}[${index}] exceeds ${maxItemLen} characters`);
      continue;
    }
    scanners.scanText(trimmed, `${field}[${index}]`, reasons);
    output.push(trimmed);
  }
  return output;
}

/**
 * 严格按白名单重建 `prompt` 载荷（丢弃一切未声明字段并扫描变量元数据）。
 *
 * @param raw - 客户端提交的原始载荷对象
 * @param tags - 已校验的顶层标签列表
 * @param scanners - 安全扫描器
 * @param reasons - 阻断原因数组
 * @returns 白名单重建后的干净载荷对象
 * @throws {Error} 本函数不主动抛出异常
 */
function buildPromptPayload(
  raw: Record<string, unknown>,
  tags: string[],
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Record<string, unknown> {
  let promptType = "text";
  if (typeof raw.promptType === "string") {
    if (!ALLOWED_PROMPT_TYPES.has(raw.promptType)) {
      reasons.push(`payload.promptType is invalid: ${raw.promptType}`);
    } else {
      promptType = raw.promptType;
    }
  }
  let content = "";
  if (typeof raw.content === "string") {
    content = raw.content;
  }
  if (content.trim().length === 0) {
    reasons.push("payload.content is required");
  }
  scanners.scanText(content, "payload.content", reasons);

  const clean: Record<string, unknown> = {
    kind: "prompt",
    promptType,
    content,
    tags,
  };

  if (typeof raw.systemPrompt === "string" && raw.systemPrompt.length > 0) {
    scanners.scanText(raw.systemPrompt, "payload.systemPrompt", reasons);
    clean.systemPrompt = raw.systemPrompt;
  }

  if (raw.variables !== undefined) {
    if (!Array.isArray(raw.variables)) {
      reasons.push("payload.variables must be an array");
    } else {
      const cleanVars: Array<Record<string, unknown>> = [];
      for (let index = 0; index < raw.variables.length && index < 64; index += 1) {
        const entry = raw.variables[index];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          reasons.push(`payload.variables[${index}] must be an object`);
          continue;
        }
        const item = entry as Record<string, unknown>;
        if (typeof item.name !== "string" || item.name.trim().length === 0) {
          reasons.push(`payload.variables[${index}].name is required`);
          continue;
        }
        const varName = item.name.trim().slice(0, 64);
        scanners.scanText(varName, `payload.variables[${index}].name`, reasons);
        const cleanVar: Record<string, unknown> = { name: varName };
        if (typeof item.defaultValue === "string") {
          scanners.scanText(
            item.defaultValue,
            `payload.variables[${index}].defaultValue`,
            reasons,
          );
          cleanVar.defaultValue = item.defaultValue;
        }
        if (typeof item.description === "string") {
          scanners.scanText(
            item.description,
            `payload.variables[${index}].description`,
            reasons,
          );
          cleanVar.description = item.description.slice(0, 200);
        }
        if (typeof item.type === "string" && item.type.length <= 32) {
          cleanVar.type = item.type;
        }
        if (Array.isArray(item.options)) {
          cleanVar.options = sanitizeStringArrayField(
            item.options,
            `payload.variables[${index}].options`,
            32,
            120,
            scanners,
            reasons,
          );
        }
        if (typeof item.required === "boolean") {
          cleanVar.required = item.required;
        }
        cleanVars.push(cleanVar);
      }
      clean.variables = cleanVars;
    }
  }

  if (raw.models !== undefined) {
    clean.models = sanitizeStringArrayField(
      raw.models,
      "payload.models",
      16,
      64,
      scanners,
      reasons,
    );
  }
  if (typeof raw.aspectRatio === "string" && raw.aspectRatio.trim().length > 0) {
    const ratio = raw.aspectRatio.trim().slice(0, 24);
    scanners.scanText(ratio, "payload.aspectRatio", reasons);
    clean.aspectRatio = ratio;
  }

  return clean;
}

/**
 * 严格按白名单重建 `rule` 载荷（丢弃一切未声明字段）。
 *
 * @param raw - 客户端提交的原始载荷对象
 * @param tags - 已校验的顶层标签列表
 * @param scanners - 安全扫描器
 * @param reasons - 阻断原因数组
 * @returns 白名单重建后的干净载荷对象
 * @throws {Error} 本函数不主动抛出异常
 */
function buildRulePayload(
  raw: Record<string, unknown>,
  tags: string[],
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Record<string, unknown> {
  let content = "";
  if (typeof raw.content === "string") {
    content = raw.content;
  }
  if (content.trim().length === 0) {
    reasons.push("payload.content is required");
  }
  scanners.scanText(content, "payload.content", reasons);

  const clean: Record<string, unknown> = {
    kind: "rule",
    content,
    tags,
  };
  if (typeof raw.targetFormat === "string" && raw.targetFormat.trim().length > 0) {
    const fmt = raw.targetFormat.trim().slice(0, 64);
    scanners.scanText(fmt, "payload.targetFormat", reasons);
    clean.targetFormat = fmt;
  }
  if (typeof raw.fileName === "string" && raw.fileName.trim().length > 0) {
    const name = raw.fileName.trim().slice(0, 120);
    scanners.scanText(name, "payload.fileName", reasons);
    if (scanners.hasLocalPath(name)) {
      reasons.push("payload.fileName must not contain local absolute paths");
    }
    clean.fileName = name;
  }
  return clean;
}

/**
 * 严格按白名单重建 `mcp` 载荷，复验 `inputSpecs` 元数据、URL 凭据、非白名单请求头占位符与内网/本地路径。
 *
 * @param raw - 客户端提交的原始载荷对象
 * @param tags - 已校验的顶层标签列表
 * @param scanners - 安全扫描器
 * @param reasons - 阻断原因数组
 * @returns 白名单重建后的干净载荷对象
 * @throws {Error} 本函数不主动抛出异常
 */
function buildMcpPayload(
  raw: Record<string, unknown>,
  tags: string[],
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Record<string, unknown> {
  let name = "";
  if (typeof raw.name === "string") {
    name = raw.name.trim().slice(0, 120);
  }
  if (name.length === 0) {
    reasons.push("payload.name is required for mcp");
  }
  scanners.scanText(name, "payload.name", reasons);

  let transport = "stdio";
  if (typeof raw.transport === "string" && ALLOWED_MCP_TRANSPORTS.has(raw.transport)) {
    transport = raw.transport;
  } else {
    reasons.push(`payload.transport is invalid: ${String(raw.transport)}`);
  }

  const cleanInputSpecs: Array<Record<string, unknown>> = [];
  if (raw.inputSpecs !== undefined) {
    if (!Array.isArray(raw.inputSpecs)) {
      reasons.push("payload.inputSpecs must be an array");
    } else {
      for (let index = 0; index < raw.inputSpecs.length && index < 64; index += 1) {
        const entry = raw.inputSpecs[index];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          reasons.push(`payload.inputSpecs[${index}] must be an object`);
          continue;
        }
        const item = entry as Record<string, unknown>;
        let specKey = "";
        if (typeof item.key === "string") {
          specKey = item.key.trim();
        }
        let specTarget = "";
        if (typeof item.target === "string") {
          specTarget = item.target.trim();
        }
        let specPlaceholder = "";
        if (typeof item.placeholder === "string") {
          specPlaceholder = item.placeholder.trim();
        }
        if (specKey.length === 0 || specKey.length > 120) {
          reasons.push(`payload.inputSpecs[${index}].key must be 1-120 chars`);
          continue;
        }
        if (!ALLOWED_INPUT_SPEC_TARGETS.has(specTarget)) {
          reasons.push(`payload.inputSpecs[${index}].target is invalid`);
          continue;
        }
        if (specPlaceholder.length === 0 || specPlaceholder.length > 160) {
          reasons.push(`payload.inputSpecs[${index}].placeholder is invalid`);
          continue;
        }
        const metaFields: Array<[string, string]> = [
          ["key", specKey],
          ["placeholder", specPlaceholder],
        ];
        let specDescription: string | undefined;
        if (typeof item.description === "string" && item.description.trim().length > 0) {
          specDescription = item.description.trim().slice(0, 240);
          metaFields.push(["description", specDescription]);
        }
        if (typeof item.label === "string" && item.label.trim().length > 0) {
          metaFields.push(["label", item.label.trim().slice(0, 120)]);
        }
        for (const [metaName, metaVal] of metaFields) {
          const fieldPath = `payload.inputSpecs[${index}].${metaName}`;
          scanners.scanText(metaVal, fieldPath, reasons);
          if (scanners.hasAdLink(metaVal)) {
            reasons.push(`${fieldPath} must not contain URLs or advertising links`);
          }
        }
        const cleanSpec: Record<string, unknown> = {
          key: specKey,
          target: specTarget,
          placeholder: specPlaceholder,
          required: item.required === true,
          sensitive: item.sensitive !== false,
        };
        if (specDescription !== undefined) {
          cleanSpec.description = specDescription;
        }
        cleanInputSpecs.push(cleanSpec);
      }
    }
  }

  const clean: Record<string, unknown> = {
    kind: "mcp",
    name,
    transport,
    inputSpecs: cleanInputSpecs,
    tags,
  };

  if (typeof raw.command === "string" && raw.command.trim().length > 0) {
    const command = raw.command.trim();
    scanners.scanText(command, "payload.command", reasons);
    if (scanners.hasLocalPath(command)) {
      reasons.push("payload.command must not contain local absolute paths");
    }
    clean.command = command;
  }

  if (raw.args !== undefined) {
    const cleanArgs = sanitizeStringArrayField(
      raw.args,
      "payload.args",
      64,
      512,
      scanners,
      reasons,
    );
    for (let index = 0; index < cleanArgs.length; index += 1) {
      const arg = cleanArgs[index];
      if (scanners.hasLocalPath(arg)) {
        reasons.push(`payload.args[${index}] must not contain local absolute paths`);
      }
      if (scanners.hasPrivateAddress(arg)) {
        reasons.push(`payload.args[${index}] must not contain private addresses`);
      }
    }
    clean.args = cleanArgs;
  }

  if (typeof raw.url === "string" && raw.url.trim().length > 0) {
    const urlStr = raw.url.trim();
    scanners.scanText(urlStr, "payload.url", reasons);
    if (scanners.hasPrivateAddress(urlStr)) {
      reasons.push("payload.url must not point to localhost or private networks");
    }
    if (scanners.hasLocalPath(urlStr)) {
      reasons.push("payload.url must not contain local absolute paths");
    }
    try {
      const parsed = new URL(urlStr);
      if (parsed.username.length > 0 || parsed.password.length > 0) {
        reasons.push("payload.url must not contain embedded credentials");
      }
      parsed.searchParams.forEach((paramValue, paramKey) => {
        if (
          SENSITIVE_QUERY_KEY_REGEX.test(paramKey) &&
          !PLACEHOLDER_VALUE_REGEX.test(paramValue)
        ) {
          reasons.push(
            `payload.url query param ${paramKey} must use placeholder syntax`,
          );
        }
      });
    } catch {
      reasons.push("payload.url must be a valid URL");
    }
    clean.url = urlStr;
  }

  if (
    typeof raw.envPlaceholders === "object" &&
    raw.envPlaceholders !== null &&
    !Array.isArray(raw.envPlaceholders)
  ) {
    const cleanEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      raw.envPlaceholders as Record<string, unknown>,
    )) {
      if (typeof value !== "string" || !PLACEHOLDER_VALUE_REGEX.test(value)) {
        reasons.push(`payload.envPlaceholders.${key} must use placeholder syntax`);
        continue;
      }
      cleanEnv[key] = value;
    }
    if (Object.keys(cleanEnv).length > 0) {
      clean.envPlaceholders = cleanEnv;
    }
  }

  if (
    typeof raw.headerPlaceholders === "object" &&
    raw.headerPlaceholders !== null &&
    !Array.isArray(raw.headerPlaceholders)
  ) {
    const cleanHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      raw.headerPlaceholders as Record<string, unknown>,
    )) {
      if (typeof value !== "string") {
        reasons.push(`payload.headerPlaceholders.${key} must be a string`);
        continue;
      }
      scanners.scanText(value, `payload.headerPlaceholders.${key}`, reasons);
      const isPublic = SAFE_PUBLIC_MCP_HEADERS.has(key.trim().toLowerCase());
      if (!isPublic && !PLACEHOLDER_VALUE_REGEX.test(value)) {
        reasons.push(
          `payload.headerPlaceholders.${key} must use placeholder syntax for non-allowlisted header`,
        );
        continue;
      }
      cleanHeaders[key] = value;
    }
    if (Object.keys(cleanHeaders).length > 0) {
      clean.headerPlaceholders = cleanHeaders;
    }
  }

  return clean;
}

/**
 * 按资产类型严格白名单重建干净的社区分享载荷，杜绝任意未声明字段注入 D1。
 *
 * @param kind - 目标资产类型
 * @param rawPayload - 客户端提交的原始载荷对象
 * @param tags - 已校验的标签数组
 * @param scanners - 安全扫描回调集合
 * @param reasons - 阻断原因收集数组
 * @returns 白名单重建后的载荷对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function reconstructWhitelistedPayload(
  kind: CommunityShareEdgeKind,
  rawPayload: Record<string, unknown>,
  tags: string[],
  scanners: PayloadWhitelistScanners,
  reasons: string[],
): Record<string, unknown> {
  if (kind === "prompt") {
    return buildPromptPayload(rawPayload, tags, scanners, reasons);
  }
  if (kind === "rule") {
    return buildRulePayload(rawPayload, tags, scanners, reasons);
  }
  return buildMcpPayload(rawPayload, tags, scanners, reasons);
}
