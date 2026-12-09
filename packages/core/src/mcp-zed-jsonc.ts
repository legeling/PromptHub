import {
  applyEdits,
  modify,
  parse as parseJsonc,
  type FormattingOptions,
  type ParseError,
} from "jsonc-parser";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import { removeSingleJsoncServerProperty } from "./mcp-trae-jsonc-remove";
import {
  redactSensitiveTraeArgs,
  redactSensitiveTraeUrl,
  redactTraeMcpJsoncContent,
} from "./mcp-trae-redact";
import { redactSecretStringValue } from "./mcp-yaml-redact";

const ZED_MCP_ROOT_KEY = "context_servers";
const ZED_OWNED_TRANSPORT_KEYS = [
  "command",
  "args",
  "env",
  "url",
  "headers",
] as const;
const ZED_OWNED_TRANSPORT_KEY_SET: ReadonlySet<string> = new Set(
  ZED_OWNED_TRANSPORT_KEYS,
);

/**
 * 判断两个 JSON 兼容值是否语义深相等，用于在值未变时跳过 JSONC AST 改写以保留注释与排版。
 *
 * @param left - 左侧值
 * @param right - 右侧值
 * @returns 语义完全相等返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isJsonValueDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== typeof right ||
    left === null ||
    right === null ||
    typeof left !== "object"
  ) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false;
    }
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!isJsonValueDeepEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) {
      return false;
    }
    if (!isJsonValueDeepEqual(leftRecord[key], rightRecord[key])) {
      return false;
    }
  }
  return true;
}

/**
 * 规范化 Zed 旧式嵌套 `command: { path, args, env }` 配置条目为扁平 `command`/`args`/`env` 形状；
 * 若本身已是新式扁平写法或缺少有效 `command.path` 则原样返回。
 *
 * @param entry - 原始 `context_servers` 条目对象
 * @returns 规范化后的条目对象
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeZedLegacyEntryRecord(
  entry: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !entry.command ||
    typeof entry.command !== "object" ||
    Array.isArray(entry.command)
  ) {
    return entry;
  }
  const legacyCommand = entry.command as Record<string, unknown>;
  if (
    typeof legacyCommand.path !== "string" ||
    legacyCommand.path.trim().length === 0
  ) {
    return entry;
  }
  const normalized: Record<string, unknown> = {
    ...entry,
    command: legacyCommand.path,
  };
  if (Array.isArray(legacyCommand.args)) {
    normalized.args = legacyCommand.args;
  }
  if (
    legacyCommand.env &&
    typeof legacyCommand.env === "object" &&
    !Array.isArray(legacyCommand.env)
  ) {
    normalized.env = legacyCommand.env;
  }
  return normalized;
}
const JSONC_FORMATTING_OPTIONS: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: "\n",
};

/**
 * 判断目标类型是否为 Zed 编辑器原生 MCP 目标（`zed`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"zed"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isZedMcpTarget(target: McpTargetKind): target is "zed" {
  return target === "zed";
}

/**
 * 严格解析 Zed `settings.json` JSONC 配置文件
 *（允许 `//` 与 `/* *\/` 注释及尾随逗号；语法损坏、非对象根或非法 `context_servers` 均 fail-closed 抛错）。
 *
 * @param content - 原始 JSONC 文本
 * @returns 顶层配置对象
 * @throws {McpConfigError} 当 JSONC 语法损坏、根节点非对象或 `context_servers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseZedJsoncDocument(content: string): Record<string, unknown> {
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return {};
  }

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(body, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `Zed settings.json JSONC 语法损坏（错误码 ${errors[0].error}，偏移 ${errors[0].offset}）`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Zed settings.json 根节点必须为 JSON 对象",
    );
  }
  const record = parsed as Record<string, unknown>;
  const servers = record[ZED_MCP_ROOT_KEY];
  if (
    servers !== undefined &&
    (servers === null || typeof servers !== "object" || Array.isArray(servers))
  ) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "Zed settings.json 的 context_servers 必须为对象映射",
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
function buildZedStringMap(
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
 * 将标准化 `McpServerConfig` 映射为 Zed 原生 `context_servers.<name>` 条目对象：
 * - 本地 Stdio 仅输出 `command` / 可选 `args` / 可选 `env`（不含 `type` / `source` / `cwd`）；
 * - 远程 Streamable HTTP 仅输出 `url` / 可选 `headers`（不含 `type`）；
 * - Zed 不支持旧式 SSE 传输协议，遇到 `sse` 时 fail-closed 抛出 `UNSUPPORTED_TRANSPORT`。
 *
 * @param server - 标准化后的 MCP 服务配置
 * @param redactValues - 是否对明文凭据、URL 凭据与敏感 args flag 执行脱敏
 * @returns Zed 原生 `context_servers` 条目对象
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`；当传输协议为 `sse` 时抛出 `UNSUPPORTED_TRANSPORT`
 */
