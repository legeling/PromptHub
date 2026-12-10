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

const DROID_MCP_ROOT_KEY = "mcpServers";
const DROID_OWNED_SIMPLE_KEYS = [
  "type",
  "transport",
  "url",
  "headers",
  "command",
  "args",
  "env",
  "enabledTools",
  "disabledTools",
  "toolTimeoutSec",
] as const;
const DROID_OWNED_SIMPLE_KEY_SET: ReadonlySet<string> = new Set(
  DROID_OWNED_SIMPLE_KEYS,
);
const DROID_MANAGED_OAUTH_KEYS = ["clientId", "clientSecret"] as const;
const DROID_MANAGED_OAUTH_KEY_SET: ReadonlySet<string> = new Set(
  DROID_MANAGED_OAUTH_KEYS,
);

/**
 * 判断目标类型是否为 Factory Droid CLI（`<rootDir>/mcp.json` 顶层 `mcpServers`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"droid"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isDroidMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "droid"> {
  return target === "droid";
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
 * 严格解析 Factory Droid `mcp.json` 对象并校验根节点与 `mcpServers` 均为对象映射；
 * 损坏 JSON 一律 fail-closed 抛出错误且不回显可能包含明文凭据的原文件内容。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 已校验的根对象映射
 * @throws {McpConfigError} 当 JSON 语法损坏或根节点/`mcpServers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseDroidJsonObject(content: string): Record<string, unknown> {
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
      "Droid mcp.json JSON 语法损坏，已拒绝读写以保护原文件",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Droid mcp.json 根节点必须为 JSON 对象",
    );
  }
  const servers = parsed[DROID_MCP_ROOT_KEY];
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Droid mcp.json 的 mcpServers 必须为对象映射",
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
function buildDroidStringMap(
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
 * 构建 Factory Droid 受管 `oauth` 对象；脱敏模式下仅放行 `isStrictMcpEnvReference` 纯引用，
 * 其余 `clientSecret` 明文与混拼字面量一律打码为 `[REDACTED]`。
 *
 * @param oauth - 标准化 MCP OAuth 对象
 * @param redactValues - 是否开启脱敏
 * @returns 规范化后的 `oauth` 对象或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function buildDroidOAuthObject(
  oauth: McpServerConfig["oauth"],
  redactValues: boolean,
): Record<string, string> | undefined {
  if (!oauth) {
    return undefined;
  }
  const output: Record<string, string> = {};
  if (oauth.clientId !== undefined) {
    output.clientId = oauth.clientId;
  }
  if (oauth.clientSecret !== undefined) {
    if (redactValues && !isStrictMcpEnvReference(oauth.clientSecret)) {
      output.clientSecret = MCP_REDACTED_VALUE;
    } else {
      output.clientSecret = oauth.clientSecret;
    }
  }
  return output;
}

/**
 * 从磁盘条目的 `oauth` 字段提取受管标准键（`clientId`/`clientSecret` 或空对象 `{}`）；
 * 布尔开关（如 Factory 原生 `oauth: false`）及纯非规范用户对象（如 `{ client_id, client_secret }`）返回 `undefined`。
 *
 * @param value - 磁盘条目中的原始 `oauth` 值
 * @returns 受管 OAuth 投影或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function projectDroidManagedOAuth(
  value: unknown,
): Record<string, string> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const projected: Record<string, string> = {};
  let hasManagedKey = false;
  for (const key of DROID_MANAGED_OAUTH_KEYS) {
    const field = value[key];
    if (typeof field === "string") {
      projected[key] = field;
      hasManagedKey = true;
    }
  }
  if (hasManagedKey) {
    return projected;
  }
  if (Object.keys(value).length === 0) {
    return {};
  }
  return undefined;
}

/**
 * 从磁盘条目的 `oauth` 字段提取非受管扩展部分：
 * - 布尔开关（如 `oauth: false`）完整保留原值；
 * - 对象映射保留除 `clientId`/`clientSecret` 之外的用户扩展键（如 `client_id`/`client_secret`/`scope`）。
 *
 * @param value - 磁盘条目中的原始 `oauth` 值
 * @returns 非受管扩展值或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function extractDroidExtraOAuth(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    return structuredClone(value);
  }
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entryValue] of Object.entries(value)) {
    if (DROID_MANAGED_OAUTH_KEY_SET.has(key)) {
      continue;
    }
    extras[key] = structuredClone(entryValue);
    count += 1;
  }
  if (count === 0) {
    return undefined;
  }
  return extras;
}

/**
 * 将标准化 `McpServerConfig` 映射为 Factory Droid `mcp.json` 原生条目形状
 * （对齐 `docs.factory.ai/cli/configuration/mcp` 与 Claude `fmtClaude` 规范）：
 * - `stdio`：`{ type: "stdio", command, args, env?, enabledTools?, disabledTools?, toolTimeoutSec?, oauth? }`；
 * - `streamable-http`：`{ type: "http", url, headers?, enabledTools?, disabledTools?, toolTimeoutSec?, oauth? }`；
 * - `sse`：`{ type: "sse", url, headers?, enabledTools?, disabledTools?, toolTimeoutSec?, oauth? }`。
 *
 * @param server - 标准化 MCP 服务配置
 * @param redactValues - 是否对明文凭据、混拼字面量、URL 凭据、敏感 args 与 `oauth.clientSecret` 脱敏
 * @returns Droid `mcpServers` 条目对象
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`
 */
