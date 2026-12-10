import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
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

const ALMA_MCP_ROOT_KEY = "mcpServers";
const ALMA_TRANSPORT_SSE = "sse";
const ALMA_OWNED_KEYS = [
  "type",
  "transport",
  "url",
  "headers",
  "command",
  "args",
  "env",
] as const;
const ALMA_OWNED_KEY_SET: ReadonlySet<string> = new Set(ALMA_OWNED_KEYS);

/**
 * 判断目标类型是否为 Alma（`~/.config/alma/mcp.json` 顶层 `mcpServers`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"alma"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isAlmaMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "alma"> {
  return target === "alma";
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
 * 严格解析 Alma `mcp.json` 对象并校验根节点与 `mcpServers` 均为对象映射；
 * 损坏 JSON 一律 fail-closed 抛出错误且不回显可能包含明文凭据的原文件内容。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 已校验的根对象映射
 * @throws {McpConfigError} 当 JSON 语法损坏或根节点/`mcpServers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseAlmaJsonObject(content: string): Record<string, unknown> {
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
      "Alma mcp.json JSON 语法损坏，已拒绝读写以保护原文件",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Alma mcp.json 根节点必须为 JSON 对象",
    );
  }
  const servers = parsed[ALMA_MCP_ROOT_KEY];
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Alma mcp.json 的 mcpServers 必须为对象映射",
    );
  }
  return parsed;
}

/**
 * 合并字面量与引用键值表：脱敏模式下仅放行 `isStrictMcpEnvReference` 纯环境变量引用，
 * 纯明文与混拼字面量（如 `${PREFIX}_sk_secret`、`Bearer ${TOKEN}:raw`）一律打码。
 *
 * @param literals - 字面量键值表
 * @param refs - 引用键值表
 * @param redactValues - 是否开启脱敏
 * @returns 合并后的键值表
 * @throws {never} 本函数不主动抛出异常
 */
