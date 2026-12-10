import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
  isStrictMcpEnvReference,
  MCP_REDACTED_VALUE,
  McpConfigError,
  parseMcpJsonConfigContent,
  toOpenCodeMcpEntry,
} from "@prompthub/shared/utils/mcp-config";
import { redactMcpJsonValue } from "@prompthub/shared/utils/mcp-config-redaction";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  redactSensitiveTraeArgs,
  redactSensitiveTraeUrl,
} from "./mcp-trae-redact";

const DEVECO_MCP_ROOT_KEY = "mcp";
const DEVECO_OWNED_KEYS = [
  "type",
  "transport",
  "command",
  "environment",
  "url",
  "headers",
  "enabled",
] as const;
const DEVECO_OWNED_KEY_SET: ReadonlySet<string> = new Set(DEVECO_OWNED_KEYS);

/**
 * 判断目标类型是否为 DevEco Code（`<devecoDir>/deveco.json` 顶层 `"mcp"` 映射，复用 OpenCode 格式）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"deveco"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isDevecoMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "deveco"> {
  return target === "deveco";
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
 * 严格解析 DevEco Code `deveco.json` / `deveco.jsonc` / `config.json` 对象并校验根节点与顶层 `"mcp"` 均为对象映射；
 * 损坏 JSON 一律 fail-closed 抛出错误且不回显可能包含明文凭据的原文件内容。
 *
 * @param content - 原始配置文件文本
 * @returns 已校验的根对象映射
 * @throws {McpConfigError} 当 JSON 语法损坏或根节点/`mcp` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseDevecoJsonObject(content: string): Record<string, unknown> {
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = parseMcpJsonConfigContent(body);
  } catch {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "DevEco Code deveco.json JSON 语法损坏，已拒绝读写以保护原文件",
    );
  }
  if (!isPlainObject(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "DevEco Code deveco.json 根节点必须为 JSON 对象",
    );
  }
  const servers = parsed[DEVECO_MCP_ROOT_KEY];
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "DevEco Code deveco.json 的 mcp 必须为对象映射",
    );
  }
  return parsed;
}

/**
 * 将 PromptHub 规范 MCP 服务投影为 DevEco Code（OpenCode 兼容）原生 `"mcp"` 条目：
 * - 完整复用 `toOpenCodeMcpEntry`（`stdio` → `type: "local"` + `command: string[]` + `environment?`；
 *   `streamable-http`/`sse` → `type: "remote"` + `url` + `headers?`）；
 * - 脱敏模式下额外对 `command` 敏感参数与 `url` 凭据打码，保证预览与脱敏载荷零明文泄露。
 *
 * @param server - MCP 服务配置
 * @param redactValues - 是否开启敏感值脱敏
 * @returns DevEco Code 原生条目对象
 * @throws {McpConfigError} 当缺少必填 `command` 或 `url` 时抛出异常
 */
export function toDevecoMcpEntryObject(
  server: McpServerConfig,
  redactValues: boolean,
): Record<string, unknown> {
  if (server.transport === "stdio") {
    const command = server.command?.trim();
    if (!command) {
      throw new McpConfigError(
        "INVALID_SERVER_CONFIG",
        `DevEco Code MCP 服务 "${server.name}" 缺少有效的 stdio command`,
      );
    }
  } else {
    const url = server.url?.trim();
    if (!url) {
      throw new McpConfigError(
        "INVALID_SERVER_CONFIG",
        `DevEco Code MCP 服务 "${server.name}" 缺少有效的远端 url`,
      );
    }
  }

  const entry = toOpenCodeMcpEntry(server, "deveco", { redactValues });
  if (redactValues) {
    if (Array.isArray(entry.command) && entry.command.length > 1) {
      const stringCommand = entry.command.filter(
        (item): item is string => typeof item === "string",
      );
      if (stringCommand.length > 1) {
        const redactedArgs = redactSensitiveTraeArgs(stringCommand.slice(1));
        entry.command = [stringCommand[0], ...(redactedArgs ?? [])];
      }
    }
    if (typeof entry.url === "string") {
      entry.url = redactSensitiveTraeUrl(entry.url) ?? entry.url;
    }
  }
  return entry;
}

/**
 * 列出 DevEco Code 配置文件顶层 `"mcp"` 中所有服务名。
 *
 * @param content - 配置文件文本
 * @returns 服务名列表
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcp` 非对象映射时抛出异常
 */
export function listMcpServerNamesInDevecoJson(content: string): string[] {
  const parsed = parseDevecoJsonObject(content);
  const servers = parsed[DEVECO_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return [];
  }
  return Object.keys(servers);
}

/**
 * 读取 DevEco Code 配置文件中全部 `"mcp"` 条目，供导入器消费。
 *
 * @param content - 配置文件文本
 * @returns `serverName -> entry` 映射
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcp` 非对象映射时抛出异常
 */
