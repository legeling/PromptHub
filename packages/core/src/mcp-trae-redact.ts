import {
  applyEdits,
  parseTree,
  type Edit,
  type Node as JsonNode,
  type ParseError,
} from "jsonc-parser";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";

import {
  isPureMcpEnvReference,
  isSensitiveYamlCredentialKey,
  redactSecretStringValue,
} from "./mcp-yaml-redact";
import { splitLeadingUtf8Bom } from "./mcp-target-projection";

const EXTRA_SENSITIVE_PARAM_KEYS = new Set([
  "key",
  "auth",
  "bearer",
  "sig",
  "signature",
  "jwt",
  "pat",
  "pwd",
  "pass",
  "session",
  "session_id",
  "sessionid",
]);

const HEADER_FLAG_NAMES = new Set(["h", "header", "headers"]);
const ENV_FLAG_NAMES = new Set(["e", "env"]);
const URL_AUTHORITY_USERINFO_PATTERN =
  /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#@]+)@/;
const INLINE_KEY_VALUE_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/;
const FLAG_ONLY_PATTERN = /^--?([A-Za-z][A-Za-z0-9_-]*)$/;
const FLAG_WITH_VALUE_PATTERN = /^(--?[A-Za-z][A-Za-z0-9_-]*)=(.*)$/;

/**
 * 规范化参数名或命令行 flag 名称以便匹配敏感凭据关键字。
 *
 * @param rawName - 原始键名或 flag 名称
 * @returns 规范化的小写下划线名称
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeCredentialName(rawName: string): string {
  return rawName
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
}

/**
 * 判断 URL query 参数名或命令行 flag 名称是否属于敏感凭据标识。
 *
 * @param rawName - 参数名或 flag 名称
 * @returns 是否应视为敏感凭据键
 * @throws {never} 本函数不主动抛出异常
 */
function isSensitiveParamOrFlagName(rawName: string): boolean {
  if (isSensitiveYamlCredentialKey(rawName)) {
    return true;
  }
  const normalized = normalizeCredentialName(rawName);
  if (EXTRA_SENSITIVE_PARAM_KEYS.has(normalized)) {
    return true;
  }
  if (normalized.endsWith("_key") || normalized.endsWith("_auth")) {
    return true;
  }
  return false;
}

/**
 * 安全解码 URL 参数片段，解码失败时回退原文本。
 *
 * @param segment - URL 编码片段
 * @returns 解码后的字符串
 * @throws {never} 本函数不主动抛出异常
 */
function safeDecodeUriSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * 对 query 或 hash 片段中的敏感键值对执行脱敏，保留纯 `${VAR}` 占位引用。
 *
 * @param segment - query 或 hash 原始片段（不含 `?` 或 `#`）
 * @returns 脱敏后的片段
 * @throws {never} 本函数不主动抛出异常
 */
function redactQueryLikeSegment(segment: string): string {
  if (segment.length === 0) {
    return segment;
  }
  const pairs = segment.split("&");
  const nextPairs: string[] = [];
  for (const pair of pairs) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex <= 0) {
      nextPairs.push(pair);
      continue;
    }
    const rawKey = pair.slice(0, eqIndex);
    const rawValue = pair.slice(eqIndex + 1);
    const decodedKey = safeDecodeUriSegment(rawKey);
    const decodedValue = safeDecodeUriSegment(rawValue);
    if (
      isSensitiveParamOrFlagName(decodedKey) &&
      !isPureMcpEnvReference(decodedValue)
    ) {
      nextPairs.push(`${rawKey}=${MCP_REDACTED_VALUE}`);
      continue;
    }
    nextPairs.push(pair);
  }
  return nextPairs.join("&");
}

/**
 * 对含明文凭据特征的 URL（如 `user:pass@` 用户信息、token/key query 或 hash 参数）执行脱敏，
 * 保留纯 `${VAR}` 占位引用与非敏感路径参数。
 *
 * @param url - 原始 URL 文本
 * @returns 脱敏后的 URL 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactSensitiveTraeUrl(url: string): string {
  if (isPureMcpEnvReference(url)) {
    return url;
  }
  let sanitized = url;
  const userinfoMatch = URL_AUTHORITY_USERINFO_PATTERN.exec(sanitized);
  if (userinfoMatch) {
    const schemePrefix = userinfoMatch[1];
    const userinfo = userinfoMatch[2];
    if (!isPureMcpEnvReference(userinfo)) {
      sanitized = `${schemePrefix}${MCP_REDACTED_VALUE}@${sanitized.slice(userinfoMatch[0].length)}`;
    }
  }

  let hashPart = "";
  let beforeHash = sanitized;
  const hashIndex = sanitized.indexOf("#");
  if (hashIndex >= 0) {
    beforeHash = sanitized.slice(0, hashIndex);
    hashPart = sanitized.slice(hashIndex + 1);
  }

  let queryPart = "";
  let basePart = beforeHash;
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex >= 0) {
    basePart = beforeHash.slice(0, queryIndex);
    queryPart = beforeHash.slice(queryIndex + 1);
  }

  let output = basePart;
  if (queryIndex >= 0) {
    output = `${output}?${redactQueryLikeSegment(queryPart)}`;
  }
  if (hashIndex >= 0) {
    output = `${output}#${redactQueryLikeSegment(hashPart)}`;
  }
  return output;
}

/**
 * 对命令行 `--header` / `-H` 携带的请求头值执行脱敏，保留纯 `${VAR}` 占位引用。
 *
 * @param headerArg - 形如 `Authorization: Bearer raw` 的参数值
 * @returns 脱敏后的请求头参数值
 * @throws {never} 本函数不主动抛出异常
 */
