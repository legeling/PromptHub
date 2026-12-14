import {
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type YAMLMap,
} from "yaml";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  isPureMcpEnvReference,
  redactSecretStringValue,
  redactYamlSensitiveNodes,
} from "./mcp-yaml-redact";

const GOOSE_MCP_ROOT_KEY = "extensions";
const GOOSE_DEFAULT_TIMEOUT_SECONDS = 300;
const GOOSE_MCP_TRANSPORT_TYPES: ReadonlySet<string> = new Set([
  "stdio",
  "streamable_http",
  "sse",
]);
const GOOSE_OWNED_TRANSPORT_KEYS = [
  "enabled",
  "name",
  "type",
  "cmd",
  "args",
  "envs",
  "uri",
  "headers",
] as const;
const GOOSE_OWNED_TRANSPORT_KEY_SET: ReadonlySet<string> = new Set(
  GOOSE_OWNED_TRANSPORT_KEYS,
);
const GOOSE_ENV_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * 判断目标类型是否为 Block Goose（`<rootDir>/config.yaml` 顶层 `extensions:`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"goose"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isGooseMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "goose"> {
  return target === "goose";
}

/**
 * 判断 `extensions.<name>` 映射对象是否属于 Goose MCP 扩展（`stdio` / `streamable_http` / `sse`），
 * 排除 `builtin`（如 `developer`、`memory`）、`platform`、`frontend`、`inline_python` 等内置扩展。
 *
 * @param record - 已反序列化的 YAML 扩展条目对象
 * @returns 为 MCP 扩展时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isGooseMcpExtensionRecord(record: Record<string, unknown>): boolean {
  return (
    typeof record.type === "string" && GOOSE_MCP_TRANSPORT_TYPES.has(record.type)
  );
}

/**
 * 解析 Block Goose `config.yaml` 文档，确保语法合法且根节点为空或 YAML 映射；
 * 报错仅取首行摘要，严禁回显可能包含密钥的原文件行片段。
 *
 * @param content - 原始 YAML 文本
 * @returns 可保序修改的 YAML `Document`
 * @throws {McpConfigError} 当 YAML 语法损坏或根节点非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseGooseDocument(content: string): Document {
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return parseDocument("{}");
  }
  const doc = parseDocument(body);
  if (doc.errors.length > 0) {
    const firstLine = doc.errors[0].message.split(/\r?\n/)[0]?.trim() || "YAML parse error";
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `Goose config.yaml 语法损坏，已拒绝读写以保护原文件: ${firstLine}`,
    );
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Goose config.yaml 根节点必须为 YAML 对象映射",
    );
  }
  return doc;
}

/**
 * 读取并校验 Goose `config.yaml` 中的 `extensions` 映射节点；
 * 若 `extensions` 存在且既非空值也非 YAML 映射（例如数组或标量），统一 fail-closed 报错拒绝。
 *
 * @param doc - 已解析的 YAML `Document`
 * @returns `extensions` 对应的 `YAMLMap`，缺失或为空时返回 `null`
 * @throws {McpConfigError} 当 `extensions` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function getValidatedGooseExtensionsMap(doc: Document): YAMLMap | null {
  if (!isMap(doc.contents)) {
    return null;
  }
  const extensionsNode = doc.get(GOOSE_MCP_ROOT_KEY, true);
  if (extensionsNode === undefined || extensionsNode === null) {
    return null;
  }
  if (isScalar(extensionsNode) && extensionsNode.value === null) {
    return null;
  }
  if (!isMap(extensionsNode)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Goose config.yaml 的 extensions 必须为对象映射",
    );
  }
  return extensionsNode;
}

/**
 * 从请求头映射值中收集 Goose 需要经 `env_keys` 透传的环境变量名（去重排序）。
 *
 * @param headerMap - 合并后的请求头映射
 * @returns 去重排序后的环境变量名数组
 * @throws {never} 本函数不主动抛出异常
 */
