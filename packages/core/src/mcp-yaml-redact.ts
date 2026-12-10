import { isMap, isPair, isScalar, isSeq } from "yaml";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";

const PURE_ENV_REFERENCE_PATTERN = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * 判断字符串是否为纯粹的 `${VAR}` 环境变量占位引用（不含任何额外前缀、后缀或明文字面量）。
 *
 * @param value - 待校验配置值
 * @returns 仅当整串为单一 `${VAR}` 引用时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPureMcpEnvReference(value: string): boolean {
  return PURE_ENV_REFERENCE_PATTERN.test(value.trim());
}

/**
 * 判断 YAML 配置键名是否属于常见敏感凭据字段（覆盖 `api_key`、`apiKey`、`token`、
 * `access_token`、`secret`、`password`、`authorization`、`private_key`、`cookie` 等）。
 *
 * @param key - YAML 键名
 * @returns 是否需要对其明文字符串值执行脱敏
 * @throws {never} 本函数不主动抛出异常
 */
export function isSensitiveYamlCredentialKey(key: string): boolean {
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
 * 对单条凭据值按需执行脱敏：仅纯粹的 `${VAR}` 引用保留原样，
 * 纯明文以及混合引用与明文字面量（如 `Bearer ${TOKEN}:raw`）一律打码。
 *
 * @param value - 原始字符串值
 * @param redactValues - 是否开启脱敏
 * @returns 脱敏后字符串或原值
 * @throws {never} 本函数不主动抛出异常
 */
export function redactSecretStringValue(
  value: string,
  redactValues: boolean,
): string {
  if (!redactValues) {
    return value;
  }
  if (isPureMcpEnvReference(value)) {
    return value;
  }
  return MCP_REDACTED_VALUE;
}

/**
 * 判断 YAML 标量节点的反序列化值是否需要脱敏：
 * - `null` / `undefined` 保持空值语义不误打码；
 * - 字符串仅放行纯 `${VAR}` 占位引用；
 * - 未加引号的数字、布尔、BigInt 等非字符串敏感标量一律打码，防止回执与预览泄露。
 *
 * @param rawValue - YAML 标量节点值
 * @returns 是否应替换为脱敏占位串
 * @throws {never} 本函数不主动抛出异常
 */
function shouldRedactYamlScalarValue(rawValue: unknown): boolean {
  if (rawValue === null || rawValue === undefined) {
    return false;
  }
  if (typeof rawValue === "string") {
    return !isPureMcpEnvReference(rawValue);
  }
  return true;
}

/**
 * 递归脱敏 YAML AST 中的全部凭据字段：
 * 1) 任意 `env` / `envs` / `headers` 映射中的所有非纯 `${VAR}` 标量值（含数字、布尔等未加引号标量）；
 * 2) 整份文档任意层级的常见凭据键（`api_key`、`token`、`secret`、`password` 等）。
 *
 * @param node - YAML AST 节点
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
export function redactYamlSensitiveNodes(node: unknown): void {
  if (isSeq(node)) {
    for (const item of node.items) {
      redactYamlSensitiveNodes(item);
    }
    return;
  }
  if (!isMap(node)) {
    return;
  }
  for (const pair of node.items) {
    if (!isPair(pair) || !isScalar(pair.key)) {
      continue;
    }
    const keyName = String(pair.key.value);
    if (
      (keyName === "env" || keyName === "envs" || keyName === "headers") &&
      isMap(pair.value)
    ) {
      for (const entry of pair.value.items) {
        if (
          isPair(entry) &&
          isScalar(entry.value) &&
          shouldRedactYamlScalarValue(entry.value.value)
        ) {
          entry.value.value = MCP_REDACTED_VALUE;
        }
      }
      continue;
    }
    if (
      isSensitiveYamlCredentialKey(keyName) &&
      isScalar(pair.value) &&
      shouldRedactYamlScalarValue(pair.value.value)
    ) {
      pair.value.value = MCP_REDACTED_VALUE;
      continue;
    }
    redactYamlSensitiveNodes(pair.value);
  }
}
