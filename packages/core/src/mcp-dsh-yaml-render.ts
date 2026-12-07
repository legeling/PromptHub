import fs from "node:fs";
import path from "node:path";

import { isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import type { McpServerConfig } from "@prompthub/shared/types/mcp";
import {
  getMcpEnvReferences,
  MCP_REDACTED_VALUE,
  McpConfigError,
} from "@prompthub/shared/utils/mcp-config";

/** DeepSeek Harness 官方 MCP 客户端插件名。 */
export const DSH_MCP_PLUGIN_NAME = "@deepseek-ai/dsh-mcp-client";

/** PromptHub 托管补丁块首行标记。 */
export const DSH_MANAGED_INSERT_MARK = "- insert: # prompthub";

const DSH_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const DSH_PLAIN_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const DSH_YAML_RESERVED_KEYS = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
]);

/**
 * 格式化 YAML 键名：安全标识符保持裸键，保留字或含特殊字符时加双引号。
 *
 * @param key - 键名
 * @returns 合法 YAML 键表示
 * @throws {never} 本函数不主动抛出异常
 */
function formatYamlKey(key: string): string {
  if (
    DSH_PLAIN_KEY_PATTERN.test(key) &&
    !DSH_YAML_RESERVED_KEYS.has(key.toLowerCase())
  ) {
    return key;
  }
  return JSON.stringify(key);
}

/**
 * 合并字面量与引用键值表，按需脱敏字面量值。
 *
 * @param literals - 字面量键值表
 * @param refs - 环境变量引用键值表
 * @param redactValues - 是否对字面量脱敏
 * @returns 合并后的键值表
 * @throws {never} 本函数不主动抛出异常
 */
function buildResolvedStringMap(
  literals: Record<string, string> | undefined,
  refs: Record<string, string> | undefined,
  redactValues: boolean,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(literals ?? {})) {
    if (redactValues && getMcpEnvReferences(value).length === 0) {
      result[key] = MCP_REDACTED_VALUE;
    } else {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(refs ?? {})) {
    result[key] = value;
  }
  return result;
}

/**
 * 将字符串映射按块样式追加到 YAML 行数组（键名排序保持稳定输出）。
 *
 * @param lines - 目标行数组
 * @param indent - 缩进空格
 * @param fieldName - 字段名
 * @param map - 键值映射
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function appendYamlStringMap(
  lines: string[],
  indent: string,
  fieldName: string,
  map: Record<string, string>,
): void {
  const keys = Object.keys(map).sort();
  if (keys.length === 0) {
    return;
  }
  lines.push(`${indent}${fieldName}:`);
  for (const key of keys) {
    lines.push(`${indent}  ${formatYamlKey(key)}: ${JSON.stringify(map[key])}`);
  }
}

/**
 * 校验 DeepSeek Harness 服务配置并构造与写入结果一致的 `config` 对象（用于同步摘要比对）。
 *
 * @param server - 标准化后的 MCP 服务配置
 * @param redactValues - 是否对明文环境变量/请求头脱敏
 * @returns DSH `@deepseek-ai/dsh-mcp-client` `config` 对象
 * @throws {McpConfigError} 当服务名非法或传输协议为 `sse` 时抛出异常
 */
export function toDshMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (!DSH_SERVER_NAME_PATTERN.test(server.name)) {
    throw new McpConfigError(
      "INVALID_SERVER",
      `DeepSeek Harness MCP 服务名仅允许 1–32 位字母、数字、连字符或下划线: ${server.name}`,
    );
  }
  if (server.transport === "sse") {
    throw new McpConfigError(
      "UNSUPPORTED_TRANSPORT",
      `DeepSeek Harness 暂不支持 sse 传输协议（请改用 stdio 或 streamable-http）: ${server.name}`,
    );
  }

  let transportValue = "stdio";
  if (server.transport === "streamable-http") {
    transportValue = "http";
  }

  const config: Record<string, unknown> = {
    serverName: server.name,
    transport: transportValue,
  };
  if (transportValue === "stdio") {
    if (server.command) {
      config.command = server.command;
    }
    if (server.args && server.args.length > 0) {
      config.args = [...server.args];
    }
    const mergedEnv = buildResolvedStringMap(
      server.env,
      server.envRefs,
      redactValues,
    );
    if (Object.keys(mergedEnv).length > 0) {
      config.env = mergedEnv;
    }
  } else {
    if (server.url) {
      config.url = server.url;
    }
    const mergedHeaders = buildResolvedStringMap(
      server.headers,
      server.headerRefs,
      redactValues,
    );
    if (Object.keys(mergedHeaders).length > 0) {
      config.headers = mergedHeaders;
    }
  }
  return config;
}

