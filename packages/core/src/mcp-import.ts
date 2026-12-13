import fs from "node:fs";
import os from "node:os";
import path from "path";
import { parse as parseToml } from "smol-toml";
import { normalizeMcpNativeOptions } from "@prompthub/shared/utils/mcp-native-options";
import { isMcpTargetKind } from "@prompthub/shared/types/mcp";

import type {
  McpCreateFromTargetRequest,
  McpImportResult,
  McpLibraryFile,
  McpServerConfig,
  McpServerDraft,
  McpTargetKind,
} from "@prompthub/shared/types/mcp";
import {
  assertValidMcpJsonTargetConfig,
  getMcpJsonServerEntries,
  McpConfigError,
  normalizeMcpServerDraft,
  parseMcpJsonConfigContent,
} from "@prompthub/shared/utils/mcp-config";
import {
  detectLikelyMcpImportFormat,
  formatMcpImportParseErrorText,
  MCP_IMPORT_ERROR_CODES,
  type McpImportParseErrorCode,
} from "@prompthub/shared/utils/mcp-import-errors";
import { isAlmaMcpTarget, readAllAlmaMcpEntries } from "./mcp-alma-json";
import {
  isCrushMcpTarget,
  normalizeCrushMcpEntriesMap,
  readAllCrushMcpEntries,
} from "./mcp-crush-json";
import {
  isMiniMaxCodeMcpTarget,
  readAllMiniMaxMcpEntries,
} from "./mcp-minimax-json";
import {
  isDevecoMcpTarget,
  readAllDevecoMcpEntries,
} from "./mcp-deveco-json";
import {
  isPiDesktopMcpTarget,
  matchSinglePiDesktopServerJson,
  readAllPiDesktopMcpEntriesFromDir,
} from "./mcp-pi-desktop-dir";
import { isDevinMcpTarget, readAllDevinMcpEntries } from "./mcp-devin-json";
import { isDroidMcpTarget, readAllDroidMcpEntries } from "./mcp-droid-json";
import { isDshMcpTarget, readAllDshMcpEntries } from "./mcp-dsh-yaml";
import { isGooseMcpTarget, readAllGooseMcpEntries } from "./mcp-goose-yaml";
import { isHermesMcpTarget, readAllHermesMcpEntries } from "./mcp-hermes-yaml";
import { isTraeMcpTarget, readAllTraeMcpEntries } from "./mcp-trae-jsonc";
import {
  isZedMcpTarget,
  normalizeZedLegacyEntryRecord,
  readAllZedMcpEntries,
} from "./mcp-zed-jsonc";
import { getMcpTargetPresetById } from "./mcp-target-presets";
import { readMcpTargetFileStrictUtf8 } from "./mcp-target-projection";

function resolveImportedTransport(
  record: Record<string, unknown>,
  command: string | undefined,
  target?: McpTargetKind,
  url?: string,
): "stdio" | "streamable-http" | "sse" {
  if (target && isPiDesktopMcpTarget(target)) {
    if (record.transport === "http") {
      return "streamable-http";
    }
    return "stdio";
  }
  if (
    target &&
    (isAlmaMcpTarget(target) ||
      isCrushMcpTarget(target) ||
      isMiniMaxCodeMcpTarget(target)) &&
    typeof url === "string" &&
    url.trim().length > 0
  ) {
    if (record.type === "sse" || record.transport === "sse") {
      return "sse";
    }
    return "streamable-http";
  }
  if (
    record.type === "remote" &&
    typeof url === "string" &&
    url.trim().length > 0
  ) {
    if (record.transport === "sse") {
      return "sse";
    }
    return "streamable-http";
  }
  if (command) {
    return "stdio";
  }
  if (target === "openclaw") {
    if (record.transport === "streamable-http") {
      return "streamable-http";
    }
    return "sse";
  }
  if (record.type === "sse" || record.transport === "sse") {
    return "sse";
  }
  return "streamable-http";
}

