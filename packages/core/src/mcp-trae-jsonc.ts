import fs from "node:fs";
import path from "node:path";

import {
  applyEdits,
  modify,
  parse as parseJsonc,
  type FormattingOptions,
  type ParseError,
} from "jsonc-parser";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { removeSingleTraeServerFromJsonc } from "./mcp-trae-jsonc-remove";
import {
  redactSensitiveTraeArgs,
  redactSensitiveTraeUrl,
  redactTraeMcpJsoncContent,
} from "./mcp-trae-redact";
import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import { redactSecretStringValue } from "./mcp-yaml-redact";
import { resolvePlatformEnvironmentRootDir } from "./platform-paths";

export { redactTraeMcpJsoncContent };

export const CODEBUDDY_PLATFORM_ID = "codebuddy";
export const CODEBUDDY_MCP_PRIMARY_FILE_NAME = ".mcp.json";
export const CODEBUDDY_MCP_FALLBACK_FILE_NAME = "mcp.json";
export const CODEBUDDY_MCP_SIDECAR_FILE_NAME = ".codebuddy.json";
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
    return path.posix.join(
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
      environment.APPDATA?.trim() ||
      path.win32.join(homeDir, "AppData", "Roaming");
    return path.win32.join(appData, appFolder, "User", "mcp.json");
  }
  const configHome =
    environment.XDG_CONFIG_HOME?.trim() || path.posix.join(homeDir, ".config");
  return path.posix.join(configHome, appFolder, "User", "mcp.json");
}

/**
 * 按 CodeBuddy Code 官方多路径优先级返回受控用户级 MCP 候选路径有序列表：
 * `[<codebuddyRootDir>/.mcp.json, <codebuddyRootDir>/mcp.json, <sidecarBase>/.codebuddy.json]`。
 * 当用户显式配置了自定义根目录或有效环境变量根目录（`rootConfigured === true`）时，
 * `sidecarBase` 固定为 `codebuddyRootDir`，绝不回落至 `homeDir/.codebuddy.json`；
 * 否则优先取通过安全校验的环境变量根目录，未命中时再回落至 `homeDir`。
 *
 * @param codebuddyRootDir - CodeBuddy 根目录绝对路径
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param rootConfigured - 是否已通过覆盖项或环境变量显式配置根目录
 * @param targetPlatform - 目标操作系统平台（默认当前运行平台）
 * @returns 按优先级排列的 3 个受控 MCP 配置文件候选绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveCodebuddyMcpCandidatePaths(
  codebuddyRootDir: string,
  homeDir: string,
  environment: NodeJS.ProcessEnv = process.env,
  rootConfigured = false,
  targetPlatform: NodeJS.Platform = process.platform,
): string[] {
  let sidecarBase = homeDir;
  if (rootConfigured) {
    sidecarBase = codebuddyRootDir;
  } else {
    const codebuddyPlatform = getPlatformById(CODEBUDDY_PLATFORM_ID);
    if (codebuddyPlatform) {
      const resolvedEnvRoot = resolvePlatformEnvironmentRootDir(
        codebuddyPlatform,
        targetPlatform,
        environment,
        homeDir,
      );
      if (resolvedEnvRoot) {
        sidecarBase = resolvedEnvRoot;
      }
    }
  }

  let joinPath = path.posix.join;
  if (targetPlatform === "win32") {
    joinPath = path.win32.join;
  }

  return [
    joinPath(codebuddyRootDir, CODEBUDDY_MCP_PRIMARY_FILE_NAME),
    joinPath(codebuddyRootDir, CODEBUDDY_MCP_FALLBACK_FILE_NAME),
    joinPath(sidecarBase, CODEBUDDY_MCP_SIDECAR_FILE_NAME),
  ];
}

/**
 * 按 CodeBuddy Code 官方多路径优先级（`.mcp.json` → `mcp.json` → `~/.codebuddy.json`
 * 或 `$WORKBUDDY_CONFIG_DIR/.codebuddy.json` / `$CODEBUDDY_CONFIG_DIR/.codebuddy.json`）发现现有用户级 MCP 配置文件；
 * 当用户显式配置了自定义根目录（`rootConfigured === true`）时，`.codebuddy.json` 仅在
 * `codebuddyRootDir` 内查找，绝不回落或串写 `homeDir/.codebuddy.json`。
 *
 * @param codebuddyRootDir - CodeBuddy 根目录绝对路径
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param rootConfigured - 是否已通过覆盖项或环境变量显式配置根目录
 * @param targetPlatform - 目标操作系统平台（默认当前运行平台）
 * @returns 命中的 MCP 配置文件绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function discoverCodebuddyMcpConfigPath(
  codebuddyRootDir: string,
  homeDir: string,
  environment: NodeJS.ProcessEnv = process.env,
  rootConfigured = false,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const candidates = resolveCodebuddyMcpCandidatePaths(
    codebuddyRootDir,
    homeDir,
    environment,
    rootConfigured,
    targetPlatform,
  );
  const canProbeHostFilesystem =
    targetPlatform === process.platform ||
    (targetPlatform !== "win32" && process.platform !== "win32");
  if (canProbeHostFilesystem) {
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return candidates[0];
}

/**
 * 严格解析 TRAE JSONC 配置文件（允许注释与尾逗号，坏语法、非对象根或非法 `mcpServers` 含 `null` 均 fail-closed 抛错）。
 *
 * @param content - 原始 JSONC 文本
 * @returns 顶层配置对象
 * @throws {McpConfigError} 当 JSONC 语法损坏、根节点非对象或 `mcpServers` 非对象映射时抛出 `INVALID_TARGET_CONFIG`
 */