function collectGooseHeaderEnvKeys(
  headerMap: Record<string, string>,
): string[] {
  const names = new Set<string>();
  for (const value of Object.values(headerMap)) {
    GOOSE_ENV_PLACEHOLDER_PATTERN.lastIndex = 0;
    let match = GOOSE_ENV_PLACEHOLDER_PATTERN.exec(value);
    while (match) {
      if (match[1]) {
        names.add(match[1]);
      }
      match = GOOSE_ENV_PLACEHOLDER_PATTERN.exec(value);
    }
  }
  return Array.from(names).sort();
}

/**
 * 将标准化 `McpServerConfig` 映射为 Block Goose `config.yaml` 的 `extensions.<name>` 对象：
 * - `stdio`：`enabled` / `name` / `type: "stdio"` / `cmd` / `args` / 可选 `envs` / 可选 `env_keys`；
 * - `streamable-http`：`enabled` / `name` / `type: "streamable_http"` / `uri` / 可选 `headers` / 可选 `env_keys`；
 * - 对齐上游 Block Goose v1.35.0，应用与预览阶段拒绝旧式 `sse` 传输协议（抛出 `UNSUPPORTED_TRANSPORT`）；
 * - `includeManagedExtras` 控制是否附带默认 `timeout: 300` 与 `env_keys`（写盘与预览开启，摘要比对关闭以容忍用户自定义 `timeout` / `env_keys`）。
 *
 * @param server - 标准化 MCP 服务配置
 * @param redactValues - 是否对明文与混拼字面量凭据脱敏
 * @param includeManagedExtras - 是否附带默认 `timeout: 300` 与推导出的 `env_keys`
 * @returns Goose `extensions` 条目对象
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`；当传输协议为 `sse` 时抛出 `UNSUPPORTED_TRANSPORT`
 */
export function toGooseMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
  includeManagedExtras = true,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "Goose MCP 服务名称不能为空");
  }
  if (server.transport === "sse") {
    throw new McpConfigError(
      "UNSUPPORTED_TRANSPORT",
      `Goose 暂不支持 sse 传输协议（请改用 stdio 或 streamable-http）: ${server.name}`,
    );
  }

  const entry: Record<string, unknown> = {
    enabled: server.enabled !== false,
    name: server.name,
  };

  if (server.transport === "stdio") {
    entry.type = "stdio";
    if (server.command) {
      entry.cmd = server.command;
    }
    entry.args = [...(server.args ?? [])];

    const mergedEnv: Record<string, string> = {
      ...(server.env ?? {}),
      ...(server.envRefs ?? {}),
    };
    const plainEnvs: Record<string, string> = {};
    const passEnvKeys: string[] = [];
    for (const [key, value] of Object.entries(mergedEnv)) {
      const trimmed = value.trim();
      if (isPureMcpEnvReference(trimmed) && trimmed === `\${${key}}`) {
        passEnvKeys.push(key);
        continue;
      }
      plainEnvs[key] = redactSecretStringValue(value, redactValues);
    }
    if (Object.keys(plainEnvs).length > 0) {
      entry.envs = plainEnvs;
    }
    if (includeManagedExtras && passEnvKeys.length > 0) {
      entry.env_keys = passEnvKeys.sort();
    }
  } else {
    entry.type = "streamable_http";
    if (server.url) {
      entry.uri = server.url;
    }
    const rawHeaders: Record<string, string> = {
      ...(server.headers ?? {}),
      ...(server.headerRefs ?? {}),
    };
    const headerEnvKeys = collectGooseHeaderEnvKeys(rawHeaders);
    const projectedHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) {
      projectedHeaders[key] = redactSecretStringValue(value, redactValues);
    }
    if (Object.keys(projectedHeaders).length > 0) {
      entry.headers = projectedHeaders;
    }
    if (includeManagedExtras && headerEnvKeys.length > 0) {
      entry.env_keys = headerEnvKeys;
    }
  }

  if (includeManagedExtras) {
    entry.timeout = GOOSE_DEFAULT_TIMEOUT_SECONDS;
  }

  return entry;
}

