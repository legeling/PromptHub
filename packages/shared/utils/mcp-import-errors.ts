/**
 * MCP 配置粘贴或文件导入解析失败的结构化错误码常量。
 * 错误消息内嵌 `[<CODE>]` 前缀，确保跨越 Electron IPC 序列化后渲染层仍能准确还原并映射为多语言文案。
 */
export const MCP_IMPORT_ERROR_CODES = {
  INVALID_JSON: "MCP_IMPORT_INVALID_JSON",
  INVALID_TOML: "MCP_IMPORT_INVALID_TOML",
  INVALID_YAML: "MCP_IMPORT_INVALID_YAML",
  UNRECOGNIZED_FORMAT: "MCP_IMPORT_UNRECOGNIZED_FORMAT",
} as const;

/** MCP 导入解析失败的结构化错误码联合类型。 */
export type McpImportParseErrorCode =
  (typeof MCP_IMPORT_ERROR_CODES)[keyof typeof MCP_IMPORT_ERROR_CODES];

/** 当所有解析器均失败时，按语法特征推断出的最可能配置格式。 */
export type McpImportLikelyFormat = "json" | "toml" | "yaml" | "unknown";

const MCP_IMPORT_ERROR_CODE_SET: ReadonlySet<string> = new Set(
  Object.values(MCP_IMPORT_ERROR_CODES),
);

const MCP_IMPORT_ERROR_TAG_PATTERN = /\[(MCP_IMPORT_[A-Z_]+)\]/;

const FALLBACK_ERROR_MESSAGES: Record<McpImportParseErrorCode, string> = {
  [MCP_IMPORT_ERROR_CODES.INVALID_JSON]:
    "Invalid JSON format. Check brackets, quotes, and commas, then try again.",
  [MCP_IMPORT_ERROR_CODES.INVALID_TOML]:
    "Invalid TOML format. Check section headers, quotes, and key-value syntax, then try again.",
  [MCP_IMPORT_ERROR_CODES.INVALID_YAML]:
    "Invalid YAML format. Check indentation, colons, and brackets, then try again.",
  [MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT]:
    "Unrecognized MCP config format. Paste valid MCP JSON/JSONC, Codex TOML, or Goose/Hermes YAML.",
};