function parseTraeJsoncDocument(content: string): Record<string, unknown> {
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
    (servers === null || typeof servers !== "object" || Array.isArray(servers))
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
 *（不含 `type`/`transport`，仅由 `command`/`url` 决定传输方式，拒绝空服务名与 `sse`）。
 * 脱敏预览模式下同时对 URL 明文凭据特征与 `args` 中敏感 flag 值执行一致脱敏。
 *
 * @param server - 标准化后的 MCP 服务配置
 * @param redactValues - 是否对明文与混合字面量凭据脱敏
 * @returns TRAE 原生 MCP 条目对象
 * @throws {McpConfigError} 当服务名为空时抛出 `INVALID_SERVER`；当传输协议为 `sse` 时抛出 `UNSUPPORTED_TRANSPORT`
 */
export function toTraeMcpEntryObject(
  server: McpServerConfig,
  redactValues = false,
): Record<string, unknown> {
  if (typeof server.name !== "string" || server.name.trim().length === 0) {
    throw new McpConfigError("INVALID_SERVER", "TRAE MCP 服务名称不能为空");
  }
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
      if (redactValues) {
        entry.args = redactSensitiveTraeArgs(server.args);
      } else {
        entry.args = [...server.args];
      }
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
      if (redactValues) {
        entry.url = redactSensitiveTraeUrl(server.url);
      } else {
        entry.url = server.url;
      }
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
 * @throws {McpConfigError} 当原有 JSONC 损坏、服务名为空或存在不支持的 `sse` 服务时抛出异常
 */
export function mergeTraeMcpJsonc(
  existingContent: string,
  servers: McpServerConfig[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  parseTraeJsoncDocument(body);

  let text = "{\n}\n";
  if (body.trim().length > 0) {
    text = body;
  }

  for (const server of servers) {
    const entry = toTraeMcpEntryObject(server, false);
    const edits = modify(text, [TRAE_MCP_ROOT_KEY, server.name], entry, {
      formattingOptions: JSONC_FORMATTING_OPTIONS,
    });
    text = applyEdits(text, edits);
  }

  if (!text.endsWith("\n")) {
    return `${bom}${text}\n`;
  }

  return `${bom}${text}`;
}

/**
 * 基于 JSONC AST 从 TRAE `mcp.json` 中精准移除指定服务名，
 * 完整保留原文件注释、其他顶层字段与其余 MCP 条目，并在返回前强制执行二次解析校验。
 *
 * @param existingContent - 现有 JSONC 文本
 * @param serverNames - 待移除服务名数组
 * @returns 更新后的合法 JSONC 文本
 * @throws {McpConfigError} 当原有 JSONC 损坏或 `mcpServers` 非对象映射时抛出异常
 */
export function removeTraeMcpJsoncServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  parseTraeJsoncDocument(body);

  if (body.trim().length === 0) {
    return `${bom}{\n}\n`;
  }

  let text = body;
  for (const serverName of serverNames) {
    text = removeSingleTraeServerFromJsonc(text, serverName);
  }

  parseTraeJsoncDocument(text);

  if (!text.endsWith("\n")) {
    return `${bom}${text}\n`;
  }

  return `${bom}${text}`;
}

/**
 * 生成 TRAE `mcp.json` 脱敏预览文本（纯 `${VAR}` 保留，其余明文、混合值、URL 凭据与敏感 args flag 统一打码）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏 JSON 预览文本
 * @throws {McpConfigError} 当服务名为空或使用不支持的 `sse` 协议时抛出异常
 */
export function buildTraeMcpPreview(servers: McpServerConfig[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    mcpServers[server.name] = toTraeMcpEntryObject(server, true);
  }
  return `${JSON.stringify({ [TRAE_MCP_ROOT_KEY]: mcpServers }, null, 2)}\n`;
}