/**
 * 列出 Goose `config.yaml` 中 `extensions` 下已存在的全部 MCP 服务名
 * （仅包含 `stdio`/`streamable_http`/`sse`，自动跳过 `developer`/`memory` 等 `builtin` 扩展）。
 *
 * @param content - `config.yaml` 文本
 * @returns MCP 服务名数组
 * @throws {McpConfigError} 当 YAML 语法损坏、根节点非法或 `extensions` 非映射时抛出异常
 */
export function hasGooseMcpServerKey(
  content: string,
  serverName: string,
): boolean {
  const doc = parseGooseDocument(content);
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return false;
  }
  return extensionsNode.has(serverName);
}

export function listMcpServerNamesInGooseYaml(content: string): string[] {
  const doc = parseGooseDocument(content);
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return [];
  }
  const names: string[] = [];
  for (const pair of extensionsNode.items) {
    if (!isPair(pair) || !isScalar(pair.key) || !isMap(pair.value)) {
      continue;
    }
    const name = String(pair.key.value ?? "").trim();
    if (name.length === 0) {
      continue;
    }
    const raw = pair.value.toJSON();
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      isGooseMcpExtensionRecord(raw as Record<string, unknown>)
    ) {
      names.push(name);
    }
  }
  return names;
}

/**
 * 将单个 Goose `extensions.<name>` MCP 条目规范化为通用导入器可识别的对象形状
 * （`cmd` -> `command`、`envs` + `env_keys` -> `env`、`uri` -> `url`、`streamable_http` -> `streamable-http`）。
 *
 * @param raw - 原始 Goose 扩展对象
 * @returns 通用导入条目对象；非 MCP 扩展返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeGooseEntryForImport(
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!isGooseMcpExtensionRecord(raw)) {
    return null;
  }
  const normalized: Record<string, unknown> = {};
  if (typeof raw.enabled === "boolean") {
    normalized.enabled = raw.enabled;
  }
  if (typeof raw.description === "string") {
    normalized.description = raw.description;
  }
  if (raw.type === "stdio") {
    if (typeof raw.cmd === "string") {
      normalized.command = raw.cmd;
    }
    if (Array.isArray(raw.args)) {
      normalized.args = raw.args.filter(
        (item): item is string => typeof item === "string",
      );
    }
    const env: Record<string, string> = {};
    if (raw.envs && typeof raw.envs === "object" && !Array.isArray(raw.envs)) {
      for (const [key, value] of Object.entries(
        raw.envs as Record<string, unknown>,
      )) {
        if (value !== undefined && value !== null) {
          env[key] = String(value);
        }
      }
    }
    if (Array.isArray(raw.env_keys)) {
      for (const entryKey of raw.env_keys) {
        if (
          typeof entryKey === "string" &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(entryKey) &&
          env[entryKey] === undefined
        ) {
          env[entryKey] = `\${${entryKey}}`;
        }
      }
    }
    if (Object.keys(env).length > 0) {
      normalized.env = env;
    }
    return normalized;
  }

  let canonicalType = "streamable-http";
  if (raw.type === "sse") {
    canonicalType = "sse";
  }
  normalized.type = canonicalType;
  if (typeof raw.uri === "string") {
    normalized.url = raw.uri;
  }
  if (
    raw.headers &&
    typeof raw.headers === "object" &&
    !Array.isArray(raw.headers)
  ) {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      raw.headers as Record<string, unknown>,
    )) {
      if (value !== undefined && value !== null) {
        headers[key] = String(value);
      }
    }
    if (Object.keys(headers).length > 0) {
      normalized.headers = headers;
    }
  }
  return normalized;
}

/**
 * 读取 Goose `config.yaml` 中全部 MCP 扩展并规范化为通用导入形状（自动跳过 `builtin` 等非 MCP 扩展）。
 *
 * @param content - `config.yaml` 文本
 * @returns `serverName -> normalizedEntry` 映射
 * @throws {McpConfigError} 当 YAML 语法损坏或 `extensions` 非映射时抛出异常
 */