/**
 * 判断外部导入文件路径是否指向 Alma `mcp.json`（如 `~/.config/alma/mcp.json` 或自定义 `alma/mcp.json`），
 * 确保通用 CLI/文件导入与定向 Alma 适配器保持一致的 `url` 优先于 `command` 语义。
 *
 * @param filePath - 待导入配置文件路径
 * @returns 路径指向 Alma `mcp.json` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isAlmaMcpConfigFilePath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved).toLowerCase() !== "mcp.json") {
    return false;
  }
  return path.basename(path.dirname(resolved)).toLowerCase() === "alma";
}

/**
 * 判断外部导入文件路径是否指向 Charmbracelet Crush `crush.json`，
 * 确保通用 CLI/文件导入与定向 Crush 适配器保持单一语义（顶层 `mcp`、`url` 优先、`disabled_tools`/`timeout` 映射）。
 *
 * @param filePath - 待导入配置文件路径
 * @returns 路径指向 `crush.json` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isCrushMcpConfigFilePath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  return path.basename(resolved).toLowerCase() === "crush.json";
}

/** MiniMax Code 配置文件路径识别可选上下文（便于跨平台单测注入）。 */
export interface MiniMaxMcpConfigPathMatchOptions {
  homeDir?: string;
  targetPlatform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
}

/**
 * 按目标平台选择对应的 Node `path` 模块。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 对应平台的路径操作实现
 * @throws {never} 本函数不主动抛出异常
 */
