import { parseTomlDottedKeySegment } from "./mcp-toml-sections";

type McpTomlRedactionOptions = {
  redactedValue: string;
  isReference: (value: string) => boolean;
};

const PURE_MCP_ENV_REFERENCE_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const STRICT_MCP_ENV_REFERENCE_PATTERN =
  /^(?:Bearer\s+)?(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * 严格判断去首尾空白后的整值是否为纯环境变量占位引用（支持 `${VAR}`、`${env:VAR}`、`$VAR`、`$env:VAR`
 * 及纯 `Bearer ${VAR}`/`Bearer $VAR`）；凡混拼任意字面量字符（如 `${PREFIX}_sk_secret`、`sk_live_${ENV}`）
 * 或带默认值回退均返回 `false`，交由脱敏流程完整打码。
 *
 * @param value - 待校验配置值
 * @returns 整值是否为纯环境变量引用
 * @throws {never} 本函数不主动抛出异常
 */
export function isStrictMcpEnvReference(value: string): boolean {
  return STRICT_MCP_ENV_REFERENCE_PATTERN.test(value.trim());
}
const SECRET_MAP_KEYS = new Set([
  "env",
  "environment",
  "headers",
  "http_headers",
]);

/**
 * 判断配置键名是否属于常见敏感凭据字段（覆盖 `api_key`、`apiKey`、`token`、
 * `access_token`、`refresh_token`、`secret`、`client_secret`、`password`、
 * `authorization`、`credential`、`private_key`、`cookie` 等，不误伤 `max_tokens`、`bearer_token_env_var`）。
 *
 * @param key - 原始配置键名
 * @returns 是否需要对其明文值执行脱敏
 * @throws {never} 本函数不主动抛出异常
 */
export function isSensitiveMcpCredentialKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  if (
    normalized === "api_key" ||
    normalized === "apikey" ||
    normalized.endsWith("_api_key") ||
    normalized.endsWith("_apikey")
  ) {
    return true;
  }
  if (normalized === "token" || normalized.endsWith("_token")) {
    return true;
  }
  if (
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("authorization") ||
    normalized.includes("credential")
  ) {
    return true;
  }
  if (
    normalized === "private_key" ||
    normalized.endsWith("_private_key") ||
    normalized === "signing_key" ||
    normalized.endsWith("_signing_key") ||
    normalized === "encryption_key" ||
    normalized.endsWith("_encryption_key") ||
    normalized === "cookie"
  ) {
    return true;
  }
  return false;
}

/**
 * 对 `envRefs`/`headerRefs` 执行严格脱敏：仅放行纯 `${VAR}` 占位引用，
 * 混合引用与明文字面量统一替换为脱敏占位串，防止序列化回传泄露。
 *
 * @param value - 原始引用映射表
 * @param redactedValue - 脱敏占位值
 * @returns 脱敏后的引用映射表或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function redactMcpReferenceMapValues(
  value: Record<string, string> | undefined,
  redactedValue: string,
): Record<string, string> | undefined {
  if (!value || Object.keys(value).length === 0) {
    return undefined;
  }
  const redacted: Record<string, string> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (PURE_MCP_ENV_REFERENCE_PATTERN.test(entryValue.trim())) {
      redacted[key] = entryValue;
    } else {
      redacted[key] = redactedValue;
    }
  }
  return redacted;
}

/**
 * 递归脱敏 JSON 目标配置中的 `env`/`environment`/`headers`/`http_headers` 映射
 * 及任意层级敏感凭据键（`api_key`/`apiKey`/`token`/`secret`/`password` 等）。
 *
 * @param value - 解析后的 JSON 值
 * @param redactedValue - 脱敏占位串
 * @param isReference - 判断字符串是否为可保留的环境变量引用
 * @param insideSecretMap - 当前是否位于敏感键值映射内
 * @returns 脱敏后的 JSON 值
 * @throws {never} 本函数不主动抛出异常
 */