const TOML_MCP_HEADER_START_PATTERN = /^[ \t]*\[{1,2}\s*mcp_servers\b/i;
const TOML_SECTION_HEADER_PATTERN =
  /^[ \t]*\[{1,2}\s*[A-Za-z0-9_."' -]+(?:\s*\.\s*[A-Za-z0-9_."' -]+)*\s*\]{1,2}\s*(?:#.*)?$/;
const TOML_ASSIGNMENT_LINE_PATTERN =
  /^[ \t]*(?:[A-Za-z0-9_.-]+|"[^"\r\n]+"|'[^'\r\n]+')\s*=/;
const YAML_MCP_ROOT_LINE_PATTERN =
  /^[ \t]*(?:extensions|mcp_servers)\s*:(?:\s|$)/;
const JSON_KEY_COLON_PATTERN = /"[^"\r\n]+"\s*:/;
const UTF8_BOM_CHAR = "\uFEFF";

/**
 * 生成带有跨进程 `[<CODE>]` 标签的 MCP 导入解析错误消息文本，避免向用户裸露底层解析器原始英文堆栈。
 *
 * @param code - 结构化解析错误码
 * @returns 带结构化标签且面向用户的默认英文兜底消息
 * @throws {never} 本函数仅拼接错误消息，不主动抛出异常
 */
export function formatMcpImportParseErrorText(
  code: McpImportParseErrorCode,
): string {
  const fallbackMessage = FALLBACK_ERROR_MESSAGES[code];
  return `[${code}] ${fallbackMessage}`;
}

/**
 * 判断字符串是否属于已知的 MCP 导入解析结构化错误码。
 *
 * @param value - 待校验的错误码候选值
 * @returns 命中已知错误码时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isMcpImportParseErrorCode(
  value: unknown,
): value is McpImportParseErrorCode {
  return typeof value === "string" && MCP_IMPORT_ERROR_CODE_SET.has(value);
}

/**
 * 从普通错误消息文本中提取 `[MCP_IMPORT_*]` 结构化标签。
 *
 * @param message - 错误消息文本
 * @returns 命中已知错误码时返回对应枚举，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function extractCodeFromMessage(
  message: string,
): McpImportParseErrorCode | null {
  const match = MCP_IMPORT_ERROR_TAG_PATTERN.exec(message);
  if (match === null) {
    return null;
  }
  const candidate = match[1];
  if (isMcpImportParseErrorCode(candidate)) {
    return candidate;
  }
  return null;
}

/**
 * 从同进程 `McpConfigError` 或跨 Electron IPC 序列化后的异常对象中解析 MCP 导入错误码。
 *
 * @param error - 捕获到的异常对象或错误字符串
 * @returns 识别成功返回结构化错误码，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseMcpImportParseErrorCode(
  error: unknown,
): McpImportParseErrorCode | null {
  if (typeof error === "string") {
    return extractCodeFromMessage(error);
  }
  if (error === null || typeof error !== "object") {
    return null;
  }
  const candidate = error as {
    code?: unknown;
    message?: unknown;
  };
  if (isMcpImportParseErrorCode(candidate.code)) {
    return candidate.code;
  }
  if (typeof candidate.message === "string") {
    return extractCodeFromMessage(candidate.message);
  }
  return null;
}

/**
 * 跳过文本开头的空白与 JSONC 注释（`//` 单行注释与 `/* ... *\/` 块注释）。
 * 若块注释未闭合，标记 `hasUnclosedBlockComment: true` 以便归类为损坏 JSONC。
 *
 * @param text - 已移除前导 BOM 的原始文本
 * @returns 去除前导注释后的剩余文本及未闭合块注释标记
 * @throws {never} 本函数不主动抛出异常
 */
function skipLeadingJsoncTrivia(text: string): {
  rest: string;
  hasUnclosedBlockComment: boolean;
} {
  let cursor = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      cursor += 1;
      continue;
    }
    const next = text[cursor + 1];
    if (ch === "/" && next === "/") {
      cursor += 2;
      while (cursor < text.length && text[cursor] !== "\n") {
        cursor += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const closeIndex = text.indexOf("*/", cursor + 2);
      if (closeIndex === -1) {
        return {
          rest: "",
          hasUnclosedBlockComment: true,
        };
      }
      cursor = closeIndex + 2;
      continue;
    }
    break;
  }
  return {
    rest: text.slice(cursor),
    hasUnclosedBlockComment: false,
  };
}

/**
 * 检查非注释文本行中是否存在明确的 Codex `[mcp_servers...]` TOML 分段头。
 *
 * @param lines - 按行拆分后的配置文本
 * @returns 命中 Codex TOML 分段头时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasTomlMcpHeaderSignal(lines: string[]): boolean {
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length === 0 || trimmedLine.startsWith("#")) {
      continue;
    }
    if (TOML_MCP_HEADER_START_PATTERN.test(trimmedLine)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查非注释文本行中是否存在 TOML 分段标题语法信号（如 `[section]`、`[[items]]`）。
 *
 * @param lines - 按行拆分后的配置文本
 * @returns 含 TOML 分段标题时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasTomlSectionHeaderSignal(lines: string[]): boolean {
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length === 0 || trimmedLine.startsWith("#")) {
      continue;
    }
    if (TOML_SECTION_HEADER_PATTERN.test(trimmedLine)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查非注释文本行中是否存在通用 TOML `key = value` 赋值语法信号。
 *
 * @param lines - 按行拆分后的配置文本
 * @returns 含 TOML 键值赋值行时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasTomlAssignmentSignal(lines: string[]): boolean {
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length === 0 || trimmedLine.startsWith("#")) {
      continue;
    }
    if (TOML_ASSIGNMENT_LINE_PATTERN.test(trimmedLine)) {
      return true;
    }
  }
  return false;
}

/**
 * 检查非注释文本行中是否存在 Goose / Hermes YAML MCP 顶层键（`extensions:` 或 `mcp_servers:`）。
 *
 * @param lines - 按行拆分后的配置文本
 * @returns 含 YAML MCP 顶层键时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasYamlMcpRootSignal(lines: string[]): boolean {
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.length === 0 || trimmedLine.startsWith("#")) {
      continue;
    }
    if (YAML_MCP_ROOT_LINE_PATTERN.test(rawLine)) {
      return true;
    }
  }
  return false;
}

/**
 * 当粘贴内容无法通过 JSON/JSONC、Codex TOML 与 YAML MCP 解析时，
 * 按语法特征判断用户最可能意图的格式，避免把坏 JSON 误报为 TOML 或 YAML 报错；
 * 明确的 YAML 顶层根键（`extensions:` / `mcp_servers:`）优先于通用 `K=V` TOML 启发式，
 * 防止 Goose/Hermes YAML 多行说明内含 `RETRIES=3` 时被误判为 TOML。
 *
 * @param content - 用户粘贴的原始配置文本
 * @returns 推断出的格式类别：`json`、`toml`、`yaml` 或 `unknown`
 * @throws {never} 本函数不主动抛出异常
 */
export function detectLikelyMcpImportFormat(
  content: string,
): McpImportLikelyFormat {
  let body = content;
  if (body.startsWith(UTF8_BOM_CHAR)) {
    body = body.slice(1);
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return "unknown";
  }

  const trivia = skipLeadingJsoncTrivia(trimmed);
  if (trivia.hasUnclosedBlockComment) {
    return "json";
  }

  const leading = trivia.rest;
  if (leading.startsWith("{") || leading.startsWith("}")) {
    return "json";
  }

  const lines = trimmed.split(/\r?\n/);
  const hasTomlMcpHeader = hasTomlMcpHeaderSignal(lines);
  const hasTomlSectionHeader = hasTomlSectionHeaderSignal(lines);
  const hasTomlAssignment = hasTomlAssignmentSignal(lines);

  if (leading.startsWith("[")) {
    if (hasTomlMcpHeader || hasTomlSectionHeader || hasTomlAssignment) {
      return "toml";
    }
    const afterBracket = leading.slice(1).trimStart();
    if (
      afterBracket.startsWith("{") ||
      afterBracket.startsWith("]") ||
      afterBracket.startsWith('"') ||
      JSON_KEY_COLON_PATTERN.test(leading)
    ) {
      return "json";
    }
    return "toml";
  }

  if (hasTomlMcpHeader) {
    return "toml";
  }

  if (hasYamlMcpRootSignal(lines)) {
    return "yaml";
  }

  if (hasTomlSectionHeader || hasTomlAssignment) {
    return "toml";
  }

  if (JSON_KEY_COLON_PATTERN.test(leading)) {
    return "json";
  }

  return "unknown";
}