export function readAllGooseMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const doc = parseGooseDocument(content);
  const result: Record<string, Record<string, unknown>> = {};
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return result;
  }
  for (const pair of extensionsNode.items) {
    if (!isPair(pair) || !isScalar(pair.key) || !isMap(pair.value)) {
      continue;
    }
    const name = String(pair.key.value ?? "").trim();
    if (name.length === 0) {
      continue;
    }
    const raw = pair.value.toJSON();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      continue;
    }
    const normalized = normalizeGooseEntryForImport(
      raw as Record<string, unknown>,
    );
    if (normalized) {
      result[name] = normalized;
    }
  }
  return result;
}

/**
 * 读取 Goose `config.yaml` 中指定 MCP 服务的受管传输字段投影，供同步基线摘要比对；
 * 仅提取受管传输键（不含 `timeout`、`description`、`oauth` 等用户自定义扩展键），
 * 并在遇到 `builtin` 非 MCP 扩展时返回 `null`。
 *
 * @param content - `config.yaml` 文本
 * @param serverName - 服务名
 * @returns 受管传输字段投影对象或 `null`
 * @throws {McpConfigError} 当 YAML 语法损坏或 `extensions` 非映射时抛出异常
 */
export function readGooseMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const doc = parseGooseDocument(content);
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return null;
  }
  const entryNode = extensionsNode.get(serverName, true);
  if (!isMap(entryNode)) {
    return null;
  }
  const raw = entryNode.toJSON();
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !isGooseMcpExtensionRecord(raw as Record<string, unknown>)
  ) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const key of GOOSE_OWNED_TRANSPORT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      projected[key] = record[key];
    }
  }
  return projected;
}

/**
 * 提取 Goose `config.yaml` 中指定 MCP 条目上除受管传输键之外的全部非传输用户字段
 * （如自定义 `timeout`、`description`、`available_tools`、`bundled`、`oauth` 等），
 * 供暂停撤回时写入本地加密凭据库 `mcp_secrets`，并在恢复时无损合回。
 *
 * @param content - `config.yaml` 文本
 * @param serverName - 服务名
 * @returns 非传输扩展字段深拷贝映射；无扩展字段或条目非 MCP 扩展时返回 `null`
 * @throws {McpConfigError} 当 YAML 语法损坏或 `extensions` 非映射时抛出异常
 */
export function readGooseMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const doc = parseGooseDocument(content);
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return null;
  }
  const entryNode = extensionsNode.get(serverName, true);
  if (!isMap(entryNode)) {
    return null;
  }
  const raw = entryNode.toJSON();
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    !isGooseMcpExtensionRecord(raw as Record<string, unknown>)
  ) {
    return null;
  }
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (GOOSE_OWNED_TRANSPORT_KEY_SET.has(key)) {
      continue;
    }
    if (key === "timeout" && value === GOOSE_DEFAULT_TIMEOUT_SECONDS) {
      continue;
    }
    extras[key] = structuredClone(value);
    count += 1;
  }
  if (count === 0) {
    return null;
  }
  return extras;
}