export function readAllDevecoMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const parsed = parseDevecoJsonObject(content);
  const servers = parsed[DEVECO_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return {};
  }
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!isPlainObject(entry)) {
      continue;
    }
    result[name] = structuredClone(entry);
  }
  return result;
}

/**
 * 读取 DevEco Code 配置中指定服务的受管字段投影，供同步基线摘要比对；
 * 仅提取 OpenCode/DevEco 受管键（`type`/`transport`/`command`/`environment`/`url`/`headers`/`enabled`），
 * 忽略其他非受管用户扩展键，与 `toDevecoMcpEntryObject` 保持对称。
 *
 * @param content - 配置文件文本
 * @param serverName - 服务名
 * @returns 受管字段投影对象或 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcp` 非对象映射时抛出异常
 */
export function readDevecoMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseDevecoJsonObject(content);
  const servers = parsed[DEVECO_MCP_ROOT_KEY];
  if (!isPlainObject(servers)) {
    return null;
  }
  const entry = servers[serverName];
  if (!isPlainObject(entry)) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of DEVECO_OWNED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      projected[key] = structuredClone(entry[key]);
    }
  }
  return projected;
}

/**
 * 提取 DevEco Code 配置中指定条目上除受管键之外的全部非受管用户扩展字段
 * （如 `timeout`、`oauth`、自定义元数据等），供暂停撤回时经主密钥加密存入 `mcp_secrets`，
 * 并在恢复重投时无损合回。
 *
 * @param content - 配置文件文本
 * @param serverName - 服务名
 * @returns 非受管扩展字段深拷贝映射；无扩展字段或条目不存在时返回 `null`
 * @throws {McpConfigError} 当 JSON 语法损坏或 `mcp` 非对象映射时抛出异常
 */
export function readDevecoMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const parsed = parseDevecoJsonObject(content);
  const servers = parsed[DEVECO_MCP_ROOT_KEY];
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
    if (DEVECO_OWNED_KEY_SET.has(key)) {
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
 * 将选中 MCP 服务无损合并写入 DevEco Code 配置文件的顶层 `"mcp"` 映射：
 * - 完整保留前导 UTF-8 BOM、顶层非 `mcp` 旁项键（`$schema`/`provider`/`model`/`small_model`/`agent`/`permission` 等）
 *   与同级其他用户服务；
 * - 保留托管条目上的非受管用户扩展字段，并在暂停恢复时合回加密存储的扩展字段；
 * - 覆盖前清理旧传输/冲突受管键，严格对齐 OpenCode `local`/`remote` 格式。
 *
 * @param existingContent - 原配置文件文本
 * @param servers - 待写入 MCP 服务列表
 * @param restoredExtraFieldsByServerName - 可选暂停恢复的非受管扩展字段映射
 * @returns 合并后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏、`mcp` 或同名条目非对象映射时抛出异常
 */
export function mergeDevecoMcpJson(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseDevecoJsonObject(body);
  let targetServers: Record<string, unknown>;
  const existingServers = parsed[DEVECO_MCP_ROOT_KEY];
  if (isPlainObject(existingServers)) {
    targetServers = { ...existingServers };
  } else {
    targetServers = {};
  }

  for (const server of servers) {
    const desired = toDevecoMcpEntryObject(server, false);
    const existingRaw = targetServers[server.name];
    const nextEntry: Record<string, unknown> = {};

    if (existingRaw !== undefined) {
      if (!isPlainObject(existingRaw)) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `DevEco Code deveco.json 中 mcp.${server.name} 不是有效对象，已拒绝覆盖`,
        );
      }
      for (const [key, value] of Object.entries(existingRaw)) {
        if (DEVECO_OWNED_KEY_SET.has(key)) {
          continue;
        }
        nextEntry[key] = structuredClone(value);
      }
    }

    const restoredExtras = restoredExtraFieldsByServerName?.get(server.name);
    if (restoredExtras) {
      for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
        if (DEVECO_OWNED_KEY_SET.has(extraKey)) {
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
    [DEVECO_MCP_ROOT_KEY]: targetServers,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 从 DevEco Code 配置文件顶层 `"mcp"` 映射中移除指定服务名，无损保留前导 BOM、
 * 顶层旁项键（`provider`/`model`/`small_model` 等）与同级其他用户服务。
 *
 * @param existingContent - 原配置文件文本
 * @param serverNames - 待移除服务名数组
 * @returns 移除后的 JSON 文本
 * @throws {McpConfigError} 当原 JSON 损坏或 `mcp` 非对象映射时抛出异常
 */
export function removeDevecoMcpJsonServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = parseDevecoJsonObject(body);
  const existingServers = parsed[DEVECO_MCP_ROOT_KEY];
  if (!isPlainObject(existingServers)) {
    return existingContent;
  }
  const removalSet = new Set(serverNames);
  const remaining: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(existingServers)) {
    if (!removalSet.has(name)) {
      remaining[name] = entry;
    }
  }
  const nextRoot: Record<string, unknown> = {
    ...parsed,
    [DEVECO_MCP_ROOT_KEY]: remaining,
  };
  return `${bom}${JSON.stringify(nextRoot, null, 2)}\n`;
}

/**
 * 对字符串键值表执行严格引用脱敏：仅保留纯 `isStrictMcpEnvReference` 引用，
 * 其余标量值（含数字/布尔/混拼密钥）一律替换为 `[REDACTED]`。
 *
 * @param rawMap - 原始键值映射
 * @returns 脱敏后的键值映射
 * @throws {never} 本函数不主动抛出异常
 */
function redactStrictReferenceRecord(
  rawMap: Record<string, unknown>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawMap)) {
    if (typeof value === "string" && isStrictMcpEnvReference(value)) {
      redacted[key] = value;
    } else {
      redacted[key] = MCP_REDACTED_VALUE;
    }
  }
  return redacted;
}

