import fs from "node:fs";
import path from "node:path";

import {
  applyEdits,
  modify,
  parse as parseJsonc,
  parseTree,
  type Edit,
  type FormattingOptions,
  type Node as JsonNode,
  type ParseError,
} from "jsonc-parser";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
  MCP_REDACTED_VALUE,
  McpConfigError,
} from "@prompthub/shared/utils/mcp-config";

import {
  isPureMcpEnvReference,
  isSensitiveYamlCredentialKey,
  redactSecretStringValue,
} from "./mcp-yaml-redact";

const TRAE_MCP_ROOT_KEY = "mcpServers";
const JSONC_FORMATTING_OPTIONS: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: "\n",
};

/**
 * 判断目标类型是否为 TRAE IDE（国际版 `trae` 或国内版 `trae-cn`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 是否为 TRAE MCP 目标
 * @throws {never} 本函数不主动抛出异常
 */
export function isTraeMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "trae" | "trae-cn"> {
  return target === "trae" || target === "trae-cn";
}

/**
 * 解析 TRAE IDE / TRAE IDE CN 的用户级 `mcp.json` 绝对路径（基于各操作系统应用配置目录）。
 *
 * @param target - `"trae"` 或 `"trae-cn"`
 * @param homeDir - 用户主目录
 * @param targetPlatform - 目标操作系统
 * @param environment - 环境变量映射
 * @returns 用户级 `mcp.json` 绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveTraeMcpConfigPath(
  target: "trae" | "trae-cn",
  homeDir: string,
  targetPlatform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  let appFolder = "Trae";
  if (target === "trae-cn") {
    appFolder = "Trae CN";
  }
  if (targetPlatform === "darwin") {
    return path.join(
      homeDir,
      "Library",
      "Application Support",
      appFolder,
      "User",
      "mcp.json",
    );
  }
  if (targetPlatform === "win32") {
    const appData =
      environment.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, appFolder, "User", "mcp.json");
  }
  const configHome =
    environment.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
  return path.join(configHome, appFolder, "User", "mcp.json");
}

/**
 * 按 CodeBuddy Code 官方多路径优先级（`.mcp.json` → `mcp.json` → `~/.codebuddy.json`
 * 或 `$CODEBUDDY_CONFIG_DIR/.codebuddy.json`）发现现有用户级 MCP 配置文件；
 * 全部不存在时默认回落 `<codebuddyRootDir>/.mcp.json`，保证存量配置不迁移丢失。
 *
 * @param codebuddyRootDir - CodeBuddy 根目录绝对路径
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @returns 命中的 MCP 配置文件绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function discoverCodebuddyMcpConfigPath(
  codebuddyRootDir: string,
  homeDir: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const configuredDir = environment.CODEBUDDY_CONFIG_DIR?.trim();
  let sidecarBase = homeDir;
  if (configuredDir && !configuredDir.includes("\0")) {
    const expanded = configuredDir
      .replace(/^~/, homeDir)
      .replace(/%USERPROFILE%/gi, homeDir);
    if (path.isAbsolute(expanded)) {
      sidecarBase = expanded;
    }
  }
  const candidates = [
    path.join(codebuddyRootDir, ".mcp.json"),
    path.join(codebuddyRootDir, "mcp.json"),
    path.join(sidecarBase, ".codebuddy.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

/**
 * 严格解析 TRAE JSONC 配置文件（允许注释与尾逗号，坏语法或非法结构 fail-closed 抛错）。
 *
 * @param content - 原始 JSONC 文本
 * @returns 顶层配置对象
 * @throws {McpConfigError} 当 JSONC 语法损坏、根节点非对象或 `mcpServers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseTraeJsoncDocument(content: string): Record<string, unknown> {
  if (content.trim().length === 0) {
    return {};
  }
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `TRAE mcp.json JSONC 语法损坏（错误码 ${errors[0].error}，偏移 ${errors[0].offset}）`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "TRAE mcp.json 根节点必须为 JSON 对象",
    );
  }
  const record = parsed as Record<string, unknown>;
  const servers = record[TRAE_MCP_ROOT_KEY];
  if (
    servers !== undefined &&
    servers !== null &&
    (typeof servers !== "object" || Array.isArray(servers))
  ) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "TRAE mcp.json 的 mcpServers 必须为对象映射",
    );
  }
  return record;
}

/**
 * 合并字面量与引用键值表，脱敏模式下仅保留纯 `${VAR}` 占位引用。
 *
 * @param literals - 字面量键值表
 * @param refs - 引用键值表
 * @param redactValues - 是否开启脱敏
 * @returns 合并后的键值表
 * @throws {never} 本函数不主动抛出异常
 */
function buildTraeStringMap(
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
 * 将标准化 `McpServerConfig` 映射为 TRAE 原生 `mcpServers.<name>` 对象
 *（不含 `type`/`transport`，仅由 `command`/`url` 决定传输方式，拒绝 `sse`）。
 *
 * @param server - 标准化后的 MCP 服务配置
 * @param redactValues - 是否对明文与混合字面量凭据脱敏
 * @returns TRAE 原生 MCP 条目对象
 * @throws {McpConfigError} 当传输协议为不支持的 `sse` 时抛出 `UNSUPPORTED_TRANSPORT`
 */
export function toTraeMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (server.transport === "sse") {
    throw new McpConfigError(
      "UNSUPPORTED_TRANSPORT",
      `TRAE IDE 暂不支持 sse 传输协议（请改用 stdio 或 streamable-http）: ${server.name}`,
    );
  }
  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    if (server.command) {
      entry.command = server.command;
    }
    if (server.args && server.args.length > 0) {
      entry.args = [...server.args];
    }
    if (server.cwd) {
      entry.cwd = server.cwd;
    }
    const envMap = buildTraeStringMap(server.env, server.envRefs, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
  } else {
    if (server.url) {
      entry.url = server.url;
    }
    const headersMap = buildTraeStringMap(
      server.headers,
      server.headerRefs,
      redactValues,
    );
    if (Object.keys(headersMap).length > 0) {
      entry.headers = headersMap;
    }
  }
  return entry;
}