/**
 * 合并 Goose 既有条目的用户 `env_keys`、暂停恢复快照中的 `env_keys` 与当前服务推导的 `env_keys`，
 * 保持用户顺序去重且不丢失手工维护条目。
 *
 * @param existingValue - 既有 YAML 条目中的 `env_keys`
 * @param restoredValue - 暂停恢复扩展字段中的 `env_keys`
 * @param desiredValue - 当前服务推导出的 `env_keys`
 * @returns 去重后的 `env_keys` 数组；三者均无有效条目时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function mergeGooseEnvKeys(
  existingValue: unknown,
  restoredValue: unknown,
  desiredValue: unknown,
): string[] | null {
  const merged: string[] = [];
  const seen = new Set<string>();
  const sources: unknown[] = [existingValue, restoredValue, desiredValue];
  for (const source of sources) {
    if (!Array.isArray(source)) {
      continue;
    }
    for (const item of source) {
      if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
  }
  if (merged.length === 0) {
    return null;
  }
  return merged;
}

/**
 * 在 YAML AST `YAMLMap` 上按字段级无损合并单条 Goose MCP 扩展：
 * - 保留条目既有注释与非传输用户字段（如自定义 `timeout`、`env_keys`、`description`、`available_tools`、`oauth`）；
 * - 若条目原本是 Goose `builtin` 等非 MCP 扩展，直接 fail-closed 抛错拒绝覆盖；
 * - 支持合入暂停恢复解密出的非传输扩展字段（含用户 `env_keys`）。
 *
 * @param doc - YAML 文档实例
 * @param extensionsNode - `extensions` 映射节点
 * @param server - 待写入 MCP 服务
 * @param restoredExtraFields - 可选暂停恢复的非传输扩展字段
 * @returns 无返回值
 * @throws {McpConfigError} 当目标名称与 Goose 内置非 MCP 扩展冲突或传输为不支持的 `sse` 时抛出异常
 */
function upsertGooseExtensionNode(
  doc: Document,
  extensionsNode: YAMLMap,
  server: McpServerConfig,
  restoredExtraFields?: Record<string, unknown>,
): void {
  const desired = toGooseMcpEntryObject(server, false, true);
  const existingNode = extensionsNode.get(server.name, true);
  let targetMap: YAMLMap;

  if (existingNode !== undefined && existingNode !== null) {
    if (!isMap(existingNode)) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `Goose config.yaml 中 extensions.${server.name} 不是有效映射，已拒绝覆盖`,
      );
    }
    const existingJson = existingNode.toJSON();
    if (
      existingJson &&
      typeof existingJson === "object" &&
      !Array.isArray(existingJson) &&
      !isGooseMcpExtensionRecord(existingJson as Record<string, unknown>)
    ) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `Goose 内置扩展 "${server.name}" 非 MCP 服务，已拒绝覆盖以保护原配置`,
      );
    }
    targetMap = existingNode;
  } else {
    targetMap = doc.createNode({}) as YAMLMap;
    extensionsNode.set(server.name, targetMap);
  }

  for (const key of GOOSE_OWNED_TRANSPORT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(desired, key)) {
      targetMap.set(key, doc.createNode(desired[key]));
    } else {
      targetMap.delete(key);
    }
  }

  const existingEnvKeysNode = targetMap.get("env_keys", true);
  let existingEnvKeys: unknown;
  if (isSeq(existingEnvKeysNode)) {
    existingEnvKeys = existingEnvKeysNode.toJSON();
  }
  const mergedEnvKeys = mergeGooseEnvKeys(
    existingEnvKeys,
    restoredExtraFields?.env_keys,
    desired.env_keys,
  );
  if (mergedEnvKeys !== null) {
    const unchangedExisting =
      Array.isArray(existingEnvKeys) &&
      existingEnvKeys.length === mergedEnvKeys.length &&
      existingEnvKeys.every((item, index) => item === mergedEnvKeys[index]);
    if (!unchangedExisting) {
      targetMap.set("env_keys", doc.createNode(mergedEnvKeys));
    }
  }

  if (restoredExtraFields) {
    for (const [extraKey, extraValue] of Object.entries(restoredExtraFields)) {
      if (GOOSE_OWNED_TRANSPORT_KEY_SET.has(extraKey) || extraKey === "env_keys") {
        continue;
      }
      if (!targetMap.has(extraKey)) {
        targetMap.set(extraKey, doc.createNode(extraValue));
      }
    }
  }

  if (!targetMap.has("timeout")) {
    targetMap.set("timeout", doc.createNode(GOOSE_DEFAULT_TIMEOUT_SECONDS));
  }
}

