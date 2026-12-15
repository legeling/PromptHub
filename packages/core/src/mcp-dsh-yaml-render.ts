import fs from "node:fs";
import path from "node:path";

import {
  isPair,
  isScalar,
  parseDocument,
  type Pair,
  type YAMLMap,
} from "yaml";
import type { McpServerConfig } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  redactSecretStringValue,
  redactYamlSensitiveNodes,
} from "./mcp-yaml-redact";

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
 * 判断一行是否为 YAML 文档起始标记 `---`（允许末尾带注释）。
 *
 * @param line - 单行文本
 * @returns 是否为有效文档头
 * @throws {never} 本函数不主动抛出异常
 */
export function isYamlDocumentStart(line: string): boolean {
  if (!line.startsWith("---")) {
    return false;
  }
  const rest = line.slice(3);
  if (rest.length === 0) {
    return true;
  }
  if (rest[0] !== " " && rest[0] !== "\t") {
    return false;
  }
  const trimmed = rest.trim();
  return trimmed.length === 0 || trimmed.startsWith("#");
}

/**
 * 读取 YAML Map 中指定键对应的键值对节点。
 *
 * @param mapNode - YAML Map 节点
 * @param keyName - 键名
 * @returns 匹配的 `Pair` 或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function getYamlMapPair(mapNode: YAMLMap, keyName: string): Pair | undefined {
  for (const pair of mapNode.items) {
    if (isPair(pair) && isScalar(pair.key) && String(pair.key.value) === keyName) {
      return pair;
    }
  }
  return undefined;
}

/**
 * 读取 YAML Map 中指定键的值节点。
 *
 * @param mapNode - YAML Map 节点
 * @param keyName - 键名
 * @returns 对应值节点或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function getYamlMapEntry(mapNode: YAMLMap, keyName: string): unknown {
  const pair = getYamlMapPair(mapNode, keyName);
  if (!pair) {
    return undefined;
  }
  return pair.value;
}

/**
 * 计算字符偏移在行块文本中对应的 0 基行号。
 *
 * @param text - 块文本
 * @param offset - 字符偏移
 * @returns 0 基行号
 * @throws {never} 本函数不主动抛出异常
 */
export function lineNumberAtOffset(text: string, offset: number): number {
  let line = 0;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

/**
 * 读取未知 YAML 节点的 `range` 数组。
 *
 * @param node - AST 节点
 * @returns 字符范围数组或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function getNodeRange(node: unknown): readonly number[] | undefined {
  if (node && typeof node === "object" && "range" in node) {
    const candidate = (node as { range?: unknown }).range;
    if (Array.isArray(candidate)) {
      return candidate as number[];
    }
  }
  return undefined;
}

/**
 * 根据 YAML AST 节点 `range` 计算其内容自身的精确结束行（开区间），
 * 回退所有尾部空白与换行，绝不包含后续注释行或同级兄弟字段。
 *
 * @param text - 行块完整文本
 * @param range - AST 节点字节范围 `[start, valueEnd, nodeEnd]`
 * @returns 精确结束行号（开区间）；范围无效时返回 `-1`
 * @throws {never} 本函数不主动抛出异常
 */
export function getNodeEndLineExclusive(
  text: string,
  range: readonly number[] | null | undefined,
): number {
  if (!Array.isArray(range) || range.length < 2) {
    return -1;
  }
  const start = range[0];
  let end = Math.min(range[1], text.length);
  while (
    end > start &&
    (text[end - 1] === "\n" ||
      text[end - 1] === "\r" ||
      text[end - 1] === " " ||
      text[end - 1] === "\t")
  ) {
    end -= 1;
  }
  if (end <= start) {
    return lineNumberAtOffset(text, start) + 1;
  }
  return lineNumberAtOffset(text, end - 1) + 1;
}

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
 * 合并字面量与引用键值表，脱敏模式下仅保留纯 `${VAR}` 占位引用。
 *
 * @param literals - 字面量键值表
 * @param refs - 环境变量引用键值表
 * @param redactValues - 是否对非纯引用值脱敏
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
    result[key] = redactSecretStringValue(value, redactValues);
  }
  for (const [key, value] of Object.entries(refs ?? {})) {
    result[key] = redactSecretStringValue(value, redactValues);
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
 * 对 DeepSeek Harness 补丁文本中的 `env`、`headers` 与旁项常见凭据键明文值执行脱敏。
 *
 * @param content - 原始补丁 YAML 文本
 * @returns 脱敏后的 YAML 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactDshMcpYamlContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const doc = parseDocument(body);
    if (doc.errors.length > 0) {
      return "[MCP content redacted]";
    }
    redactYamlSensitiveNodes(doc.contents);
    return `${bom}${doc.toString()}`;
  } catch {
    return "[MCP content redacted]";
  }
}

/**
 * 发现 `$DSH_HOME` 下全部已初始化的补丁文件路径（优先 `profiles/desktop` 与 `profiles/web`，
 * 无 profile 时回退旧版 `$DSH_HOME/config.yaml`）。
 *
 * @param dshRootDir - `$DSH_HOME` 根目录绝对路径
 * @param targetPlatform - 目标操作系统平台（默认当前运行平台）
 * @returns 补丁文件绝对路径数组
 * @throws {never} 本函数不主动抛出异常
 */
export function discoverDshPatchFiles(
  dshRootDir: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string[] {
  let pathApi = path.posix;
  if (targetPlatform === "win32") {
    pathApi = path.win32;
  }
  const canProbeHostFilesystem =
    targetPlatform === process.platform ||
    (targetPlatform !== "win32" && process.platform !== "win32");
  const profilesDir = pathApi.join(dshRootDir, "profiles");
  const found: string[] = [];
  if (canProbeHostFilesystem && fs.existsSync(profilesDir)) {
    try {
      const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
      const names = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => {
          if (left === "desktop") {
            return -1;
          }
          if (right === "desktop") {
            return 1;
          }
          if (left === "web") {
            return -1;
          }
          if (right === "web") {
            return 1;
          }
          return left.localeCompare(right);
        });
      for (const name of names) {
        const patchPath = pathApi.join(profilesDir, name, "cordis.patch.yml");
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
  const legacyConfig = pathApi.join(dshRootDir, "config.yaml");
  if (canProbeHostFilesystem && fs.existsSync(legacyConfig)) {
    return [legacyConfig];
  }
  return [pathApi.join(profilesDir, "web", "cordis.patch.yml")];
}

/**
 * 解析 `$DSH_HOME` 下首选的 MCP 补丁文件绝对路径：
 * 优先命中真实存在的 `profiles/desktop/cordis.patch.yml`、`profiles/web/cordis.patch.yml`、
 * 其他已初始化 profile 或旧版 `config.yaml`；全部不存在时回退默认 `profiles/web/cordis.patch.yml`。
 *
 * @param dshRootDir - `$DSH_HOME` 根目录绝对路径
 * @param targetPlatform - 目标操作系统平台（默认当前运行平台）
 * @returns 首选 MCP 配置文件绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function discoverDshMcpConfigPath(
  dshRootDir: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  return discoverDshPatchFiles(dshRootDir, targetPlatform)[0];
}