export function toZedMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "Zed MCP 服务名称不能为空");
  }
  if (server.transport === "sse") {
    throw new McpConfigError(
      "UNSUPPORTED_TRANSPORT",
      `Zed 暂不支持 sse 传输协议（请改用 stdio 或 streamable-http）: ${server.name}`,
    );
  }
  const entry: Record<string, unknown> = {};
  if (server.transport === "stdio") {
    if (server.command) {
      entry.command = server.command;
    }
    if (server.args && server.args.length > 0) {
      if (redactValues) {
        entry.args = redactSensitiveTraeArgs(server.args);
      } else {
        entry.args = [...server.args];
      }
    }
    const envMap = buildZedStringMap(server.env, server.envRefs, redactValues);
    if (Object.keys(envMap).length > 0) {
      entry.env = envMap;
    }
  } else {
    if (server.url) {
      if (redactValues) {
        entry.url = redactSensitiveTraeUrl(server.url);
      } else {
        entry.url = server.url;
      }
    }
    const headersMap = buildZedStringMap(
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
 * 列出 Zed `settings.json` 中 `context_servers` 下已存在的全部服务名。
 *
 * @param content - JSONC 文件文本
 * @returns 服务名数组
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `context_servers` 非对象映射时抛出异常
 */
export function listMcpServerNamesInZedJsonc(content: string): string[] {
  const root = parseZedJsoncDocument(content);
  const servers = root[ZED_MCP_ROOT_KEY];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return [];
  }
  return Object.keys(servers);
}

/**
 * 读取 Zed `settings.json` 中全部 `context_servers` 条目映射，同时兼容旧式嵌套
 * `command: { path, args, env }` 写法便于导入与状态展示。
 *
 * @param content - JSONC 文件文本
 * @returns `serverName -> entry` 映射
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `context_servers` 非对象映射时抛出异常
 */
export function readAllZedMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const root = parseZedJsoncDocument(content);
  const servers = root[ZED_MCP_ROOT_KEY];
  const result: Record<string, Record<string, unknown>> = {};
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return result;
  }
  for (const [name, rawEntry] of Object.entries(
    servers as Record<string, unknown>,
  )) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      continue;
    }
    result[name] = normalizeZedLegacyEntryRecord(
      rawEntry as Record<string, unknown>,
    );
  }
  return result;
}

/**
 * 提取 Zed `settings.json` 中指定服务名上除受管传输键（`command`/`args`/`env`/`url`/`headers`）
 * 之外的全部扩展字段（如 `enabled`/`timeout`/`oauth`/`settings`），供暂停撤回时快照保存并在恢复时无损合回。
 *
 * @param content - JSONC 文件文本
 * @param serverName - 服务名
 * @returns 扩展字段深拷贝映射；若服务不存在或无扩展字段则返回 `null`
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `context_servers` 非对象映射时抛出异常
 */
export function readZedMcpEntryExtraFields(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const root = parseZedJsoncDocument(content);
  const servers = root[ZED_MCP_ROOT_KEY];
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return null;
  }
  const rawEntry = (servers as Record<string, unknown>)[serverName];
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return null;
  }
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(
    rawEntry as Record<string, unknown>,
  )) {
    if (ZED_OWNED_TRANSPORT_KEY_SET.has(key)) {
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
 * 读取 Zed `settings.json` 中指定服务名的受管传输字段投影，供同步基线摘要比对：
 * 仅提取 Zed 协议传输键（`command`/`args`/`env`/`url`/`headers`），从而在保留用户
 * `enabled`/`settings`/`timeout`/`oauth` 等扩展字段的同时保持同步状态精准。
 *
 * @param content - JSONC 文件文本
 * @param serverName - 服务名
 * @returns 传输字段投影对象或 `null`
 * @throws {McpConfigError} 当 JSONC 语法损坏或 `context_servers` 非对象映射时抛出异常
 */
export function readZedMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const entries = readAllZedMcpEntries(content);
  const entry = entries[serverName];
  if (!entry) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of ZED_OWNED_TRANSPORT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(entry, key)) {
      projected[key] = entry[key];
    }
  }
  return projected;
}

/**
 * 使用 `jsonc-parser` 增量补丁将选中 MCP 服务合并写入 Zed `settings.json` 的 `context_servers`：
 * - 完整保留文件前导 BOM、行/块注释、尾随逗号、非 `context_servers` 编辑器配置与同级用户服务；
 * - 若目标服务已存在，按字段级增量更新传输键（`command`/`args`/`env`/`url`/`headers`）并清理切换传输后的陈旧键，
 *   完整保留用户在该条目上的 `enabled`/`settings`/`timeout`/`oauth` 等扩展字段与同行注释。
 *
 * @param existingContent - 现有 JSONC 文本
 * @param servers - 待写入 MCP 服务列表
 * @returns 合并后的合法 JSONC 文本
 * @throws {McpConfigError} 当原有 JSONC 损坏、服务名为空或存在不支持的 `sse` 服务时抛出异常
 */