function getComparablePathApi(
  targetPlatform: NodeJS.Platform,
): path.PlatformPath {
  if (targetPlatform === process.platform) {
    return path;
  }
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 规范化待比较的配置文件路径：Windows 与 macOS 按大小写不敏感归一，Linux 保留大小写。
 *
 * @param targetPath - 待规范化的路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 可直接做等价比较的规范化路径
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeComparableConfigPath(
  targetPath: string,
  targetPlatform: NodeJS.Platform,
): string {
  const pathApi = getComparablePathApi(targetPlatform);
  const resolved = pathApi.resolve(targetPath);
  if (targetPlatform === "win32" || targetPlatform === "darwin") {
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * 仅在同一 POSIX 宿主机下解析父目录真实路径（如 macOS `/var` 与 `/private/var`），
 * 绝不追踪目标文件自身的符号链接，避免因系统目录别名误判或绕过软链保护。
 *
 * @param resolvedFilePath - 已解析的绝对文件路径
 * @param targetPlatform - 目标操作系统平台
 * @returns 父目录真实路径拼回原文件名后的规范化路径；文件自身为软链或父目录不可读时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function tryNormalizeParentRealpath(
  resolvedFilePath: string,
  targetPlatform: NodeJS.Platform,
): string | null {
  if (targetPlatform !== process.platform || targetPlatform === "win32") {
    return null;
  }
  try {
    const fileStat = fs.lstatSync(resolvedFilePath, { throwIfNoEntry: false });
    if (fileStat?.isSymbolicLink()) {
      return null;
    }
    const parentDir = path.dirname(resolvedFilePath);
    const parentStat = fs.statSync(parentDir, { throwIfNoEntry: false });
    if (!parentStat?.isDirectory()) {
      return null;
    }
    const realParent = fs.realpathSync(parentDir);
    const combined = path.join(realParent, path.basename(resolvedFilePath));
    return targetPlatform === "darwin" ? combined.toLowerCase() : combined;
  } catch {
    return null;
  }
}

/**
 * 判断外部导入文件路径是否指向 MiniMax Code `mcp.json`：
 * 1. 优先匹配当前 `minimax-code` 预设解析出的实际配置文件路径（覆盖 `$MINIMAX_DATA_DIR`、`$MAVIS_DATA_DIR` 指向任意自定义目录名及 Desktop 迁移目录）；
 * 2. 兜底保留 `*.minimax/mcp.json`（如默认 `~/.minimax/mcp.json` 或备份迁移目录）识别；
 * 确保桌面端按路径导入与定向 MiniMax Code 适配器保持一致的 `timeout` 毫秒换算与远程传输识别语义。
 *
 * @param filePath - 待导入配置文件路径
 * @param options - 可选主目录、目标平台与环境变量覆盖
 * @returns 路径匹配当前 MiniMax 预设或 `.minimax/mcp.json` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isMiniMaxMcpConfigFilePath(
  filePath: string,
  options: MiniMaxMcpConfigPathMatchOptions = {},
): boolean {
  if (
    typeof filePath !== "string" ||
    filePath.trim().length === 0 ||
    filePath.includes("\0")
  ) {
    return false;
  }
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getComparablePathApi(targetPlatform);
  const resolvedFilePath = pathApi.resolve(filePath);

  const presetPath = getMcpTargetPresetById(
    "minimax-code",
    homeDir,
    targetPlatform,
    environment,
  ).path;
  if (
    normalizeComparableConfigPath(resolvedFilePath, targetPlatform) ===
    normalizeComparableConfigPath(presetPath, targetPlatform)
  ) {
    return true;
  }
  const resolvedPresetPath = pathApi.resolve(presetPath);
  const fileParentReal = tryNormalizeParentRealpath(
    resolvedFilePath,
    targetPlatform,
  );
  const presetParentReal = tryNormalizeParentRealpath(
    resolvedPresetPath,
    targetPlatform,
  );
  if (
    fileParentReal !== null &&
    presetParentReal !== null &&
    fileParentReal === presetParentReal
  ) {
    return true;
  }

  if (pathApi.basename(resolvedFilePath).toLowerCase() !== "mcp.json") {
    return false;
  }
  return (
    pathApi.basename(pathApi.dirname(resolvedFilePath)).toLowerCase() ===
    ".minimax"
  );
}

function importServerEntry(
  name: string,
  entry: unknown,
  now: number,
  target?: McpTargetKind,
): McpServerConfig | null {
  if (name.trim().length === 0) return null;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = normalizeZedLegacyEntryRecord(
    entry as Record<string, unknown>,
  );
  if (
    target &&
    isPiDesktopMcpTarget(target) &&
    record.transport !== "stdio" &&
    record.transport !== "http"
  ) {
    return null;
  }
  if (
    target &&
    (isTraeMcpTarget(target) || isZedMcpTarget(target)) &&
    (record.type === "sse" || record.transport === "sse")
  ) {
    return null;
  }
  const commandParts = Array.isArray(record.command)
    ? record.command.filter((item): item is string => typeof item === "string")
    : [];
  const command =
    typeof record.command === "string" ? record.command : commandParts[0];
  const url =
    typeof record.serverUrl === "string"
      ? record.serverUrl
      : typeof record.url === "string"
        ? record.url
        : undefined;
  if (!command && !url) return null;

  const args =
    commandParts.length > 0
      ? commandParts.slice(1)
      : Array.isArray(record.args)
        ? record.args.filter((item): item is string => typeof item === "string")
        : undefined;
  const envRecord = record.env ?? record.environment;
  const headersRecord = record.headers ?? record.http_headers;

  const nativeOptionsInput: Record<string, unknown> = {
    ...record,
  };
  // Factory Droid 等目标支持 `oauth: false` 布尔开关，避免直接喂给仅接受对象映射的 normalizeMcpNativeOptions 拖垮整份配置读取。
  if (typeof nativeOptionsInput.oauth === "boolean") {
    delete nativeOptionsInput.oauth;
  }
  // Copilot's native tool selection maps to the canonical allowlist.
  if (record.tools !== undefined) {
    nativeOptionsInput.enabledTools = record.tools;
  }
  if (target === "codex") {
    nativeOptionsInput.bearerTokenEnvVar = record.bearer_token_env_var;
    nativeOptionsInput.enabledTools = record.enabled_tools;
    nativeOptionsInput.disabledTools = record.disabled_tools;
    nativeOptionsInput.httpHeadersHelper = record.http_headers_helper;
    nativeOptionsInput.startupTimeoutSec = record.startup_timeout_sec;
    nativeOptionsInput.toolTimeoutSec = record.tool_timeout_sec;
    nativeOptionsInput.envVars = record.env_vars;
  }
  if (
    target === "pi-desktop" &&
    typeof record.timeoutSeconds === "number" &&
    Number.isInteger(record.timeoutSeconds) &&
    record.timeoutSeconds >= 0
  ) {
    nativeOptionsInput.toolTimeoutSec = record.timeoutSeconds;
  }

  const resolvedTransport = resolveImportedTransport(
    record,
    command,
    target,
    url,
  );
  let effectiveCommand: string | undefined = command;
  let effectiveArgs: string[] | undefined = args;
  if (
    ((target &&
      (isAlmaMcpTarget(target) ||
        isCrushMcpTarget(target) ||
        isMiniMaxCodeMcpTarget(target))) ||
      record.type === "remote") &&
    typeof url === "string" &&
    url.trim().length > 0
  ) {
    effectiveCommand = undefined;
    effectiveArgs = undefined;
  }

  return normalizeMcpServerDraft(
    {
      name,
      ...normalizeMcpNativeOptions(nativeOptionsInput),
      displayName: name,
      description:
        typeof record.description === "string" ? record.description : undefined,
      transport: resolvedTransport,
      command: effectiveCommand,
      args: effectiveArgs,
      cwd: typeof record.cwd === "string" ? record.cwd : undefined,
      env:
        envRecord && typeof envRecord === "object" && !Array.isArray(envRecord)
          ? (envRecord as Record<string, string>)
          : undefined,
      url,
      headers:
        headersRecord &&
        typeof headersRecord === "object" &&
        !Array.isArray(headersRecord)
          ? (headersRecord as Record<string, string>)
          : undefined,
      headerRefs:
        target === "codex"
          ? codexHeaderReferences(record.env_http_headers)
          : undefined,
      enabled:
        record.enable !== false &&
        record.enabled !== false &&
        record.disabled !== true,
      source: { type: "import" },
    },
    now,
  );
}

export function parseTomlString(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value.trim()) as unknown;
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseTomlStringArray(value: string): string[] | undefined {
  try {
    const parsed = JSON.parse(value.trim()) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseTomlInlineTable(
  value: string,
): Record<string, string> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  const entries = trimmed
    .slice(1, -1)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const separatorIndex = entry.indexOf("=");
      if (separatorIndex === -1) return null;
      const key = entry.slice(0, separatorIndex).trim().replace(/^"|"$/g, "");
      const parsedValue = parseTomlString(entry.slice(separatorIndex + 1));
      return key && parsedValue !== undefined ? [key, parsedValue] : null;
    })
    .filter((entry): entry is [string, string] => Boolean(entry));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * 构造带有结构化错误码和跨进程 `[<CODE>]` 标签的 `McpConfigError`。
 *
 * @param code - 结构化解析错误码
 * @returns 可跨 Electron IPC 还原错误码的 `McpConfigError` 实例
 * @throws {never} 本函数仅构造错误对象，不主动抛出异常
 */
function createMcpImportParseError(
  code: McpImportParseErrorCode,
): McpConfigError {
  return new McpConfigError(code, formatMcpImportParseErrorText(code));
}

/**
 * 从已解析的 Codex TOML 文档中提取 `mcp_servers` 条目列表。
 *
 * @param parsedToml - `smol-toml` 解析后的根对象
 * @param now - 导入时间戳（毫秒）
 * @returns 归一化后的 MCP 服务列表
 * @throws {Error} 当单条服务元数据非法（如 `env_http_headers` 非表或变量名非法）时抛出异常
 */
function extractCodexTomlServers(
  parsedToml: Record<string, unknown>,
  now: number,
): McpServerConfig[] {
  const entries = parsedToml.mcp_servers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return [];
  }
  return Object.entries(entries)
    .map(([name, entry]) => importServerEntry(name, entry, now, "codex"))
    .filter((server): server is McpServerConfig => server !== null);
}

/**
 * 解析显式 TOML 配置文本并提取 Codex `mcp_servers` 条目；
 * 捕获 `smol-toml` 底层语法异常并转换为结构化 `MCP_IMPORT_INVALID_TOML` 错误。
 *
 * @param content - 原始 TOML 配置文本
 * @param now - 导入时间戳（毫秒）
 * @returns 归一化后的 MCP 服务列表
 * @throws {McpConfigError} 当 TOML 语法损坏时抛出 `MCP_IMPORT_INVALID_TOML`
 */
function parseCodexTomlServers(
  content: string,
  now: number,
): McpServerConfig[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(content) as Record<string, unknown>;
  } catch {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_TOML);
  }
  return extractCodexTomlServers(parsed, now);
}