/**
 * 将选中的 MCP 服务无损合并写入 Block Goose `config.yaml` 的顶层 `extensions` 节点：
 * - 完整保留前导 BOM、注释、顶层 `GOOSE_PROVIDER`/`GOOSE_MODEL`/`providers` 等配置；
 * - 完整保留同级 `type: builtin`（如 `developer`、`memory`）与其他用户扩展；
 * - 保留托管条目上的非传输用户字段并支持暂停恢复字段合回。
 *
 * @param existingContent - 原 `config.yaml` 文本
 * @param servers - 待写入 MCP 服务列表
 * @param restoredExtraFieldsByServerName - 可选暂停恢复的扩展字段映射
 * @returns 合并后的 YAML 文本
 * @throws {McpConfigError} 当原 YAML 损坏、`extensions` 非映射或命中内置扩展冲突时抛出异常
 */
export function mergeGooseMcpYaml(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const doc = parseGooseDocument(body);
  if (doc.contents === null) {
    doc.contents = doc.createNode({});
  }
  let extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (extensionsNode === null && isMap(doc.contents)) {
    const createdMap = doc.createNode({}) as YAMLMap;
    doc.set(GOOSE_MCP_ROOT_KEY, createdMap);
    extensionsNode = createdMap;
  }
  if (extensionsNode === null) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Goose config.yaml 根节点无法写入 extensions 映射",
    );
  }
  for (const server of servers) {
    upsertGooseExtensionNode(
      doc,
      extensionsNode,
      server,
      restoredExtraFieldsByServerName?.get(server.name),
    );
  }
  return `${bom}${doc.toString()}`;
}

/**
 * 从 Goose `config.yaml` 的 `extensions` 中移除指定 MCP 服务，
 * 严格跳过非 MCP 内置扩展（如 `developer`/`memory`），完整保留注释与其余配置。
 *
 * @param existingContent - 原 `config.yaml` 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 YAML 文本
 * @throws {McpConfigError} 当原 YAML 损坏或 `extensions` 非对象映射时抛出异常
 */
export function removeGooseMcpYamlServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const doc = parseGooseDocument(body);
  const extensionsNode = getValidatedGooseExtensionsMap(doc);
  if (!extensionsNode) {
    return `${bom}${doc.toString()}`;
  }
  for (const serverName of serverNames) {
    const existingNode = extensionsNode.get(serverName, true);
    if (!isMap(existingNode)) {
      continue;
    }
    const raw = existingNode.toJSON();
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      isGooseMcpExtensionRecord(raw as Record<string, unknown>)
    ) {
      extensionsNode.delete(serverName);
    }
  }
  return `${bom}${doc.toString()}`;
}

/**
 * 生成 Block Goose `config.yaml` MCP 预览片段（脱敏明文与混拼字面量凭据）。
 *
 * @param servers - 待预览 MCP 服务列表
 * @returns 脱敏 YAML 预览文本
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`
 */
export function buildGooseMcpPreview(servers: McpServerConfig[]): string {
  const doc = parseDocument("{}");
  for (const server of servers) {
    doc.setIn(
      [GOOSE_MCP_ROOT_KEY, server.name],
      doc.createNode(toGooseMcpEntryObject(server, true, true)),
    );
  }
  return doc.toString();
}

/**
 * 对整份 Block Goose `config.yaml` 执行凭据脱敏：
 * 同时覆盖 `extensions` 内的 `envs`/`headers` 及文档旁项（如 `providers` / 自定义密钥键）中的常见凭据键，
 * 仅保留纯 `${VAR}` 占位引用，解析失败时返回安全占位串。
 *
 * @param content - 原始 `config.yaml` 文本
 * @returns 脱敏后的 YAML 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactGooseMcpYamlContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const doc = parseGooseDocument(body);
    redactYamlSensitiveNodes(doc.contents);
    return `${bom}${doc.toString()}`;
  } catch {
    return "[MCP content redacted]";
  }
}