export function toDroidMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "Droid MCP 服务名称不能为空");
  }

  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    entry.type = "stdio";
    if (server.command) {
      entry.command = server.command;
    }
    const args = [...(server.args ?? [])];
    if (redactValues) {
      entry.args = redactSensitiveTraeArgs(args);
    } else {
      entry.args = args;
    }
    const envMap = buildDroidStringMap(server.env, server.envRefs, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
  } else {
    if (server.transport === "sse") {
      entry.type = "sse";
    } else {
      entry.type = "http";
    }
    if (server.url) {
      if (redactValues) {
        entry.url = redactSensitiveTraeUrl(server.url);
      } else {
        entry.url = server.url;
      }
    }
    const headersMap = buildDroidStringMap(
      server.headers,
      server.headerRefs,
      redactValues,
    );
    if (Object.keys(headersMap).length > 0) {
      entry.headers = headersMap;
    }
  }

  if (server.enabledTools !== undefined) {
    entry.enabledTools = [...server.enabledTools];
  }
  if (server.disabledTools !== undefined) {
    entry.disabledTools = [...server.disabledTools];
  }
  if (server.toolTimeoutSec !== undefined) {
    entry.toolTimeoutSec = server.toolTimeoutSec;
  }
  const oauthObject = buildDroidOAuthObject(server.oauth, redactValues);
  if (oauthObject !== undefined) {
    entry.oauth = oauthObject;
  }
  return entry;
}

/**
 * 列出 Factory Droid `mcp.json` 中 `mcpServers` 下已存在的全部服务名。
 *
 * @param content - `mcp.json` 文本
 * @returns 服务名列表
 * @throws {McpConfigError} 当 JSON 语法损坏、根节点非法或 `mcpServers` 非对象映射时抛出异常
 */
export function listMcpServerNamesInDroidJson(content: string): string[] {
  const parsed = parseDroidJsonObject(content);
  const servers = parsed[DROID_MCP_ROOT_KEY];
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
 * 读取 Factory Droid `mcp.json` 中全部 `mcpServers` 条目并规范化为通用导入器形状
 * （`type: "http"` 映射为 `streamable-http`，`type: "sse"` 映射为 `sse`，`stdio` 保留 `command`/`args`/`env`）。
 *
 * @param content - `mcp.json` 文本
 * @returns `serverName -> normalizedEntry` 映射
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readAllDroidMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const parsed = parseDroidJsonObject(content);
  const servers = parsed[DROID_MCP_ROOT_KEY];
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
      if (value.type === "sse" || value.transport === "sse") {
        normalized.type = "sse";
      } else {
        normalized.type = "streamable-http";
      }
    }
    result[name] = normalized;
  }
  return result;
}

/**
 * 读取 Factory Droid `mcp.json` 中指定服务的受管字段投影，供同步基线摘要比对；
 * 仅提取受管传输与原生选项键（`enabledTools`/`disabledTools`/`toolTimeoutSec` 及受管 `oauth`），
 * 忽略 `disabled`/`timeout`/`oauth: false` 等非受管用户扩展键，与 `toDroidMcpEntryObject` 保持字段对称。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 受管字段投影对象或 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readDroidMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseDroidJsonObject(content);
  const servers = parsed[DROID_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return null;
  }
  const entry = servers[serverName];
  if (!isPlainObject(entry)) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of DROID_OWNED_SIMPLE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      projected[key] = structuredClone(entry[key]);
    }
  }
  const managedOAuth = projectDroidManagedOAuth(entry.oauth);
  if (managedOAuth !== undefined) {
    projected.oauth = managedOAuth;
  }
  return projected;
}

/**
 * 提取 Factory Droid `mcp.json` 中指定条目上除受管字段之外的全部非受管用户扩展字段
 * （如 `disabled`、`timeout`、`oauth: false`、非规范 `oauth` 键、`description` 等），
 * 供暂停撤回时写入本地加密凭据库 `mcp_secrets`，并在恢复时无损合回。
 *
 * @param content - `mcp.json` 文本
 * @param serverName - 服务名
 * @returns 非受管扩展字段深拷贝映射；无扩展字段或条目不存在时返回 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function readDroidMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseDroidJsonObject(content);
  const servers = parsed[DROID_MCP_ROOT_KEY];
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
    if (DROID_OWNED_SIMPLE_KEY_SET.has(key)) {
      continue;
    }
    if (key === "oauth") {
      const extraOAuth = extractDroidExtraOAuth(value);
      if (extraOAuth !== undefined) {
        extras.oauth = extraOAuth;
        count += 1;
      }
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
 * 将选中 MCP 服务无损合并写入 Factory Droid `mcp.json` 的顶层 `mcpServers` 映射：
 * - 完整保留前导 BOM、顶层非 `mcpServers` 旁项键与同级其他用户服务；
 * - 保留托管条目上的非传输用户扩展字段，并在暂停恢复时合回解密后的扩展字段；
 * - 覆盖前清理旧传输残留字段与遗留 `transport` 字段，严格对齐 `type: "stdio" | "http" | "sse"` 格式。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param servers - 待写入 MCP 服务列表
 * @param restoredExtraFieldsByServerName - 可选暂停恢复的非传输扩展字段映射
 * @returns 合并后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏、`mcpServers` 或同名条目非对象映射时抛出异常
 */
