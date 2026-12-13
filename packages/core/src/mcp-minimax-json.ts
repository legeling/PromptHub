import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
  getMcpEnvReferences,
  isStrictMcpEnvReference,
  MCP_REDACTED_VALUE,
  McpConfigError,
} from "@prompthub/shared/utils/mcp-config";
import { redactMcpJsonValue } from "@prompthub/shared/utils/mcp-config-redaction";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  redactSensitiveTraeArgs,
  redactSensitiveTraeUrl,
} from "./mcp-trae-redact";

const MINIMAX_MCP_ROOT_KEY = "mcpServers";
const MINIMAX_TRANSPORT_STDIO = "stdio";
const MINIMAX_TRANSPORT_HTTP = "http";
const MINIMAX_TRANSPORT_SSE = "sse";
const MINIMAX_BRACED_ENV_REF_PATTERN =
  /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/;
const MINIMAX_UNSUPPORTED_ENV_REF_MESSAGE =
  "MiniMax Code (mcp.json) 运行时不展开 ${NAME} 环境变量引用，请改用字面量值后再分发";

/**
 * MiniMax Code（`@minimax-ai/code 0.8.8`）受管传输与调用超时字段集合。
 * 刻意排除桌面端自写开关/元数据（`enabled`、`configured`、`builtin` 等），
 * 确保在桌面端关闭的托管条目与用户自有配置均无损保留且不误报同步冲突。
 */
const MINIMAX_OWNED_KEYS = [
  "type",
  "transport",
  "url",
  "headers",
  "command",
  "args",
  "env",
  "timeout",
] as const;
const MINIMAX_OWNED_KEY_SET: ReadonlySet<string> = new Set(MINIMAX_OWNED_KEYS);

/**
 * 判断目标类型是否为 MiniMax Code（`<dataDir>/mcp.json` 顶层 `mcpServers`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"minimax-code"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isMiniMaxCodeMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "minimax-code"> {
  return target === "minimax-code";
}

/**
 * 判断值是否为非空普通对象映射。
 *
 * @param value - 待检测值
 * @returns 是否为普通对象
 * @throws {never} 本函数不主动抛出异常
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 严格解析 MiniMax Code `mcp.json` 对象并校验根节点与 `mcpServers` 均为对象映射；
 * 损坏 JSON 一律 fail-closed 抛出错误且不回显可能包含明文凭据的原文件内容。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 已校验的根对象映射
 * @throws {McpConfigError} 当 JSON 语法损坏或根节点/`mcpServers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseMiniMaxJsonObject(content: string): Record<string, unknown> {
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "MiniMax Code mcp.json JSON 语法损坏，已拒绝读写以保护原文件",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "MiniMax Code mcp.json 根节点必须为 JSON 对象",
    );
  }
  const servers = parsed[MINIMAX_MCP_ROOT_KEY];
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "MiniMax Code mcp.json 的 mcpServers 必须为对象映射",
    );
  }
  return parsed;
}

/**
 * 校验待写入 MiniMax Code `mcp.json` 的服务不包含未展开的环境变量引用：
 * `@minimax-ai/code 0.8.8` 将 `env`、`headers`、`command`、`args`、`url` 按字面量原样透传，
 * 不展开 `${NAME}`，因此 fail-closed 拒写并给出静态错误提示（绝不回显凭据值）。
 *
 * @param server - 标准化 MCP 服务配置
 * @returns 无返回值
 * @throws {McpConfigError} 存在环境变量引用时抛出 `UNSUPPORTED_ENV_REFERENCE`
 */
function assertMiniMaxLiteralValues(server: McpServerConfig): void {
  if (server.envRefs && Object.keys(server.envRefs).length > 0) {
    throw new McpConfigError(
      "UNSUPPORTED_ENV_REFERENCE",
      MINIMAX_UNSUPPORTED_ENV_REF_MESSAGE,
    );
  }
  if (server.headerRefs && Object.keys(server.headerRefs).length > 0) {
    throw new McpConfigError(
      "UNSUPPORTED_ENV_REFERENCE",
      MINIMAX_UNSUPPORTED_ENV_REF_MESSAGE,
    );
  }
  for (const map of [server.env, server.headers]) {
    for (const value of Object.values(map ?? {})) {
      if (getMcpEnvReferences(value).length > 0) {
        throw new McpConfigError(
          "UNSUPPORTED_ENV_REFERENCE",
          MINIMAX_UNSUPPORTED_ENV_REF_MESSAGE,
        );
      }
    }
  }
  const literalFields: string[] = [];
  if (server.transport === "stdio") {
    if (server.command) {
      literalFields.push(server.command);
    }
    if (server.args) {
      literalFields.push(...server.args);
    }
  } else if (server.url) {
    literalFields.push(server.url);
  }
  for (const fieldValue of literalFields) {
    if (MINIMAX_BRACED_ENV_REF_PATTERN.test(fieldValue)) {
      throw new McpConfigError(
        "UNSUPPORTED_ENV_REFERENCE",
        MINIMAX_UNSUPPORTED_ENV_REF_MESSAGE,
      );
    }
  }
}