function buildAlmaStringMap(
  literals: Record<string, string> | undefined,
  refs: Record<string, string> | undefined,
  redactValues: boolean,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(literals ?? {})) {
    if (redactValues && !isStrictMcpEnvReference(value)) {
      merged[key] = MCP_REDACTED_VALUE;
    } else {
      merged[key] = value;
    }
  }
  for (const [key, value] of Object.entries(refs ?? {})) {
    if (redactValues && !isStrictMcpEnvReference(value)) {
      merged[key] = MCP_REDACTED_VALUE;
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * 将标准化 `McpServerConfig` 映射为 Alma `mcp.json` 原生条目形状（严格对齐 Magpie `fmtAlma`）：
 * - `stdio`：`{ command, args, env? }`（不写 `type` 或 `transport`）；
 * - `streamable-http`：`{ url, headers? }`（不写 `transport`，Alma 默认优先以 streamable HTTP 连接远程 URL）；
 * - `sse`：`{ url, headers?, transport: "sse" }`。
 *
 * @param server - 标准化 MCP 服务配置
 * @param redactValues - 是否对明文凭据、混拼字面量、URL 凭据与敏感 args 脱敏
 * @returns Alma `mcpServers` 条目对象
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`
 */
export function toAlmaMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "Alma MCP 服务名称不能为空");
  }

  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    if (server.command) {
      entry.command = server.command;
    }
    const args = [...(server.args ?? [])];
    if (redactValues) {
      entry.args = redactSensitiveTraeArgs(args);
    } else {
      entry.args = args;
    }
    const envMap = buildAlmaStringMap(server.env, server.envRefs, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
    return entry;
  }

  if (server.url) {
    if (redactValues) {
      entry.url = redactSensitiveTraeUrl(server.url);
    } else {
      entry.url = server.url;
    }
  }
  const headersMap = buildAlmaStringMap(
    server.headers,
    server.headerRefs,
    redactValues,
  );
  if (Object.keys(headersMap).length > 0) {
    entry.headers = headersMap;
  }
  if (server.transport === ALMA_TRANSPORT_SSE) {
    entry.transport = ALMA_TRANSPORT_SSE;
  }
  return entry;
}

/**
 * 列出 Alma `mcp.json` 中 `mcpServers` 下已存在的全部服务名。
 *
 * @param content - `mcp.json` 文本
 * @returns 服务名列表
 * @throws {McpConfigError} 当 JSON 语法损坏、根节点非法或 `mcpServers` 非对象映射时抛出异常
 */
export function listMcpServerNamesInAlmaJson(content: string): string[] {
  const parsed = parseAlmaJsonObject(content);
  const servers = parsed[ALMA_MCP_ROOT_KEY];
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
 * 读取 Alma `mcp.json` 中全部 `mcpServers` 条目并规范化为通用导入器形状：
 * - 当条目同时包含 `url` 与 `command` 时优先识别为远程服务（对齐 Magpie `fmtAlma`）；
 * - 远程条目仅在 `transport === "sse"` 时识别为 `sse`，其余识别为 `streamable-http`；
 * - 过滤非受管布尔或非规范 `oauth` 避免拖垮同文件其余服务导入。
 *
 * @param content - `mcp.json` 文本
 * @returns `serverName -> normalizedEntry` 映射
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAllAlmaMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const parsed = parseAlmaJsonObject(content);
  const servers = parsed[ALMA_MCP_ROOT_KEY];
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
    if (typeof value.url === "string" && value.url.trim().length > 0) {
      delete normalized.command;
      delete normalized.args;
      if (value.transport === ALMA_TRANSPORT_SSE) {
        normalized.type = ALMA_TRANSPORT_SSE;
        normalized.transport = ALMA_TRANSPORT_SSE;
      } else {
        normalized.type = "streamable-http";
        delete normalized.transport;
      }
    }
    result[name] = normalized;
  }
  return result;
}

/**
 * 读取 Alma `mcp.json` 中指定服务的受管传输字段投影，供同步基线摘要比对；
 * 仅提取 `fmtAlma` 受管传输键（`type`/`transport`/`url`/`headers`/`command`/`args`/`env`），
 * 忽略 `disabled`/`timeout`/`oauth` 等非受管用户扩展键，与 `toAlmaMcpEntryObject` 保持对称，
 * 同时确保外部篡改或残留的旧 `type` 字段能被 `sync-check` 及时检出并在覆盖时清理。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 受管字段投影对象或 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAlmaMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseAlmaJsonObject(content);
  const servers = parsed[ALMA_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return null;
  }
  const entry = servers[serverName];
  if (!isPlainObject(entry)) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of ALMA_OWNED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      projected[key] = structuredClone(entry[key]);
    }
  }
  return projected;
}

/**
 * 提取 Alma `mcp.json` 中指定条目上除 `fmtAlma` 受管传输键之外的全部非受管用户扩展字段
 * （如 `disabled`、`timeout`、`oauth`、`description`、`autoApprove` 等），
 * 供暂停撤回时写入本地加密凭据库 `mcp_secrets`，并在恢复时无损合回。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 非受管扩展字段深拷贝映射；无扩展字段或条目不存在时返回 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAlmaMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseAlmaJsonObject(content);
  const servers = parsed[ALMA_MCP_ROOT_KEY];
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
    if (ALMA_OWNED_KEY_SET.has(key)) {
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
 * 将选中 MCP 服务无损合并写入 Alma `mcp.json` 的顶层 `mcpServers` 映射：
 * - 完整保留前导 BOM、顶层非 `mcpServers` 旁项键与同级其他用户服务；
 * - 保留托管条目上的非传输用户扩展字段（如 `disabled`、`timeout`、`oauth`），并在暂停恢复时合回解密后的扩展字段；
 * - 覆盖前清理旧传输残留字段，严格对齐 `fmtAlma` 格式。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param servers - 待写入 MCP 服务列表
 * @param restoredExtraFieldsByServerName - 可选暂停恢复的非传输扩展字段映射
 * @returns 合并后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏、`mcpServers` 或同名条目非对象映射时抛出异常
 */
export function mergeAlmaMcpJson(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseAlmaJsonObject(body);
  let targetServers: Record<string, unknown>;
  const existingServers = parsed[ALMA_MCP_ROOT_KEY];
  if (isPlainObject(existingServers)) {
    targetServers = { ...existingServers };
  } else {
    targetServers = {};
  }

  for (const server of servers) {
    const desired = toAlmaMcpEntryObject(server, false);
    const existingRaw = targetServers[server.name];
    const nextEntry: Record<string, unknown> = {};

    if (existingRaw !== undefined) {
      if (!isPlainObject(existingRaw)) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `Alma mcp.json 中 mcpServers.${server.name} 不是有效对象，已拒绝覆盖`,
        );
      }
      for (const [key, value] of Object.entries(existingRaw)) {
        if (ALMA_OWNED_KEY_SET.has(key)) {
          continue;
        }
        nextEntry[key] = structuredClone(value);
      }
    }

    const restoredExtras = restoredExtraFieldsByServerName?.get(server.name);
    if (restoredExtras) {
      for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
        if (ALMA_OWNED_KEY_SET.has(extraKey)) {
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
    [ALMA_MCP_ROOT_KEY]: targetServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 从 Alma `mcp.json` 的 `mcpServers` 中移除指定服务名，保留顶层其他键与同级用户服务。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function removeAlmaMcpJsonServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseAlmaJsonObject(body);
  const existingServers = parsed[ALMA_MCP_ROOT_KEY];
  if (!isPlainObject(existingServers)) {
    return `${bom}${JSON.stringify(parsed, null, 2)}\n`;
  }
  const nextServers: Record<string, unknown> = { ...existingServers };
  for (const name of serverNames) {
    delete nextServers[name];
  }
  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [ALMA_MCP_ROOT_KEY]: nextServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 生成 Alma `mcp.json` 脱敏预览片段（仅放行纯环境变量引用）。
 *
 * @param servers - 待预览 MCP 服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`
 */
export function buildAlmaMcpPreview(servers: McpServerConfig[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    mcpServers[server.name] = toAlmaMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [ALMA_MCP_ROOT_KEY]: mcpServers }, null, 2)}\n`;
}

/**
 * 对整份 Alma `mcp.json` 执行凭据脱敏：
 * 同时覆盖 `mcpServers` 中的 `env`/`headers`、URL/args 凭据及文档旁项敏感键（含数字/布尔标量），
 * 严守 `isStrictMcpEnvReference` 纯引用规则；解析失败时返回安全占位串。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 脱敏后的 JSON 文本
 * @throws {never} 解析失败时返回安全占位串
 */
export function redactAlmaMcpJsonContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const parsed = parseAlmaJsonObject(body);
    const redacted = redactMcpJsonValue(
      parsed,
      MCP_REDACTED_VALUE,
      isStrictMcpEnvReference,
    ) as Record<string, unknown>;
    const servers = redacted[ALMA_MCP_ROOT_KEY];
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