export function redactMcpJsonValue(
  value: unknown,
  redactedValue: string,
  isReference: (candidate: string) => boolean,
  insideSecretMap = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (insideSecretMap && typeof item === "string") {
        if (isReference(item)) {
          return item;
        }
        return redactedValue;
      }
      return redactMcpJsonValue(item, redactedValue, isReference, insideSecretMap);
    });
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const record = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const isMapKey = SECRET_MAP_KEYS.has(key);
    const isSensitive = insideSecretMap || isMapKey || isSensitiveMcpCredentialKey(key);
    if (isMapKey) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const redactedMap: Record<string, unknown> = {};
        for (const [entryKey, entryVal] of Object.entries(
          entry as Record<string, unknown>,
        )) {
          if (typeof entryVal === "string" && isReference(entryVal)) {
            redactedMap[entryKey] = entryVal;
          } else {
            redactedMap[entryKey] = redactedValue;
          }
        }
        output[key] = redactedMap;
      } else {
        output[key] = entry;
      }
      continue;
    }

    if (isSensitive) {
      if (typeof entry === "string") {
        if (isReference(entry)) {
          output[key] = entry;
        } else {
          output[key] = redactedValue;
        }
        continue;
      }
      if (entry && typeof entry === "object") {
        output[key] = redactMcpJsonValue(entry, redactedValue, isReference, true);
        continue;
      }
      if (typeof entry === "number" || typeof entry === "boolean") {
        output[key] = redactedValue;
        continue;
      }
      output[key] = entry;
      continue;
    }

    output[key] = redactMcpJsonValue(entry, redactedValue, isReference, false);
  }
  return output;
}