/**
 * 对 DevEco Code 配置文件文本执行全量明文凭据脱敏返回给调用方（IPC/CLI/预览）：
 * - 对 `environment`、`headers` 执行纯引用脱敏；
 * - 对 `command` 敏感参数与 `url` 凭据打码；
 * - 对条目非受管扩展字段与顶层旁项键中敏感字段递归打码，无损保留前导 BOM。
 *
 * @param content - 已生成的配置文件文本
 * @returns 脱敏后的 JSON 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactDevecoMcpJsonContent(content: string): string {
  const { bom, body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return content;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseDevecoJsonObject(body);
  } catch {
    return content;
  }

  const redactedRoot: Record<string, unknown> = {};
  for (const [topKey, topValue] of Object.entries(parsed)) {
    if (topKey !== DEVECO_MCP_ROOT_KEY) {
      const wrapped = redactMcpJsonValue(
        { [topKey]: topValue },
        MCP_REDACTED_VALUE,
        isStrictMcpEnvReference,
      ) as Record<string, unknown>;
      redactedRoot[topKey] = wrapped[topKey];
      continue;
    }
    if (!isPlainObject(topValue)) {
      redactedRoot[topKey] = topValue;
      continue;
    }
    const redactedServers: Record<string, unknown> = {};
    for (const [serverName, rawEntry] of Object.entries(topValue)) {
      if (!isPlainObject(rawEntry)) {
        redactedServers[serverName] = rawEntry;
        continue;
      }
      const redactedEntry: Record<string, unknown> = {};
      for (const [fieldKey, fieldValue] of Object.entries(rawEntry)) {
        if (
          (fieldKey === "environment" || fieldKey === "headers") &&
          isPlainObject(fieldValue)
        ) {
          redactedEntry[fieldKey] = redactStrictReferenceRecord(fieldValue);
        } else if (fieldKey === "command" && Array.isArray(fieldValue)) {
          const stringParts = fieldValue.filter(
            (item): item is string => typeof item === "string",
          );
          if (stringParts.length > 1) {
            const redactedArgs = redactSensitiveTraeArgs(stringParts.slice(1));
            redactedEntry[fieldKey] = [stringParts[0], ...(redactedArgs ?? [])];
          } else {
            redactedEntry[fieldKey] = fieldValue;
          }
        } else if (fieldKey === "url" && typeof fieldValue === "string") {
          redactedEntry[fieldKey] =
            redactSensitiveTraeUrl(fieldValue) ?? fieldValue;
        } else {
          const wrappedField = redactMcpJsonValue(
            { [fieldKey]: fieldValue },
            MCP_REDACTED_VALUE,
            isStrictMcpEnvReference,
          ) as Record<string, unknown>;
          redactedEntry[fieldKey] = wrappedField[fieldKey];
        }
      }
      redactedServers[serverName] = redactedEntry;
    }
    redactedRoot[topKey] = redactedServers;
  }

  return `${bom}${JSON.stringify(redactedRoot, null, 2)}\n`;
}

/**
 * 构建 DevEco Code `deveco.json` 的脱敏预览文本（所有明文凭据已打码，零明文泄露）。
 *
 * @param servers - 待预览 MCP 服务列表
 * @returns 脱敏后的预览 JSON 文本
 * @throws {McpConfigError} 当服务缺少必填 `command` 或 `url` 时抛出异常
 */
export function buildDevecoMcpPreview(servers: McpServerConfig[]): string {
  const mcp: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    mcp[server.name] = toDevecoMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [DEVECO_MCP_ROOT_KEY]: mcp }, null, 2)}\n`;
}