/**
 * 构建 MiniMax Code 字面量键值表；脱敏模式下将所有字面量值统一替换为 `[REDACTED]`。
 *
 * @param literals - 字面量键值表
 * @param redactValues - 是否开启脱敏
 * @returns 构建后的键值表
 * @throws {never} 本函数不主动抛出异常
 */
function buildMiniMaxLiteralMap(
  literals: Record<string, string> | undefined,
  redactValues: boolean,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(literals ?? {})) {
    result[key] = redactValues ? MCP_REDACTED_VALUE : value;
  }
  return result;
}

/**
 * 将标准化 `McpServerConfig` 映射为 MiniMax Code `mcp.json` 原生条目形状
 * （`@minimax-ai/code 0.8.8` Claude Code `mcpServers` 契约）：
 * - `stdio`：`{ type: "stdio", command, args, env?, timeout? }`；
 * - `streamable-http`：`{ type: "http", url, headers?, timeout? }`；
 * - `sse`：`{ type: "sse", url, headers?, timeout? }`；
 * - `toolTimeoutSec`（秒）换算为毫秒写入 `timeout`；不含 `${NAME}` 环境变量引用。
 *
 * @param server - 标准化 MCP 服务配置
 * @param redactValues - 是否对明文凭据、URL 凭据与敏感 args 脱敏
 * @returns MiniMax Code `mcpServers` 条目对象
 * @throws {McpConfigError} 当服务名/必填字段缺失或包含环境变量引用时抛出异常
 */
export function toMiniMaxMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "MiniMax Code MCP 服务名称不能为空");
  }
  assertMiniMaxLiteralValues(server);

  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    const command = server.command?.trim();
    if (!command) {
      throw new McpConfigError(
        "INVALID_SERVER_CONFIG",
        `MiniMax Code MCP 服务 "${server.name}" 缺少有效的 stdio command`,
      );
    }
    entry.type = MINIMAX_TRANSPORT_STDIO;
    entry.command = server.command;
    const args = [...(server.args ?? [])];
    entry.args = redactValues ? redactSensitiveTraeArgs(args) : args;
    const envMap = buildMiniMaxLiteralMap(server.env, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
  } else {
    const url = server.url?.trim();
    if (!url) {
      throw new McpConfigError(
        "INVALID_SERVER_CONFIG",
        `MiniMax Code MCP 服务 "${server.name}" 缺少有效的远端 url`,
      );
    }
    entry.type =
      server.transport === "sse"
        ? MINIMAX_TRANSPORT_SSE
        : MINIMAX_TRANSPORT_HTTP;
    entry.url = redactValues
      ? (redactSensitiveTraeUrl(server.url ?? url) ?? url)
      : server.url;
    const headersMap = buildMiniMaxLiteralMap(server.headers, redactValues);
    if (Object.keys(headersMap).length > 0) {
      entry.headers = headersMap;
    }
  }

  if (
    typeof server.toolTimeoutSec === "number" &&
    Number.isFinite(server.toolTimeoutSec) &&
    server.toolTimeoutSec >= 0
  ) {
    entry.timeout = Math.round(server.toolTimeoutSec * 1000);
  }
  return entry;
}

/**
 * 列出 MiniMax Code `mcp.json` 中 `mcpServers` 下已存在的全部服务名。
 *
 * @param content - `mcp.json` 文本
 * @returns 服务名列表
 * @throws {McpConfigError} 当 JSON 语法损坏、根节点非法或 `mcpServers` 非对象映射时抛出异常
 */