/**
 * 对 TOML 目标配置执行凭据脱敏，同时保留环境变量占位引用与非敏感配置（含多行字符串与注释）：
 * - 脱敏 `env`/`headers`/`http_headers` 内联表及对应子表中的所有明文值；
 * - 脱敏整份文档任意表（含 `[model.*]` 等旁项模型配置）中的 `api_key`/`apiKey`/`token`/`secret`/`password` 等敏感键明文值。
 *
 * @param content - 原始 TOML 配置文本
 * @param options - 脱敏选项
 * @returns 脱敏后的 TOML 配置文本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactMcpTomlConfigContent(
  content: string,
  options: McpTomlRedactionOptions,
): string {
  let output = "";
  let cursor = 0;
  let atStatementStart = true;
  let inSecretSection = false;

  while (cursor < content.length) {
    const char = content[cursor];

    if (char === " " || char === "\t") {
      output += char;
      cursor += 1;
      continue;
    }

    if (char === "\r" || char === "\n") {
      output += char;
      cursor += 1;
      atStatementStart = true;
      continue;
    }

    if (char === "#") {
      const newlineIndex = findLineEnd(content, cursor);
      output += content.slice(cursor, newlineIndex);
      cursor = newlineIndex;
      continue;
    }

    if (atStatementStart && char === "[") {
      const header = readTomlTableHeaderToken(content, cursor);
      if (header) {
        output += content.slice(cursor, header.endIndex);
        inSecretSection = header.isSecretSection;
        cursor = header.endIndex;
        atStatementStart = false;
        continue;
      }
    }

    if (atStatementStart) {
      const assignment = readTomlAssignmentHeader(content, cursor);
      if (assignment) {
        output += content.slice(cursor, assignment.valueStart);
        const isMapContainer = SECRET_MAP_KEYS.has(assignment.lastKey);
        const isSensitiveKey =
          inSecretSection || isSensitiveMcpCredentialKey(assignment.lastKey);
        const redactedValue = redactTomlValueAt(
          content,
          assignment.valueStart,
          options,
          isMapContainer,
          isSensitiveKey,
        );
        output += redactedValue.text;
        cursor = redactedValue.endIndex;
        atStatementStart = false;
        continue;
      }
    }

    const stringToken = readTomlStringToken(content, cursor);
    if (stringToken) {
      output += content.slice(cursor, stringToken.endIndex);
      cursor = stringToken.endIndex;
      atStatementStart = false;
      continue;
    }

    const inlineMapMatch = matchInlineSecretMapAt(content, cursor);
    if (inlineMapMatch) {
      const closeBrace = findTomlClosingDelimiter(
        content,
        inlineMapMatch.openBrace,
        "{",
        "}",
      );
      if (closeBrace !== -1) {
        output += content.slice(cursor, inlineMapMatch.openBrace + 1);
        output += redactMcpTomlInlineTableBody(
          content.slice(inlineMapMatch.openBrace + 1, closeBrace),
          options,
          true,
        );
        output += "}";
        cursor = closeBrace + 1;
        atStatementStart = false;
        continue;
      }
    }

    output += char;
    cursor += 1;
    atStatementStart = false;
  }

  return output;
}

function findLineEnd(content: string, start: number): number {
  for (let index = start; index < content.length; index += 1) {
    if (content[index] === "\n" || content[index] === "\r") {
      return index;
    }
  }
  return content.length;
}

function skipHorizontalWhitespace(content: string, start: number): number {
  let index = start;
  while (
    index < content.length &&
    (content[index] === " " || content[index] === "\t")
  ) {
    index += 1;
  }
  return index;
}

function readTomlKeyPath(
  content: string,
  start: number,
): { lastKey: string; endIndex: number } | null {
  let cursor = start;
  let lastKey: string | null = null;

  while (cursor < content.length) {
    const segment = parseTomlDottedKeySegment(content.slice(cursor));
    if (!segment) {
      return null;
    }
    lastKey = segment.value;
    cursor += segment.endIndex;
    const afterSegment = skipHorizontalWhitespace(content, cursor);
    if (content[afterSegment] === ".") {
      cursor = skipHorizontalWhitespace(content, afterSegment + 1);
      continue;
    }
    break;
  }

  if (lastKey === null) {
    return null;
  }
  return { lastKey, endIndex: cursor };
}

function readTomlTableHeaderToken(
  content: string,
  start: number,
): { endIndex: number; isSecretSection: boolean } | null {
  const isArrayTable = content.startsWith("[[", start);
  let cursor = start + 1;
  if (isArrayTable) {
    cursor = start + 2;
  }
  cursor = skipHorizontalWhitespace(content, cursor);
  const keyPath = readTomlKeyPath(content, cursor);
  if (!keyPath) {
    return null;
  }
  let closeCursor = skipHorizontalWhitespace(content, keyPath.endIndex);
  if (isArrayTable) {
    if (!content.startsWith("]]", closeCursor)) {
      return null;
    }
    closeCursor += 2;
  } else {
    if (content[closeCursor] !== "]") {
      return null;
    }
    closeCursor += 1;
  }
  const isSecretSection =
    SECRET_MAP_KEYS.has(keyPath.lastKey) ||
    isSensitiveMcpCredentialKey(keyPath.lastKey);
  return { endIndex: closeCursor, isSecretSection };
}

function readTomlAssignmentHeader(
  content: string,
  start: number,
): { lastKey: string; valueStart: number } | null {
  const keyPath = readTomlKeyPath(content, start);
  if (!keyPath) {
    return null;
  }
  const eqIndex = skipHorizontalWhitespace(content, keyPath.endIndex);
  if (content[eqIndex] !== "=") {
    return null;
  }
  const valueStart = skipHorizontalWhitespace(content, eqIndex + 1);
  return { lastKey: keyPath.lastKey, valueStart };
}

function matchInlineSecretMapAt(
  content: string,
  start: number,
): { openBrace: number } | null {
  if (
    start > 0 &&
    /[A-Za-z0-9_-]/.test(content[start - 1]) &&
    !(start >= 2 && content[start - 2] === "\\" && content[start - 1] === "n")
  ) {
    return null;
  }
  const slice = content.slice(start);
  const match = /^(?:env|environment|headers|http_headers)\s*=\s*\{/.exec(
    slice,
  );
  if (!match) {
    return null;
  }
  return { openBrace: start + match[0].length - 1 };
}

function redactTomlValueAt(
  content: string,
  start: number,
  options: McpTomlRedactionOptions,
  isMapContainer: boolean,
  isSensitiveKey: boolean,
): { text: string; endIndex: number } {
  if (start >= content.length) {
    return { text: "", endIndex: start };
  }

  const firstChar = content[start];
  if (firstChar === "{") {
    const closeBrace = findTomlClosingDelimiter(content, start, "{", "}");
    if (closeBrace !== -1) {
      const inner = content.slice(start + 1, closeBrace);
      const redactedInner = redactMcpTomlInlineTableBody(
        inner,
        options,
        isMapContainer || isSensitiveKey,
      );
      return { text: `{${redactedInner}}`, endIndex: closeBrace + 1 };
    }
  }

  const stringToken = readTomlStringToken(content, start);
  if (stringToken) {
    if (isSensitiveKey && !options.isReference(stringToken.decodedValue)) {
      return {
        text: JSON.stringify(options.redactedValue),
        endIndex: stringToken.endIndex,
      };
    }
    return {
      text: content.slice(start, stringToken.endIndex),
      endIndex: stringToken.endIndex,
    };
  }

  if (firstChar === "[") {
    const closeBracket = findTomlClosingDelimiter(content, start, "[", "]");
    if (closeBracket !== -1) {
      if (!isSensitiveKey) {
        return {
          text: content.slice(start, closeBracket + 1),
          endIndex: closeBracket + 1,
        };
      }
      const inner = content.slice(start + 1, closeBracket);
      return {
        text: `[${redactMcpTomlArrayBody(inner, options)}]`,
        endIndex: closeBracket + 1,
      };
    }
  }

  let endIndex = start;
  while (
    endIndex < content.length &&
    content[endIndex] !== "\n" &&
    content[endIndex] !== "\r" &&
    content[endIndex] !== "#"
  ) {
    endIndex += 1;
  }
  const rawSegment = content.slice(start, endIndex);
  const trimmedValue = rawSegment.trimEnd();
  const trailingWhitespace = rawSegment.slice(trimmedValue.length);
  if (
    isSensitiveKey &&
    trimmedValue.length > 0 &&
    !options.isReference(trimmedValue)
  ) {
    return {
      text: `${JSON.stringify(options.redactedValue)}${trailingWhitespace}`,
      endIndex,
    };
  }
  return { text: rawSegment, endIndex };
}

function readTomlStringToken(
  content: string,
  start: number,
): { endIndex: number; decodedValue: string } | null {
  if (content.startsWith('"""', start)) {
    let index = start + 3;
    while (index < content.length) {
      if (content[index] === "\\") {
        index += 2;
        continue;
      }
      if (content.startsWith('"""', index)) {
        let quoteRun = 3;
        while (quoteRun < 5 && content[index + quoteRun] === '"') {
          quoteRun += 1;
        }
        const rawInner = content.slice(start + 3, index + (quoteRun - 3));
        return { endIndex: index + quoteRun, decodedValue: rawInner };
      }
      index += 1;
    }
    return null;
  }

  if (content.startsWith("'''", start)) {
    let index = start + 3;
    while (index < content.length) {
      if (content.startsWith("'''", index)) {
        let quoteRun = 3;
        while (quoteRun < 5 && content[index + quoteRun] === "'") {
          quoteRun += 1;
        }
        const rawInner = content.slice(start + 3, index + (quoteRun - 3));
        return { endIndex: index + quoteRun, decodedValue: rawInner };
      }
      index += 1;
    }
    return null;
  }

  if (content[start] === '"') {
    let index = start + 1;
    while (index < content.length) {
      const char = content[index];
      if (char === "\n" || char === "\r") {
        return null;
      }
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === '"') {
        const rawLiteral = content.slice(start, index + 1);
        const parsed = parseMcpTomlString(rawLiteral);
        let decodedValue = content.slice(start + 1, index);
        if (parsed !== undefined) {
          decodedValue = parsed;
        }
        return { endIndex: index + 1, decodedValue };
      }
      index += 1;
    }
    return null;
  }

  if (content[start] === "'") {
    let index = start + 1;
    while (index < content.length) {
      const char = content[index];
      if (char === "\n" || char === "\r") {
        return null;
      }
      if (char === "'") {
        return {
          endIndex: index + 1,
          decodedValue: content.slice(start + 1, index),
        };
      }
      index += 1;
    }
    return null;
  }

  return null;
}

function findTomlClosingDelimiter(
  content: string,
  openIndex: number,
  openChar: "{" | "[",
  closeChar: "}" | "]",
): number {
  let depth = 0;
  let index = openIndex;

  while (index < content.length) {
    const stringToken = readTomlStringToken(content, index);
    if (stringToken) {
      index = stringToken.endIndex;
      continue;
    }
    const char = content[index];
    if (char === "#") {
      index = findLineEnd(content, index);
      continue;
    }
    if (char === openChar) {
      depth += 1;
    } else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
    index += 1;
  }

  return -1;
}

function redactMcpTomlArrayBody(
  body: string,
  options: McpTomlRedactionOptions,
): string {
  let output = "";
  let cursor = 0;

  while (cursor < body.length) {
    if (body[cursor] === "#") {
      const lineEnd = findLineEnd(body, cursor);
      output += body.slice(cursor, lineEnd);
      cursor = lineEnd;
      continue;
    }
    const stringToken = readTomlStringToken(body, cursor);
    if (stringToken) {
      if (options.isReference(stringToken.decodedValue)) {
        output += body.slice(cursor, stringToken.endIndex);
      } else {
        output += JSON.stringify(options.redactedValue);
      }
      cursor = stringToken.endIndex;
      continue;
    }
    output += body[cursor];
    cursor += 1;
  }

  return output;
}

function redactMcpTomlInlineTableBody(
  body: string,
  options: McpTomlRedactionOptions,
  redactAllValues: boolean,
): string {
  return splitTomlInlineEntries(body)
    .map((entry) => {
      const separatorIndex = findTomlAssignmentSeparator(entry);
      if (separatorIndex === -1) {
        return entry;
      }
      const keyPart = entry.slice(0, separatorIndex).trim();
      const keyPath = readTomlKeyPath(keyPart, 0);
      let lastKey = keyPart;
      if (keyPath) {
        lastKey = keyPath.lastKey;
      }
      const isNestedMapKey = SECRET_MAP_KEYS.has(lastKey);
      const shouldRedact =
        redactAllValues ||
        isNestedMapKey ||
        isSensitiveMcpCredentialKey(lastKey);
      const rawValue = entry.slice(separatorIndex + 1).trim();
      if (!rawValue) {
        return entry;
      }
      const valueOffset = entry.indexOf(rawValue, separatorIndex + 1);
      const valueSuffix = entry.slice(valueOffset + rawValue.length);
      if (rawValue.startsWith("{") && rawValue.endsWith("}")) {
        const inner = rawValue.slice(1, -1);
        const redactedInner = redactMcpTomlInlineTableBody(
          inner,
          options,
          shouldRedact,
        );
        return `${entry.slice(0, valueOffset)}{${redactedInner}}${valueSuffix}`;
      }
      if (!shouldRedact) {
        return entry;
      }
      const parsedValue = parseMcpTomlString(rawValue);
      let value = rawValue;
      if (parsedValue !== undefined) {
        value = parsedValue;
      }
      if (options.isReference(value)) {
        return entry;
      }
      return `${entry.slice(0, valueOffset)}${JSON.stringify(options.redactedValue)}${valueSuffix}`;
    })
    .join(",");
}

function splitTomlInlineEntries(body: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let index = 0;

  while (index < body.length) {
    const stringToken = readTomlStringToken(body, index);
    if (stringToken) {
      index = stringToken.endIndex;
      continue;
    }
    const char = body[index];
    if (char === "{") {
      braceDepth += 1;
    } else if (char === "}") {
      braceDepth -= 1;
    } else if (char === "[") {
      bracketDepth += 1;
    } else if (char === "]") {
      bracketDepth -= 1;
    } else if (char === "," && braceDepth === 0 && bracketDepth === 0) {
      entries.push(body.slice(start, index));
      start = index + 1;
    }
    index += 1;
  }

  entries.push(body.slice(start));
  return entries;
}

function findTomlAssignmentSeparator(entry: string): number {
  let index = 0;
  while (index < entry.length) {
    const stringToken = readTomlStringToken(entry, index);
    if (stringToken) {
      index = stringToken.endIndex;
      continue;
    }
    if (entry[index] === "=") {
      return index;
    }
    index += 1;
  }
  return -1;
}

function parseMcpTomlString(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === "string") {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