const CODEX_ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 校验并转换 Codex `env_http_headers` 映射表为统一 `${VAR}` 请求头引用格式。
 * 报错文案严格静态化，绝不回显用户原始键名或值，避免反填凭据时在界面泄露密钥。
 *
 * @param value - 原始 `env_http_headers` 字段值
 * @returns 归一化后的请求头引用映射，未配置时返回 `undefined`
 * @throws {McpConfigError} 当字段非对象表或值非合法环境变量名时抛出 `INVALID_ENV_REFERENCE`
 */
function codexHeaderReferences(
  value: unknown,
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpConfigError(
      "INVALID_ENV_REFERENCE",
      "Codex env_http_headers must be a table",
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, name]) => {
      if (typeof name !== "string" || !CODEX_ENV_VAR_NAME_PATTERN.test(name)) {
        throw new McpConfigError(
          "INVALID_ENV_REFERENCE",
          "Codex env_http_headers values must be valid environment variable names",
        );
      }
      return [key, `\${${name}}`];
    }),
  );
}

const CRUSH_SCHEMA_PATTERN =
  /(?:(?:^|[\\/])crush(?:\.schema)?\.json|charm\.land\/crush)(?:$|[?#/])/i;

/**
 * 判断无路径 JSON 导入文档是否属于 Charmbracelet Crush 原生格式：
 * 1. 顶层 `$schema` 指向 Crush Schema（如 `https://charm.land/crush.json`）；
 * 2. 或顶层 `"mcp"` 映射中存在 Crush 原生传输/字段信号（`type: "http" | "sse" | "stdio"`、
 *    `timeout`、`disabled_tools`、`disabled`）且不含 OpenCode/Kilo 独有信号
 *    （`type: "local" | "remote"`、数组型 `command`、`environment`）。
 *
 * @param raw - 已解析的顶层 JSON 对象
 * @param mcp - 顶层 `mcp` 映射对象
 * @returns 识别为 Crush JSON 文档时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isCrushJsonImportDocument(
  raw: Record<string, unknown>,
  mcp: Record<string, unknown>,
): boolean {
  if (
    typeof raw.$schema === "string" &&
    CRUSH_SCHEMA_PATTERN.test(raw.$schema.trim())
  ) {
    return true;
  }
  let hasCrushSignal = false;
  for (const value of Object.values(mcp)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const entry = value as Record<string, unknown>;
    if (
      entry.type === "local" ||
      entry.type === "remote" ||
      Array.isArray(entry.command) ||
      entry.environment !== undefined
    ) {
      return false;
    }
    if (
      entry.type === "http" ||
      entry.type === "sse" ||
      entry.type === "stdio" ||
      typeof entry.timeout === "number" ||
      Array.isArray(entry.disabled_tools) ||
      typeof entry.disabled === "boolean"
    ) {
      hasCrushSignal = true;
    }
  }
  return hasCrushSignal;
}

/**
 * 从已解析的 JSON 根对象提取受支持的 MCP 服务定义（含标准 `mcpServers`、Crush、PI-Desktop 等格式）。
 *
 * @param parsed - 已通过 JSON/JSONC 语法解析的值
 * @param now - 导入时间戳（毫秒）
 * @returns 归一化后的 MCP 服务列表
 * @throws {McpConfigError} 当根节点或 `mcpServers` 非对象映射时抛出 `MCP_IMPORT_INVALID_JSON`
 */
function extractJsonImportServers(
  parsed: unknown,
  now: number,
): McpServerConfig[] {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_JSON);
  }
  const raw = parsed as Record<string, unknown>;
  if (
    raw.mcpServers !== undefined &&
    (!raw.mcpServers ||
      typeof raw.mcpServers !== "object" ||
      Array.isArray(raw.mcpServers))
  ) {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_JSON);
  }
  const asObjectRecord = (
    value: unknown,
  ): Record<string, unknown> | undefined => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return undefined;
  };
  const mcpServers = asObjectRecord(raw.mcpServers);
  const contextServers = asObjectRecord(raw.context_servers);
  const servers = asObjectRecord(raw.servers);
  const mcp = asObjectRecord(raw.mcp);
  const mcpNestedServers = asObjectRecord(mcp?.servers);
  if (
    !mcpServers &&
    !contextServers &&
    !servers &&
    !mcpNestedServers &&
    mcp &&
    isCrushJsonImportDocument(raw, mcp)
  ) {
    const crushEntries = normalizeCrushMcpEntriesMap(mcp);
    return Object.entries(crushEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "crush"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  const singlePiDesktop = matchSinglePiDesktopServerJson(raw);
  if (singlePiDesktop) {
    const imported = importServerEntry(
      singlePiDesktop.id,
      singlePiDesktop.entry,
      now,
      "pi-desktop",
    );
    if (imported) {
      return [imported];
    }
    return [];
  }
  const source =
    mcpServers ?? contextServers ?? servers ?? mcpNestedServers ?? mcp ?? {};
  return Object.entries(source)
    .map(([name, entry]) => importServerEntry(name, entry, now))
    .filter((server): server is McpServerConfig => Boolean(server));
}

/**
 * 解析显式 JSON/JSONC 配置文本并提取 MCP 服务列表；
 * 语法损坏时抛出结构化 `MCP_IMPORT_INVALID_JSON` 错误。
 *
 * @param content - 原始 JSON/JSONC 配置文本
 * @param now - 导入时间戳（毫秒）
 * @returns 归一化后的 MCP 服务列表
 * @throws {McpConfigError} 当 JSON/JSONC 语法或根结构非法时抛出 `MCP_IMPORT_INVALID_JSON`
 */
function parseJsonImportServers(
  content: string,
  now: number,
): McpServerConfig[] {
  let parsed: unknown;
  try {
    parsed = parseMcpJsonConfigContent(content);
  } catch {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_JSON);
  }
  return extractJsonImportServers(parsed, now);
}

