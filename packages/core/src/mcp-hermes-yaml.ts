import {
  isMap,
  isPair,
  isScalar,
  parseDocument,
  type Document,
  type YAMLMap,
} from "yaml";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  redactSecretStringValue,
  redactYamlSensitiveNodes,
} from "./mcp-yaml-redact";

const HERMES_MCP_ROOT_KEY = "mcp_servers";

/**
 * 判断目标类型是否为 Hermes Agent (`$HERMES_HOME/config.yaml`)。
 *
 * @param target - MCP 分发目标类型
 * @returns 是否为 `hermes`
 * @throws {never} 本函数不主动抛出异常
 */
export function isHermesMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "hermes"> {
  return target === "hermes";
}

/**
 * 解析 Hermes `config.yaml` 文档，确保语法有效且根节点为空或 YAML 映射。
 *
 * @param content - 原始 YAML 文本
 * @returns 可保序修改的 YAML `Document`
 * @throws {McpConfigError} 当 YAML 语法损坏或根节点非映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseHermesDocument(content: string): Document {
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return parseDocument("{}");
  }
  const doc = parseDocument(body);
  if (doc.errors.length > 0) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `Hermes config.yaml 语法损坏: ${doc.errors[0].message}`,
    );
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Hermes config.yaml 根节点必须为 YAML 对象映射",
    );
  }
  return doc;
}

/**
 * 读取并校验 Hermes `config.yaml` 中的 `mcp_servers` 映射节点；
 * 若 `mcp_servers` 存在且既非空值也非 YAML 映射（例如数组或标量），统一 fail-closed 报错拒绝。
 *
 * @param doc - 已解析的 YAML `Document`
 * @returns `mcp_servers` 对应的 `YAMLMap`，缺失或为空时返回 `null`
 * @throws {McpConfigError} 当 `mcp_servers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function getValidatedHermesServersMap(doc: Document): YAMLMap | null {
  if (!isMap(doc.contents)) {
    return null;
  }
  const serversNode = doc.get(HERMES_MCP_ROOT_KEY, true);
  if (serversNode === undefined || serversNode === null) {
    return null;
  }
  if (isScalar(serversNode) && serversNode.value === null) {
    return null;
  }
  if (!isMap(serversNode)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Hermes config.yaml 的 mcp_servers 必须为对象映射",
    );
  }
  return serversNode;
}

/**
 * 合并字面量与引用键值表，脱敏模式下仅保留纯 `${VAR}` 占位引用。
 *
 * @param literals - 字面量键值表
 * @param refs - 环境变量引用键值表
 * @param redactValues - 是否对非纯引用值脱敏
 * @returns 合并后的键值表
 * @throws {never} 本函数不主动抛出异常
 */
function buildHermesStringMap(
  literals: Record<string, string> | undefined,
  refs: Record<string, string> | undefined,
  redactValues: boolean,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(literals ?? {})) {
    result[key] = redactSecretStringValue(value, redactValues);
  }
  for (const [key, value] of Object.entries(refs ?? {})) {
    result[key] = redactSecretStringValue(value, redactValues);
  }
  return result;
}

/**
 * 将标准化 `McpServerConfig` 映射为 Hermes `config.yaml` 的 `mcp_servers.<name>` 对象。
 *
 * @param server - MCP 服务配置
 * @param redactValues - 是否对明文密钥脱敏
 * @returns Hermes MCP 条目对象
 * @throws {never} 本函数不主动抛出异常
 */
export function toHermesMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    if (server.command) {
      entry.command = server.command;
    }
    if (server.args && server.args.length > 0) {
      entry.args = [...server.args];
    }
    const envMap = buildHermesStringMap(server.env, server.envRefs, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
  } else {
    if (server.url) {
      entry.url = server.url;
    }
    const headerMap = buildHermesStringMap(
      server.headers,
      server.headerRefs,
      redactValues,
    );
    if (Object.keys(headerMap).length > 0) {
      entry.headers = headerMap;
    }
  }
  return entry;
}

/**
 * 列出 Hermes `config.yaml` 中 `mcp_servers` 下已存在的全部服务名。
 *
 * @param content - `config.yaml` 文本
 * @returns 服务名数组
 * @throws {McpConfigError} 当 YAML 语法损坏、根节点非法或 `mcp_servers` 非映射时抛出异常
 */
export function listMcpServerNamesInHermesYaml(content: string): string[] {
  const doc = parseHermesDocument(content);
  const serversNode = getValidatedHermesServersMap(doc);
  if (!serversNode) {
    return [];
  }
  const names: string[] = [];
  for (const pair of serversNode.items) {
    if (isPair(pair) && isScalar(pair.key)) {
      const name = String(pair.key.value ?? "").trim();
      if (name.length > 0) {
        names.push(name);
      }
    }
  }
  return names;
}