export function mergeDroidMcpJson(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseDroidJsonObject(body);
  let targetServers: Record<string, unknown>;
  const existingServers = parsed[DROID_MCP_ROOT_KEY];
  if (isPlainObject(existingServers)) {
    targetServers = { ...existingServers };
  } else {
    targetServers = {};
  }

  for (const server of servers) {
    const desired = toDroidMcpEntryObject(server, false);
    const existingRaw = targetServers[server.name];
    const nextEntry: Record<string, unknown> = {};

    if (existingRaw !== undefined) {
      if (!isPlainObject(existingRaw)) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `Droid mcp.json 中 mcpServers.${server.name} 不是有效对象，已拒绝覆盖`,
        );
      }
      for (const [key, value] of Object.entries(existingRaw)) {
        if (DROID_OWNED_SIMPLE_KEY_SET.has(key)) {
          continue;
        }
        if (key === "oauth") {
          const extraOAuth = extractDroidExtraOAuth(value);
          if (extraOAuth !== undefined) {
            nextEntry.oauth = extraOAuth;
          }
          continue;
        }
        nextEntry[key] = structuredClone(value);
      }
    }

    const restoredExtras = restoredExtraFieldsByServerName?.get(server.name);
    if (restoredExtras) {
      for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
        if (DROID_OWNED_SIMPLE_KEY_SET.has(extraKey)) {
          continue;
        }
        if (extraKey === "oauth") {
          if (!Object.prototype.hasOwnProperty.call(nextEntry, "oauth")) {
            nextEntry.oauth = structuredClone(extraValue);
          } else if (isPlainObject(nextEntry.oauth) && isPlainObject(extraValue)) {
            const currentOAuth = nextEntry.oauth;
            for (const [oauthKey, oauthValue] of Object.entries(extraValue)) {
              if (
                !DROID_MANAGED_OAUTH_KEY_SET.has(oauthKey) &&
                !Object.prototype.hasOwnProperty.call(currentOAuth, oauthKey)
              ) {
                currentOAuth[oauthKey] = structuredClone(oauthValue);
              }
            }
          }
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(nextEntry, extraKey)) {
          nextEntry[extraKey] = structuredClone(extraValue);
        }
      }
    }

    for (const [key, value] of Object.entries(desired)) {
      if (key === "oauth" && isPlainObject(value)) {
        if (isPlainObject(nextEntry.oauth)) {
          nextEntry.oauth = {
            ...nextEntry.oauth,
            ...structuredClone(value),
          };
        } else {
          nextEntry.oauth = structuredClone(value);
        }
        continue;
      }
      nextEntry[key] = value;
    }
    targetServers[server.name] = nextEntry;
  }

  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [DROID_MCP_ROOT_KEY]: targetServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 从 Factory Droid `mcp.json` 的 `mcpServers` 中移除指定服务名，保留顶层其他键与同级用户服务。
 *
 * @param existingContent - 原 `mcp.json` 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function removeDroidMcpJsonServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseDroidJsonObject(body);
  const existingServers = parsed[DROID_MCP_ROOT_KEY];
  if (!isPlainObject(existingServers)) {
    return `${bom}${JSON.stringify(parsed, null, 2)}\n`;
  }
  const nextServers: Record<string, unknown> = { ...existingServers };
  for (const name of serverNames) {
    delete nextServers[name];
  }
  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [DROID_MCP_ROOT_KEY]: nextServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 生成 Factory Droid `mcp.json` 脱敏预览片段（仅放行纯环境变量引用）。
 *
 * @param servers - 待预览 MCP 服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`
 */
export function buildDroidMcpPreview(servers: McpServerConfig[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    mcpServers[server.name] = toDroidMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [DROID_MCP_ROOT_KEY]: mcpServers }, null, 2)}\n`;
}

/**
 * 对整份 Factory Droid `mcp.json` 执行凭据脱敏：
 * 同时覆盖 `mcpServers` 中的 `env`/`headers`、URL/args 凭据及文档旁项敏感键（含数字/布尔标量），
 * 严守 `isStrictMcpEnvReference` 纯引用规则；解析失败时返回安全占位串。
 *
 * @param content - 原始 `mcp.json` 文本
 * @returns 脱敏后的 JSON 文本
 * @throws {never} 解析失败时返回安全占位串
 */
export function redactDroidMcpJsonContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  try {
    const parsed = parseDroidJsonObject(body);
    const redacted = redactMcpJsonValue(
      parsed,
      MCP_REDACTED_VALUE,
      isStrictMcpEnvReference,
    ) as Record<string, unknown>;
    const servers = redacted[DROID_MCP_ROOT_KEY];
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