export function listMcpServerNamesInMiniMaxJson(content: string): string[] {
  const parsed = parseMiniMaxJsonObject(content);
  const servers = parsed[MINIMAX_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return [];
  }
  const names: string[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (name.trim().length > 0 && isPlainObject(value)) {
      names.push(name);
    }
  }
  return names;
}

/**
 * 读取 MiniMax Code `mcp.json` 中全部 `mcpServers` 条目并规范化为通用导入器形状：
 * - `type: "http"` 映射为 `streamable-http`，`type: "sse"` 映射为 `sse`，`stdio` 保留 `command`/`args`/`env`；
 * - 毫秒级 `timeout` 换算为秒级 `toolTimeoutSec`；保留 `enabled` 开关供导入器识别启用态；
 * - 过滤非规范 `oauth` 字段避免拖垮同文件其余服务导入。
 *
 * @param content - `mcp.json` 文本
 * @returns `serverName -> normalizedEntry` 映射
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAllMiniMaxMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const parsed = parseMiniMaxJsonObject(content);
  const servers = parsed[MINIMAX_MCP_ROOT_KEY];
  const result: Record<string, Record<string, unknown>> = {};
  if (!isPlainObject(servers)) {
    return result;
  }
  for (const [name, value] of Object.entries(servers)) {
    if (name.trim().length === 0 || !isPlainObject(value)) {
      continue;
    }
    const normalized: Record<string, unknown> = { ...value };
    if (typeof normalized.oauth === "boolean") {
      delete normalized.oauth;
    } else if (
      isPlainObject(normalized.oauth) &&
      Object.keys(normalized.oauth).length > 0 &&
      !Object.prototype.hasOwnProperty.call(normalized.oauth, "clientId") &&
      !Object.prototype.hasOwnProperty.call(normalized.oauth, "clientSecret")
    ) {
      delete normalized.oauth;
    }
    if (
      typeof value.timeout === "number" &&
      Number.isFinite(value.timeout) &&
      value.timeout >= 0
    ) {
      normalized.toolTimeoutSec = value.timeout / 1000;
    }
    if (typeof value.url === "string" && value.url.trim().length > 0) {
      delete normalized.command;
      delete normalized.args;
      if (
        value.type === MINIMAX_TRANSPORT_SSE ||
        value.transport === MINIMAX_TRANSPORT_SSE
      ) {
        normalized.type = MINIMAX_TRANSPORT_SSE;
      } else {
        normalized.type = "streamable-http";
      }
      delete normalized.transport;
    }
    result[name] = normalized;
  }
  return result;
}

/**
 * 读取 MiniMax Code `mcp.json` 中指定服务的受管字段投影，供同步基线摘要比对；
 * 仅提取受管键（`type`/`transport`/`url`/`headers`/`command`/`args`/`env`/`timeout`），
 * 忽略 MiniMax Code Desktop 自写的 `enabled`/`configured`/`builtin` 及其他用户元数据。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 受管字段投影对象或 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readMiniMaxMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseMiniMaxJsonObject(content);
  const servers = parsed[MINIMAX_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return null;
  }
  const entry = servers[serverName];
  if (!isPlainObject(entry)) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of MINIMAX_OWNED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      projected[key] = structuredClone(entry[key]);
    }
  }
  return projected;
}

/**
 * 提取 MiniMax Code `mcp.json` 中指定条目上除受管键之外的全部非受管扩展字段
 * （如 `enabled`、`configured`、`builtin`、自定义元数据等），
 * 供暂停撤回时写入本地加密凭据库 `mcp_secrets`，并在恢复时无损合回。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 非受管扩展字段深拷贝映射；无扩展字段或条目不存在时返回 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readMiniMaxMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseMiniMaxJsonObject(content);
  const servers = parsed[MINIMAX_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return null;
  }
  const entry = servers[serverName];
  if (!isPlainObject(entry)) {
    return null;
  }
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(entry)) {
    if (MINIMAX_OWNED_KEY_SET.has(key)) {
      continue;
    }
    extras[key] = structuredClone(value);
    count += 1;
  }
  return count > 0 ? extras : null;
}

/**
 * 将选中 MCP 服务无损合并写入 MiniMax Code `mcp.json` 的顶层 `mcpServers` 映射：
 * - 完整保留前导 BOM、顶层非 `mcpServers` 旁项键与同级其他用户服务；
 * - 无损保留托管条目上的非受管字段（如桌面端自写的 `enabled`/`configured`/`builtin`），
 *   并在暂停恢复时合回加密存储的扩展字段；
 * - 覆盖前清理旧传输残留键，严格对齐 Claude Code `mcpServers` 契约。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param servers - 待写入 MCP 服务列表
 * @param restoredExtraFieldsByServerName - 可选暂停恢复的非受管扩展字段映射
 * @returns 合并后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏、`mcpServers` 或同名条目非对象映射，或含环境变量引用时抛出异常
 */