/**
 * 判断异常是否属于底层 YAML 目标解析器的语法或根结构错误，
 * 用于在自动探测模式下与业务字段校验错误区分。
 *
 * @param error - 捕获到的异常对象
 * @returns 属于 `INVALID_TARGET_CONFIG` 类错误时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isYamlTargetSyntaxError(error: unknown): boolean {
  return (
    error instanceof McpConfigError && error.code === "INVALID_TARGET_CONFIG"
  );
}

/**
 * 根据推测的配置格式抛出对应的结构化 MCP 导入解析错误。
 *
 * @param content - 原始粘贴文本
 * @returns 永不返回，始终抛出结构化 `McpConfigError`
 * @throws {McpConfigError} 按语法特征抛出 `INVALID_JSON`、`INVALID_TOML`、`INVALID_YAML` 或 `UNRECOGNIZED_FORMAT`
 */
function throwClassifiedImportParseError(content: string): never {
  const likelyFormat = detectLikelyMcpImportFormat(content);
  if (likelyFormat === "json") {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_JSON);
  }
  if (likelyFormat === "toml") {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_TOML);
  }
  if (likelyFormat === "yaml") {
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_YAML);
  }
  throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT);
}

function parseYamlImportServers(
  content: string,
  now: number,
): McpServerConfig[] {
  const gooseEntries = readAllGooseMcpEntries(content);
  if (Object.keys(gooseEntries).length > 0) {
    return Object.entries(gooseEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "goose"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  const hermesEntries = readAllHermesMcpEntries(content);
  if (Object.keys(hermesEntries).length > 0) {
    return Object.entries(hermesEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "hermes"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  return [];
}

/**
 * 从配置文本读取可导入的 MCP 服务列表，支持显式指定格式或粘贴导入自动识别（JSON/JSONC、Codex TOML、Goose/Hermes YAML）。
 *
 * 语法解析与字段校验分层执行：已合法解析的 JSON/TOML/YAML 中若含非法服务字段会直接抛出语义错误；
 * 若所有格式均无法解析，则依据输入语法特征返回对应的结构化错误码，避免坏 JSON 落入 TOML/YAML 兜底后暴露误导性报错。
 *
 * @param content - 原始配置文本
 * @param now - 导入时间戳（毫秒）
 * @param format - 可选显式格式（按文件后缀导入时传入）
 * @returns 解析出的 MCP 服务列表
 * @throws {McpConfigError} 当文本语法无效、格式无法识别或服务字段非法时抛出异常
 */
export function readImportServersFromContent(
  content: string,
  now: number,
  format?: "json" | "toml" | "yaml",
): McpServerConfig[] {
  const trimmed = content.trim();
  if (!trimmed) {
    return [];
  }
  if (format === "toml") {
    return parseCodexTomlServers(trimmed, now);
  }
  if (format === "yaml") {
    try {
      return parseYamlImportServers(trimmed, now);
    } catch (yamlError) {
      if (isYamlTargetSyntaxError(yamlError)) {
        throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.INVALID_YAML);
      }
      throw yamlError;
    }
  }
  if (format === "json") {
    return parseJsonImportServers(trimmed, now);
  }

  let jsonParsed = false;
  let jsonValue: unknown;
  try {
    jsonValue = parseMcpJsonConfigContent(trimmed);
    jsonParsed = true;
  } catch {
    jsonParsed = false;
  }
  if (jsonParsed) {
    if (jsonValue !== null && typeof jsonValue === "object") {
      return extractJsonImportServers(jsonValue, now);
    }
    throw createMcpImportParseError(MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT);
  }

  let tomlParsed = false;
  let tomlValue: Record<string, unknown> = {};
  try {
    tomlValue = parseToml(trimmed) as Record<string, unknown>;
    tomlParsed = true;
  } catch {
    tomlParsed = false;
  }
  if (tomlParsed) {
    const tomlServers = extractCodexTomlServers(tomlValue, now);
    if (tomlServers.length > 0) {
      return tomlServers;
    }
    return [];
  }

  let yamlParsed = false;
  try {
    const yamlServers = parseYamlImportServers(trimmed, now);
    if (yamlServers.length > 0) {
      return yamlServers;
    }
    yamlParsed = true;
  } catch (yamlError) {
    if (!isYamlTargetSyntaxError(yamlError)) {
      throw yamlError;
    }
  }

  if (yamlParsed && detectLikelyMcpImportFormat(trimmed) === "yaml") {
    return [];
  }

  throwClassifiedImportParseError(trimmed);
}

export function readMcpImportServers(
  filePath: string,
  now: number,
  target?: McpTargetKind,
): McpServerConfig[] {
  let isDirectory = false;
  try {
    const stat = fs.lstatSync(filePath);
    isDirectory = !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    isDirectory = false;
  }
  if ((target && isPiDesktopMcpTarget(target)) || isDirectory) {
    if (isDirectory) {
      const piDesktopEntries = readAllPiDesktopMcpEntriesFromDir(filePath);
      return Object.entries(piDesktopEntries)
        .map(([name, entry]) =>
          importServerEntry(name, entry, now, "pi-desktop"),
        )
        .filter((server): server is McpServerConfig => Boolean(server));
    }
    const rawContent = readMcpTargetFileStrictUtf8(filePath);
    let body = rawContent;
    if (rawContent.startsWith("\uFEFF")) {
      body = rawContent.slice(1);
    }
    const parsed: unknown = JSON.parse(body);
    const single = matchSinglePiDesktopServerJson(parsed);
    if (!single) {
      throw new Error("Invalid PI-Desktop MCP server JSON file");
    }
    const imported = importServerEntry(
      single.id,
      single.entry,
      now,
      "pi-desktop",
    );
    if (imported) {
      return [imported];
    }
    return [];
  }
  const content = readMcpTargetFileStrictUtf8(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (
    (target && isAlmaMcpTarget(target)) ||
    (!target && ext === ".json" && isAlmaMcpConfigFilePath(filePath))
  ) {
    const almaEntries = readAllAlmaMcpEntries(content);
    return Object.entries(almaEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "alma"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  if (
    (target && isCrushMcpTarget(target)) ||
    (!target && ext === ".json" && isCrushMcpConfigFilePath(filePath))
  ) {
    const crushEntries = readAllCrushMcpEntries(content);
    return Object.entries(crushEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "crush"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  if (
    (target && isMiniMaxCodeMcpTarget(target)) ||
    (!target && ext === ".json" && isMiniMaxMcpConfigFilePath(filePath))
  ) {
    const miniMaxEntries = readAllMiniMaxMcpEntries(content);
    return Object.entries(miniMaxEntries)
      .map(([name, entry]) =>
        importServerEntry(name, entry, now, "minimax-code"),
      )
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  if (target && isDevecoMcpTarget(target)) {
    const devecoEntries = readAllDevecoMcpEntries(content);
    return Object.entries(devecoEntries)
      .map(([name, entry]) => importServerEntry(name, entry, now, "deveco"))
      .filter((server): server is McpServerConfig => Boolean(server));
  }
  let format: "json" | "toml" | "yaml" = "json";
  if (ext === ".toml") {
    format = "toml";
  } else if (ext === ".yaml" || ext === ".yml") {
    format = "yaml";
  }
  return readImportServersFromContent(content, now, format);
}

export function mergeMcpImportedServers(
  library: McpLibraryFile,
  sourceServers: McpServerConfig[],
): McpImportResult & { library: McpLibraryFile } {
  const imported: McpServerConfig[] = [];
  const skipped: string[] = [];
  const existingNames = new Set(library.servers.map((server) => server.name));
  for (const server of sourceServers) {
    if (existingNames.has(server.name)) {
      skipped.push(server.name);
      continue;
    }
    imported.push(server);
    existingNames.add(server.name);
  }
  return {
    imported,
    skipped,
    library:
      imported.length > 0
        ? { ...library, servers: [...imported, ...library.servers] }
        : library,
  };
}

export function readMcpTargetServers(
  filePath: string,
  target: McpTargetKind,
  now: number,
): McpServerConfig[] {
  if (isPiDesktopMcpTarget(target)) {
    const entries = readAllPiDesktopMcpEntriesFromDir(filePath);
    return Object.entries(entries)
      .map(([name, entry]) => importServerEntry(name, entry, now, target))
      .filter((server): server is McpServerConfig => Boolean(server))
      .map((server) => ({
        ...server,
        source: { type: "import", id: target, label: filePath },
      }));
  }
  const content = readMcpTargetFileStrictUtf8(filePath);
  if (
    target === "codex" ||
    target === "custom-toml" ||
    target === "grok" ||
    target === "grok-app"
  ) {
    return parseCodexTomlServers(content, now);
  }
  if (
    isDshMcpTarget(target) ||
    isHermesMcpTarget(target) ||
    isGooseMcpTarget(target) ||
    isDevinMcpTarget(target) ||
    isDroidMcpTarget(target) ||
    isAlmaMcpTarget(target) ||
    isCrushMcpTarget(target) ||
    isMiniMaxCodeMcpTarget(target) ||
    isDevecoMcpTarget(target) ||
    isTraeMcpTarget(target) ||
    isZedMcpTarget(target)
  ) {
    let entries: Record<string, Record<string, unknown>>;
    if (isDshMcpTarget(target)) {
      entries = readAllDshMcpEntries(content);
    } else if (isHermesMcpTarget(target)) {
      entries = readAllHermesMcpEntries(content);
    } else if (isGooseMcpTarget(target)) {
      entries = readAllGooseMcpEntries(content);
    } else if (isDevinMcpTarget(target)) {
      entries = readAllDevinMcpEntries(content);
    } else if (isDroidMcpTarget(target)) {
      entries = readAllDroidMcpEntries(content);
    } else if (isAlmaMcpTarget(target)) {
      entries = readAllAlmaMcpEntries(content);
    } else if (isCrushMcpTarget(target)) {
      entries = readAllCrushMcpEntries(content);
    } else if (isMiniMaxCodeMcpTarget(target)) {
      entries = readAllMiniMaxMcpEntries(content);
    } else if (isDevecoMcpTarget(target)) {
      entries = readAllDevecoMcpEntries(content);
    } else if (isZedMcpTarget(target)) {
      entries = readAllZedMcpEntries(content);
    } else {
      entries = readAllTraeMcpEntries(content);
    }
    return Object.entries(entries)
      .map(([name, entry]) => importServerEntry(name, entry, now, target))
      .filter((server): server is McpServerConfig => Boolean(server))
      .map((server) => ({
        ...server,
        source: { type: "import", id: target, label: filePath },
      }));
  }
  const parsed = assertValidMcpJsonTargetConfig(
    parseMcpJsonConfigContent(content),
    target,
  );
  const source = getMcpJsonServerEntries(parsed, target);
  if (!source) return [];
  return Object.entries(source)
    .map(([name, entry]) => importServerEntry(name, entry, now, target))
    .filter((server): server is McpServerConfig => Boolean(server))
    .map((server) => ({
      ...server,
      source: { type: "import", id: target, label: filePath },
    }));
}

export function readMcpTargetImportDraft(
  request: McpCreateFromTargetRequest,
  now: number,
): McpServerDraft {
  const { preset, serverName } = request;
  if (
    !preset ||
    !isMcpTargetKind(preset.target) ||
    typeof preset.path !== "string" ||
    !path.isAbsolute(preset.path) ||
    preset.path.includes("\0") ||
    typeof preset.id !== "string" ||
    !preset.id.trim() ||
    typeof preset.label !== "string" ||
    typeof serverName !== "string" ||
    !serverName.trim()
  )
    throw new Error("Invalid MCP target import request");
  const server = readMcpTargetServers(preset.path, preset.target, now).find(
    (entry) => entry.name === serverName,
  );
  if (!server) throw new Error(`MCP target server not found: ${serverName}`);
  // Credentials must come from the main-process file read, never the redacted inventory.
  return {
    ...server,
    id: undefined,
    source: { type: "import", id: preset.id, label: preset.label },
  };
}