function redactHeaderArgValue(headerArg: string): string {
  const colonIndex = headerArg.indexOf(":");
  if (colonIndex <= 0) {
    return redactSecretStringValue(headerArg, true);
  }
  const headerName = headerArg.slice(0, colonIndex).trim();
  const headerValue = headerArg.slice(colonIndex + 1).trim();
  if (isPureMcpEnvReference(headerValue)) {
    return headerArg;
  }
  return `${headerName}: ${MCP_REDACTED_VALUE}`;
}

/**
 * 对命令行 `--env` / `-e` 携带的 `KEY=VALUE` 参数执行脱敏，保留纯 `${VAR}` 占位引用。
 *
 * @param envArg - 形如 `API_KEY=raw` 的参数值
 * @returns 脱敏后的环境变量参数值
 * @throws {never} 本函数不主动抛出异常
 */
function redactEnvArgValue(envArg: string): string {
  const eqIndex = envArg.indexOf("=");
  if (eqIndex <= 0) {
    return envArg;
  }
  const envKey = envArg.slice(0, eqIndex);
  const envValue = envArg.slice(eqIndex + 1);
  if (isPureMcpEnvReference(envValue)) {
    return envArg;
  }
  return `${envKey}=${MCP_REDACTED_VALUE}`;
}

/**
 * 对单个独立命令行参数（含内联 `=` flag、敏感 `KEY=VALUE` 或带凭据 URL）执行脱敏。
 *
 * @param arg - 单个命令行参数
 * @returns 脱敏后的参数值
 * @throws {never} 本函数不主动抛出异常
 */
function redactSingleArgValue(arg: string): string {
  const flagWithValue = FLAG_WITH_VALUE_PATTERN.exec(arg);
  if (flagWithValue) {
    const flagPart = flagWithValue[1];
    const valuePart = flagWithValue[2];
    const normalizedFlag = normalizeCredentialName(flagPart);
    if (HEADER_FLAG_NAMES.has(normalizedFlag)) {
      return `${flagPart}=${redactHeaderArgValue(valuePart)}`;
    }
    if (ENV_FLAG_NAMES.has(normalizedFlag)) {
      return `${flagPart}=${redactEnvArgValue(valuePart)}`;
    }
    if (isSensitiveParamOrFlagName(flagPart)) {
      return `${flagPart}=${redactSecretStringValue(valuePart, true)}`;
    }
    if (valuePart.includes("://")) {
      return `${flagPart}=${redactSensitiveTraeUrl(valuePart)}`;
    }
    return arg;
  }
  if (arg.includes("://")) {
    return redactSensitiveTraeUrl(arg);
  }
  const kvMatch = INLINE_KEY_VALUE_PATTERN.exec(arg);
  if (kvMatch) {
    const key = kvMatch[1];
    const value = kvMatch[2];
    if (isSensitiveParamOrFlagName(key) && !isPureMcpEnvReference(value)) {
      return `${key}=${MCP_REDACTED_VALUE}`;
    }
  }
  return arg;
}