/**
 * 将单条 MCP 服务配置渲染为 DeepSeek Harness 块级 `- insert: # prompthub` 行数组。
 *
 * @param server - 标准化后的 MCP 服务配置
 * @param redactValues - 是否对明文环境变量/请求头脱敏
 * @returns YAML 行数组
 * @throws {McpConfigError} 当服务名超出 DSH 字符规则或使用不支持的 `sse` 传输协议时抛出异常
 */
export function renderDshInsertBlock(
  server: McpServerConfig,
  redactValues: boolean,
): string[] {
  const entry = toDshMcpEntryObject(server, redactValues);
  const transportValue = String(entry.transport);
  const lines: string[] = [
    DSH_MANAGED_INSERT_MARK,
    `    - id: prompthub-mcp-${server.name}`,
    `      name: ${JSON.stringify(DSH_MCP_PLUGIN_NAME)}`,
    "      config:",
    `        serverName: ${JSON.stringify(server.name)}`,
    `        transport: ${JSON.stringify(transportValue)}`,
  ];

  if (transportValue === "stdio") {
    if (typeof entry.command === "string") {
      lines.push(`        command: ${JSON.stringify(entry.command)}`);
    }
    if (Array.isArray(entry.args) && entry.args.length > 0) {
      lines.push(`        args: ${JSON.stringify(entry.args)}`);
    }
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      appendYamlStringMap(
        lines,
        "        ",
        "env",
        entry.env as Record<string, string>,
      );
    }
  } else {
    if (typeof entry.url === "string") {
      lines.push(`        url: ${JSON.stringify(entry.url)}`);
    }
    if (
      entry.headers &&
      typeof entry.headers === "object" &&
      !Array.isArray(entry.headers)
    ) {
      appendYamlStringMap(
        lines,
        "        ",
        "headers",
        entry.headers as Record<string, string>,
      );
    }
  }

  return lines;
}

/**
 * 递归脱敏 YAML AST 中 `env` / `headers` 映射的明文字面量。
 *
 * @param node - YAML AST 节点
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function redactYamlSecretMaps(node: unknown): void {
  if (isSeq(node)) {
    for (const item of node.items) {
      redactYamlSecretMaps(item);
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
    if ((keyName === "env" || keyName === "headers") && isMap(pair.value)) {
      for (const entry of pair.value.items) {
        if (
          isPair(entry) &&
          isScalar(entry.value) &&
          typeof entry.value.value === "string" &&
          getMcpEnvReferences(entry.value.value).length === 0
        ) {
          entry.value.value = MCP_REDACTED_VALUE;
        }
      }
      continue;
    }
    redactYamlSecretMaps(pair.value);
  }
}

/**
 * 对 DeepSeek Harness 补丁文本中的 `env` 与 `headers` 明文值执行脱敏。
 *
 * @param content - 原始补丁 YAML 文本
 * @returns 脱敏后的 YAML 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactDshMcpYamlContent(content: string): string {
  if (content.trim().length === 0) {
    return content;
  }
  try {
    const doc = parseDocument(content);
    if (doc.errors.length > 0) {
      return "[MCP content redacted]";
    }
    redactYamlSecretMaps(doc.contents);
    return doc.toString();
  } catch {
    return "[MCP content redacted]";
  }
}

/**
 * 发现 `$DSH_HOME` 下全部已初始化的补丁文件路径（优先 `profiles/desktop` 与 `profiles/web`，
 * 无 profile 时回退旧版 `$DSH_HOME/config.yaml`）。
 *
 * @param dshRootDir - `$DSH_HOME` 根目录绝对路径
 * @returns 补丁文件绝对路径数组
 * @throws {never} 本函数不主动抛出异常
 */
export function discoverDshPatchFiles(dshRootDir: string): string[] {
  const profilesDir = path.join(dshRootDir, "profiles");
  const found: string[] = [];
  if (fs.existsSync(profilesDir)) {
    try {
      const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
      const names = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => {
          if (left === "desktop") return -1;
          if (right === "desktop") return 1;
          if (left === "web") return -1;
          if (right === "web") return 1;
          return left.localeCompare(right);
        });
      for (const name of names) {
        const patchPath = path.join(profilesDir, name, "cordis.patch.yml");
        if (fs.existsSync(patchPath)) {
          found.push(patchPath);
        }
      }
    } catch {
      // 目录不可读时安全回退
    }
  }
  if (found.length > 0) {
    return found;
  }
  const legacyConfig = path.join(dshRootDir, "config.yaml");
  if (fs.existsSync(legacyConfig)) {
    return [legacyConfig];
  }
  return [path.join(profilesDir, "web", "cordis.patch.yml")];
}