export function mergeMiniMaxMcpJson(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseMiniMaxJsonObject(body);
  const existingServers = parsed[MINIMAX_MCP_ROOT_KEY];
  const targetServers: Record<string, unknown> = isPlainObject(existingServers)
    ? { ...existingServers }
    : {};

  for (const server of servers) {
    const desired = toMiniMaxMcpEntryObject(server, false);
    const existingRaw = targetServers[server.name];
    const nextEntry: Record<string, unknown> = {};

    if (existingRaw !== undefined) {
      if (!isPlainObject(existingRaw)) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `MiniMax Code mcp.json 中 mcpServers.${server.name} 不是有效对象，已拒绝覆盖`,
        );
      }
      for (const [key, value] of Object.entries(existingRaw)) {
        if (MINIMAX_OWNED_KEY_SET.has(key)) {
          continue;
        }
        nextEntry[key] = structuredClone(value);
      }
    }

    const restoredExtras = restoredExtraFieldsByServerName?.get(server.name);
    if (restoredExtras) {
      for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
        if (MINIMAX_OWNED_KEY_SET.has(extraKey)) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(nextEntry, extraKey)) {
          nextEntry[extraKey] = structuredClone(extraValue);
        }
      }
    }

    for (const [key, value] of Object.entries(desired)) {
      nextEntry[key] = value;
    }
    targetServers[server.name] = nextEntry;
  }

  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [MINIMAX_MCP_ROOT_KEY]: targetServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 从 MiniMax Code `mcp.json` 的 `mcpServers` 中移除指定服务名，
 * 无损保留前导 BOM、顶层其他键与同级用户服务。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function removeMiniMaxMcpJsonServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseMiniMaxJsonObject(body);
  const existingServers = parsed[MINIMAX_MCP_ROOT_KEY];
  if (!isPlainObject(existingServers)) {
    return `${bom}${JSON.stringify(parsed, null, 2)}\n`;
  }
  const nextServers: Record<string, unknown> = { ...existingServers };
  for (const name of serverNames) {
    delete nextServers[name];
  }
  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [MINIMAX_MCP_ROOT_KEY]: nextServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 生成 MiniMax Code `mcp.json` 脱敏预览片段（所有字面量凭据已打码）。
 *
 * @param servers - 待预览 MCP 服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务配置非法或含环境变量引用时抛出异常
 */
export function buildMiniMaxMcpPreview(servers: McpServerConfig[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    mcpServers[server.name] = toMiniMaxMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [MINIMAX_MCP_ROOT_KEY]: mcpServers }, null, 2)}\n`;
}

/**
 * 对整份 MiniMax Code `mcp.json` 执行凭据脱敏：
 * 同时覆盖 `mcpServers` 中的 `env`/`headers`、URL/args 凭据及文档旁项敏感键，
 * 保留前导 BOM；解析失败时返回安全占位串。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 脱敏后的 JSON 文本
 * @throws {never} 解析失败时返回安全占位串
 */
export function redactMiniMaxMcpJsonContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const parsed = parseMiniMaxJsonObject(body);
    const redacted = redactMcpJsonValue(
      parsed,
      MCP_REDACTED_VALUE,
      isStrictMcpEnvReference,
    ) as Record<string, unknown>;
    const servers = redacted[MINIMAX_MCP_ROOT_KEY];
    if (isPlainObject(servers)) {
      for (const entry of Object.values(servers)) {
        if (!isPlainObject(entry)) {
          continue;
        }
        if (typeof entry.url === "string") {
          entry.url = redactSensitiveTraeUrl(entry.url);
        }
        if (
          Array.isArray(entry.args) &&
          entry.args.every((item) => typeof item === "string")
        ) {
          entry.args = redactSensitiveTraeArgs(entry.args);
        }
      }
    }
    return `${bom}${JSON.stringify(redacted, null, 2)}\n`;
  } catch {
    return "[MCP content redacted]";
  }
}