export function mergeZedMcpJsonc(
  existingContent: string,
  servers: McpServerConfig[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsedRoot = parseZedJsoncDocument(body);

  let text = "{\n}\n";
  if (body.trim().length > 0) {
    text = body;
  }

  let existingServersMap: Record<string, unknown> = {};
  const rawExistingServers = parsedRoot[ZED_MCP_ROOT_KEY];
  if (
    rawExistingServers &&
    typeof rawExistingServers === "object" &&
    !Array.isArray(rawExistingServers)
  ) {
    existingServersMap = rawExistingServers as Record<string, unknown>;
  }

  for (const server of servers) {
    const freshEntry = toZedMcpEntryObject(server, false);
    const restoredExtras = restoredExtraFieldsByServerName?.get(server.name);
    const existingEntry = existingServersMap[server.name];
    if (
      existingEntry &&
      typeof existingEntry === "object" &&
      !Array.isArray(existingEntry)
    ) {
      const existingRecord = existingEntry as Record<string, unknown>;
      for (const key of ZED_OWNED_TRANSPORT_KEYS) {
        if (Object.prototype.hasOwnProperty.call(freshEntry, key)) {
          if (
            Object.prototype.hasOwnProperty.call(existingRecord, key) &&
            isJsonValueDeepEqual(existingRecord[key], freshEntry[key])
          ) {
            continue;
          }
          const edits = modify(
            text,
            [ZED_MCP_ROOT_KEY, server.name, key],
            freshEntry[key],
            { formattingOptions: JSONC_FORMATTING_OPTIONS },
          );
          text = applyEdits(text, edits);
        } else if (Object.prototype.hasOwnProperty.call(existingRecord, key)) {
          const edits = modify(
            text,
            [ZED_MCP_ROOT_KEY, server.name, key],
            undefined,
            { formattingOptions: JSONC_FORMATTING_OPTIONS },
          );
          text = applyEdits(text, edits);
        }
      }
      if (restoredExtras) {
        for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
          if (ZED_OWNED_TRANSPORT_KEY_SET.has(extraKey)) {
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(existingRecord, extraKey)) {
            continue;
          }
          const edits = modify(
            text,
            [ZED_MCP_ROOT_KEY, server.name, extraKey],
            extraValue,
            { formattingOptions: JSONC_FORMATTING_OPTIONS },
          );
          text = applyEdits(text, edits);
        }
      }
      continue;
    }

    const mergedFreshEntry: Record<string, unknown> = {};
    if (restoredExtras) {
      for (const [extraKey, extraValue] of Object.entries(restoredExtras)) {
        if (!ZED_OWNED_TRANSPORT_KEY_SET.has(extraKey)) {
          mergedFreshEntry[extraKey] = structuredClone(extraValue);
        }
      }
    }
    for (const [key, value] of Object.entries(freshEntry)) {
      mergedFreshEntry[key] = value;
    }

    const edits = modify(
      text,
      [ZED_MCP_ROOT_KEY, server.name],
      mergedFreshEntry,
      {
        formattingOptions: JSONC_FORMATTING_OPTIONS,
      },
    );
    text = applyEdits(text, edits);
  }

  parseZedJsoncDocument(text);

  if (!text.endsWith("\n")) {
    return `${bom}${text}\n`;
  }
  return `${bom}${text}`;
}

/**
 * 基于 JSONC AST 从 Zed `settings.json` 的 `context_servers` 中精准移除指定服务名，
 * 完整保留原文件注释、其他编辑器配置与其余 `context_servers` 条目，并在返回前执行二次解析校验。
 *
 * @param existingContent - 现有 JSONC 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的合法 JSONC 文本
 * @throws {McpConfigError} 当原有 JSONC 损坏或 `context_servers` 非对象映射时抛出异常
 */
export function removeZedMcpJsoncServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  parseZedJsoncDocument(body);

  if (body.trim().length === 0) {
    return `${bom}{\n}\n`;
  }

  let text = body;
  for (const serverName of serverNames) {
    text = removeSingleJsoncServerProperty(text, ZED_MCP_ROOT_KEY, serverName);
  }

  parseZedJsoncDocument(text);

  if (!text.endsWith("\n")) {
    return `${bom}${text}\n`;
  }
  return `${bom}${text}`;
}

/**
 * 生成 Zed `settings.json` `context_servers` 脱敏预览文本（纯 `${VAR}` 保留，其余明文与 URL/args 凭据统一打码）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务名为空或使用不支持的 `sse` 协议时抛出异常
 */
export function buildZedMcpPreview(servers: McpServerConfig[]): string {
  const contextServers: Record<string, unknown> = {};
  for (const server of servers) {
    contextServers[server.name] = toZedMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [ZED_MCP_ROOT_KEY]: contextServers }, null, 2)}\n`;
}

/**
 * 对 Zed JSONC 文本执行全量凭据脱敏并保留注释与排版；语法损坏时返回安全占位串。
 *
 * @param content - 原始 JSONC 文本
 * @returns 脱敏后的 JSONC 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactZedMcpJsoncContent(content: string): string {
  return redactTraeMcpJsoncContent(content);
}