/**
 * 对 TRAE MCP 预览与回传中的 `args` 命令行参数数组执行敏感 flag 与凭据 URL 脱敏。
 *
 * @param args - 原始命令行参数数组
 * @returns 脱敏后的参数数组副本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactSensitiveTraeArgs(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index];
    const flagOnly = FLAG_ONLY_PATTERN.exec(current);
    if (flagOnly && index + 1 < args.length) {
      const normalizedFlag = normalizeCredentialName(flagOnly[1]);
      if (HEADER_FLAG_NAMES.has(normalizedFlag)) {
        result.push(current, redactHeaderArgValue(args[index + 1]));
        index += 1;
        continue;
      }
      if (ENV_FLAG_NAMES.has(normalizedFlag)) {
        result.push(current, redactEnvArgValue(args[index + 1]));
        index += 1;
        continue;
      }
      if (isSensitiveParamOrFlagName(flagOnly[1])) {
        result.push(current, redactSecretStringValue(args[index + 1], true));
        index += 1;
        continue;
      }
    }
    result.push(redactSingleArgValue(current));
  }
  return result;
}

/**
 * 对 JSONC AST 中 `args` 数组节点收集需要脱敏的元素编辑点。
 *
 * @param arrayNode - JSONC `args` 数组节点
 * @param edits - 待收集的替换编辑列表
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function collectArgsArrayRedactionEdits(
  arrayNode: JsonNode,
  edits: Edit[],
): void {
  const children = arrayNode.children ?? [];
  const stringValues: string[] = [];
  const stringIndices: number[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (child.type === "string" && typeof child.value === "string") {
      stringValues.push(child.value);
      stringIndices.push(index);
    }
  }
  if (stringValues.length !== children.length || stringValues.length === 0) {
    return;
  }
  const redacted = redactSensitiveTraeArgs(stringValues);
  for (let index = 0; index < stringIndices.length; index += 1) {
    if (redacted[index] !== stringValues[index]) {
      const targetNode = children[stringIndices[index]];
      edits.push({
        offset: targetNode.offset,
        length: targetNode.length,
        content: JSON.stringify(redacted[index]),
      });
    }
  }
}

/**
 * 递归收集 JSONC AST 中需要脱敏的敏感凭据值编辑点：
 * - `env`/`headers` 映射或常见敏感键下的非纯 `${VAR}` 字符串、数字、布尔及数组值统一打码；
 * - 嵌套敏感对象递归保持脱敏上下文；
 * - `url`/`serverUrl` 与 `args` 数组中的凭据特征同步脱敏。
 *
 * @param node - JSONC AST 节点
 * @param insideSecretMap - 当前是否处于 `env`/`headers` 或敏感凭据映射下
 * @param edits - 待收集的替换编辑列表
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function collectJsoncRedactionEdits(
  node: JsonNode,
  insideSecretMap: boolean,
  edits: Edit[],
): void {
  if (node.type === "property" && node.children && node.children.length === 2) {
    const [keyNode, valueNode] = node.children;
    const keyName = String(keyNode.value ?? "");
    if (
      (keyName === "env" || keyName === "headers") &&
      valueNode.type === "object"
    ) {
      collectJsoncRedactionEdits(valueNode, true, edits);
      return;
    }
    if (insideSecretMap || isSensitiveYamlCredentialKey(keyName)) {
      if (valueNode.type === "object") {
        collectJsoncRedactionEdits(valueNode, true, edits);
        return;
      }
      if (valueNode.type === "string" && typeof valueNode.value === "string") {
        if (!isPureMcpEnvReference(valueNode.value)) {
          edits.push({
            offset: valueNode.offset,
            length: valueNode.length,
            content: JSON.stringify(MCP_REDACTED_VALUE),
          });
        }
        return;
      }
      if (
        valueNode.type === "number" ||
        valueNode.type === "boolean" ||
        valueNode.type === "array"
      ) {
        edits.push({
          offset: valueNode.offset,
          length: valueNode.length,
          content: JSON.stringify(MCP_REDACTED_VALUE),
        });
        return;
      }
      return;
    }
    if (
      (keyName === "url" || keyName === "serverUrl") &&
      valueNode.type === "string" &&
      typeof valueNode.value === "string"
    ) {
      const sanitizedUrl = redactSensitiveTraeUrl(valueNode.value);
      if (sanitizedUrl !== valueNode.value) {
        edits.push({
          offset: valueNode.offset,
          length: valueNode.length,
          content: JSON.stringify(sanitizedUrl),
        });
      }
      return;
    }
    if (keyName === "args" && valueNode.type === "array") {
      collectArgsArrayRedactionEdits(valueNode, edits);
      return;
    }
    collectJsoncRedactionEdits(valueNode, false, edits);
    return;
  }
  for (const child of node.children ?? []) {
    collectJsoncRedactionEdits(child, insideSecretMap, edits);
  }
}

/**
 * 对 TRAE JSONC 文本执行全量凭据脱敏并保留原有注释与排版；语法损坏时返回安全占位串。
 *
 * @param content - 原始 JSONC 文本
 * @returns 脱敏后的 JSONC 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactTraeMcpJsoncContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }

  try {
    const errors: ParseError[] = [];
    const tree = parseTree(body, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });
    if (errors.length > 0 || !tree) {
      return "[MCP content redacted]";
    }

    const edits: Edit[] = [];
    collectJsoncRedactionEdits(tree, false, edits);
    if (edits.length === 0) {
      return content;
    }

    return `${bom}${applyEdits(body, edits)}`;
  } catch {
    return "[MCP content redacted]";
  }
}