/**
 * 列出 TRAE JSONC 配置文件中 `mcpServers` 下已存在的全部服务名。
 *
 * @param content - JSONC 文件文本
 * @returns 服务名数组
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function listMcpServerNamesInTraeJsonc(content: string): string[] {
  const root = parseTraeJsoncDocument(content);
  const servers = root[TRAE_MCP_ROOT_KEY];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return [];
  }
  return Object.keys(servers);
}

/**
 * 读取 TRAE JSONC 配置文件中全部 `mcpServers` 条目映射。
 *
 * @param content - JSONC 文件文本
 * @returns `serverName -> entry` 映射
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAllTraeMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const root = parseTraeJsoncDocument(content);
  const servers = root[TRAE_MCP_ROOT_KEY];
  const result: Record<string, Record<string, unknown>> = {};
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return result;
  }
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[name] = entry as Record<string, unknown>;
    }
  }
  return result;
}

/**
 * 读取 TRAE JSONC 配置文件中指定服务名的条目对象。
 *
 * @param content - JSONC 文件文本
 * @param serverName - 服务名
 * @returns 服务条目对象或 `null`
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readTraeMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const entries = readAllTraeMcpEntries(content);
  return entries[serverName] ?? null;
}

/**
 * 使用 `jsonc-parser` 增量补丁将选中 MCP 服务合并写入 TRAE `mcp.json`，
 * 完整保留原文件注释、尾逗号、其他顶层字段与同级 MCP 条目。
 *
 * @param existingContent - 现有 JSONC 文本
 * @param servers - 待写入 MCP 服务列表
 * @returns 合并后的 JSONC 文本
 * @throws {McpConfigError} 当原有 JSONC 损坏或存在不支持的 `sse` 服务时抛出异常
 */
export function mergeTraeMcpJsonc(
  existingContent: string,
  servers: McpServerConfig[],
): string {
  parseTraeJsoncDocument(existingContent);
  let text = "{\n}\n";
  if (existingContent.trim().length > 0) {
    text = existingContent;
  }
  for (const server of servers) {
    const entry = toTraeMcpEntryObject(server, false);
    const edits = modify(text, [TRAE_MCP_ROOT_KEY, server.name], entry, {
      formattingOptions: JSONC_FORMATTING_OPTIONS,
    });
    text = applyEdits(text, edits);
  }
  if (!text.endsWith("\n")) {
    return `${text}\n`;
  }
  return text;
}

/**
 * 使用 `jsonc-parser` 从 TRAE `mcp.json` 中精准移除指定服务名，
 * 完整保留原文件注释、尾逗号、其他顶层字段与其余 MCP 条目。
 *
 * @param existingContent - 现有 JSONC 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 JSONC 文本
 * @throws {McpConfigError} 当原有 JSONC 损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function removeTraeMcpJsoncServers(
  existingContent: string,
  serverNames: string[],
): string {
  parseTraeJsoncDocument(existingContent);
  if (existingContent.trim().length === 0) {
    return "{\n}\n";
  }
  let text = existingContent;
  for (const serverName of serverNames) {
    const edits = modify(text, [TRAE_MCP_ROOT_KEY, serverName], undefined, {
      formattingOptions: JSONC_FORMATTING_OPTIONS,
    });
    text = applyEdits(text, edits);
  }
  if (!text.endsWith("\n")) {
    return `${text}\n`;
  }
  return text;
}

/**
 * 生成 TRAE `mcp.json` 脱敏预览文本（纯 `${VAR}` 保留，其余明文与混合值统一打码）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务使用不支持的 `sse` 协议时抛出异常
 */
export function buildTraeMcpPreview(servers: McpServerConfig[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    mcpServers[server.name] = toTraeMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [TRAE_MCP_ROOT_KEY]: mcpServers }, null, 2)}\n`;
}

/**
 * 递归收集 JSONC AST 中需要脱敏的敏感字符串值编辑点（覆盖 `env`/`headers` 与旁项凭据键）。
 *
 * @param node - JSONC AST 节点
 * @param insideSecretMap - 当前是否处于 `env`/`headers` 映射下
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
    if (
      valueNode.type === "string" &&
      typeof valueNode.value === "string" &&
      (insideSecretMap || isSensitiveYamlCredentialKey(keyName)) &&
      !isPureMcpEnvReference(valueNode.value)
    ) {
      edits.push({
        offset: valueNode.offset,
        length: valueNode.length,
        content: JSON.stringify(MCP_REDACTED_VALUE),
      });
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
 * 对 TRAE JSONC 文本执行脱敏并保留原有注释与排版；语法损坏时返回安全占位串。
 *
 * @param content - 原始 JSONC 文本
 * @returns 脱敏后的 JSONC 文本
 * @throws {never} 解析失败时返回安全占位字符串
 */
export function redactTraeMcpJsoncContent(content: string): string {
  if (content.trim().length === 0) {
    return content;
  }
  try {
    const errors: ParseError[] = [];
    const tree = parseTree(content, errors, {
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
    return applyEdits(content, edits);
  } catch {
    return "[MCP content redacted]";
  }
}