/**
 * 读取 Hermes `config.yaml` 中 `mcp_servers` 下的全部服务映射。
 *
 * @param content - `config.yaml` 文本
 * @returns `serverName -> config` 映射对象
 * @throws {McpConfigError} 当 YAML 语法损坏或 `mcp_servers` 非映射时抛出异常
 */
export function readAllHermesMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const doc = parseHermesDocument(content);
  const result: Record<string, Record<string, unknown>> = {};
  const serversNode = getValidatedHermesServersMap(doc);
  if (!serversNode) {
    return result;
  }
  for (const pair of serversNode.items) {
    if (!isPair(pair) || !isScalar(pair.key) || !isMap(pair.value)) {
      continue;
    }
    const name = String(pair.key.value ?? "").trim();
    if (name.length === 0) {
      continue;
    }
    const raw = pair.value.toJSON();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      result[name] = raw as Record<string, unknown>;
    }
  }
  return result;
}

/**
 * 读取 Hermes `config.yaml` 中指定 MCP 服务的配置对象。
 *
 * @param content - `config.yaml` 文本
 * @param serverName - 服务名
 * @returns 服务配置对象或 `null`
 * @throws {McpConfigError} 当 YAML 语法损坏或 `mcp_servers` 非映射时抛出异常
 */
export function readHermesMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const doc = parseHermesDocument(content);
  const serversNode = getValidatedHermesServersMap(doc);
  if (!serversNode) {
    return null;
  }
  const entryNode = serversNode.get(serverName, true);
  if (!isMap(entryNode)) {
    return null;
  }
  const raw = entryNode.toJSON();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  return raw as Record<string, unknown>;
}

/**
 * 将选中的 MCP 服务合并写入 Hermes `config.yaml` 的 `mcp_servers` 节点，
 * 严格保留原有 `model`、`provider`、注释与其余所有顶层配置键。
 *
 * @param existingContent - 原 `config.yaml` 内容
 * @param servers - 待写入服务列表
 * @returns 合并后的 YAML 文本
 * @throws {McpConfigError} 当原 YAML 损坏或 `mcp_servers` 非对象映射时抛出异常
 */
export function mergeHermesMcpYaml(
  existingContent: string,
  servers: McpServerConfig[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const doc = parseHermesDocument(body);
  if (doc.contents === null) {
    doc.contents = doc.createNode({});
  }
  const validated = getValidatedHermesServersMap(doc);
  if (validated === null && isMap(doc.contents)) {
    doc.set(HERMES_MCP_ROOT_KEY, doc.createNode({}));
  }
  for (const server of servers) {
    doc.setIn(
      [HERMES_MCP_ROOT_KEY, server.name],
      doc.createNode(toHermesMcpEntryObject(server, false)),
    );
  }
  return `${bom}${doc.toString()}`;
}

/**
 * 从 Hermes `config.yaml` 的 `mcp_servers` 中移除指定服务，完整保留其余服务与旁项配置。
 *
 * @param existingContent - 原 `config.yaml` 内容
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 YAML 文本
 * @throws {McpConfigError} 当原 YAML 损坏或 `mcp_servers` 非对象映射时抛出异常
 */
export function removeHermesMcpYamlServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const doc = parseHermesDocument(body);
  const serversNode = getValidatedHermesServersMap(doc);
  if (!serversNode) {
    return `${bom}${doc.toString()}`;
  }
  for (const serverName of serverNames) {
    doc.deleteIn([HERMES_MCP_ROOT_KEY, serverName]);
  }
  return `${bom}${doc.toString()}`;
}

/**
 * 生成 Hermes `config.yaml` MCP 预览片段（脱敏明文与混合字面量密钥）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏 YAML 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function buildHermesMcpPreview(servers: McpServerConfig[]): string {
  const doc = parseDocument("{}");
  for (const server of servers) {
    doc.setIn(
      [HERMES_MCP_ROOT_KEY, server.name],
      doc.createNode(toHermesMcpEntryObject(server, true)),
    );
  }
  return doc.toString();
}

/**
 * 对整份 Hermes `config.yaml` 执行脱敏：
 * 同时覆盖 `mcp_servers` 内的 `env`/`headers` 与文档旁项中的常见凭据键（如 `provider.api_key`、`token`、`secret` 等），
 * 仅保留纯 `${VAR}` 占位引用。
 *
 * @param content - 原始 `config.yaml` 文本
 * @returns 脱敏 YAML 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactHermesMcpYamlContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const doc = parseHermesDocument(body);
    redactYamlSensitiveNodes(doc.contents);
    return `${bom}${doc.toString()}`;
  } catch {
    return "[MCP content redacted]";
  }
}
