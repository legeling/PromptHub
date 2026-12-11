import type { TFunction } from "i18next";
import type {
  McpAddressSourceKind,
  McpHandshakeProbeResult,
  McpHandshakeStatus,
  McpResolvedEnvVariable,
  McpServerConfig,
  McpTargetBinding,
} from "@prompthub/shared/types/mcp";
import {
  MCP_IMPORT_ERROR_CODES,
  parseMcpImportParseErrorCode,
} from "@prompthub/shared/utils/mcp-import-errors";
import type { McpTargetPreset } from "@prompthub/core";

/** 地址栏贴址解析防抖时长（毫秒）。 */
export const ADDRESS_RESOLVE_DEBOUNCE_MS = 300;

/** 握手失败摘要最大展示字符数，避免界面被冗长堆栈撑爆。 */
export const HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH = 120;

const GITHUB_ADDRESS_PATTERN =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:[/?#].*)?$/i;

const PYPI_ADDRESS_PATTERN =
  /^(?:https?:\/\/)?(?:www\.)?pypi\.(?:org\/project|python\.org\/pypi)\/[A-Za-z0-9_.-]+(?:[/?#].*)?$/i;

const PYPI_SCHEME_PATTERN = /^pypi:[A-Za-z0-9_.-]+$/i;

const NPM_ADDRESS_PATTERN =
  /^(?:https?:\/\/)?(?:www\.)?npmjs\.com\/package\/(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+(?:[/?#].*)?$/i;

const NPM_SCHEME_PATTERN =
  /^npm:(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/i;

const SENSITIVE_ENV_NAME_PATTERN =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE|CERT|BEARER)/i;

const ELECTRON_IPC_ERROR_PREFIX =
  /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;

const SENSITIVE_VALUE_INLINE_PATTERN =
  /\b(?:(?:proxy-)?authorization\s*[:=]\s*(?:(?:bearer|basic|token|digest|apikey|api-key)\s+)?\S+|(?:bearer|basic)\s+\S+|(?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|set-cookie|cookie)\s*[:=]\s*\S+)/gi;

const LOCAL_FILE_PATH_PATTERN =
  /(?:[A-Za-z]:\\[^\s'"]+|(?:\/(?:Users|home|var|tmp|etc|opt|private)\/[^\s'"]+)|~\/[^\s'"]+)/g;

interface LocalizedStaticMcpErrorEntry {
  key: string;
  defaultValue: string;
}

/**
 * 高频静态 MCP 来源校验错误对应的 7 语本地化键映射。
 * 命中时在保留白名单脱敏边界的前提下输出当前界面语言文案，避免中英混排。
 */
const LOCALIZED_STATIC_MCP_IMPORT_ERRORS: Readonly<
  Record<string, LocalizedStaticMcpErrorEntry>
> = {
  "MCP source is empty": {
    key: "mcp.importErrorSourceEmpty",
    defaultValue: "MCP source is empty",
  },
  "MCP source command is empty": {
    key: "mcp.importErrorSourceCommandEmpty",
    defaultValue: "MCP source command is empty",
  },
  "MCP source path does not exist": {
    key: "mcp.importErrorSourcePathNotFound",
    defaultValue: "MCP source path does not exist",
  },
  "No package.json, pyproject.toml, or Dockerfile found": {
    key: "mcp.importErrorNoManifestFound",
    defaultValue: "No package.json, pyproject.toml, or Dockerfile found",
  },
  "Invalid MCP source URL": {
    key: "mcp.importErrorInvalidSourceUrl",
    defaultValue: "Invalid MCP source URL",
  },
  "Invalid URL": {
    key: "mcp.importErrorInvalidSourceUrl",
    defaultValue: "Invalid MCP source URL",
  },
};

/**
 * 已知不含用户原始输入或凭据片段的静态 MCP 导入/来源校验错误白名单。
 * 仅当去前缀后的单行错误精确命中本集合时才直接展示，其余未知异常统一走本地化安全兜底，
 * 避免任何未预料的错误拼接把用户误填的密钥明文回显到界面。
 */
const KNOWN_STATIC_MCP_IMPORT_ERRORS: ReadonlySet<string> = new Set([
  "MCP source is empty",
  "MCP source command is empty",
  "MCP source path does not exist",
  "No package.json, pyproject.toml, or Dockerfile found",
  "Invalid MCP source URL",
  "Invalid URL",
  "Codex env_http_headers must be a table",
  "Codex env_http_headers values must be valid environment variable names",
  "Codex env_http_headers entries require a single environment variable reference",
  "Invalid PI-Desktop MCP server JSON file",
  "Invalid MCP target import request",
  "Invalid MCP TOML value",
  "环境变量引用不能为空",
  "环境变量名无效，仅支持字母、数字和下划线且不能以数字开头",
  "环境变量引用无效，请使用合法变量名或 ${VAR} 占位格式",
  "stdio MCP 服务必须填写 command",
  "远程 MCP 服务必须填写 url",
  "MCP native options must be an object",
  "MCP authProviderType must be a string",
  "MCP bearerTokenEnvVar must be a string",
  "MCP headersHelper must be a string",
  "MCP httpHeadersHelper must be a string",
  "MCP disabledTools must be a string array",
  "MCP enabledTools must be a string array",
  "MCP envVars must be a string array",
  "MCP startupTimeoutSec must be a nonnegative number",
  "MCP toolTimeoutSec must be a nonnegative number",
  "MCP required must be a boolean",
  "MCP oauth must be an object",
  "MCP oauth.clientId must be a string",
  "MCP oauth.clientSecret must be a string",
]);

/**
 * 识别输入文本是否为支持的 GitHub / PyPI / npm MCP 地址，并返回对应来源类型。
 *
 * @param {string} rawInput 搜索框原始输入文本
 * @returns {McpAddressSourceKind | null} 命中支持的地址返回来源枚举，否则返回 null
 * @throws {Error} 本函数为纯字符串匹配，不主动抛出异常
 */
export function detectMcpAddressSourceKind(
  rawInput: string,
): McpAddressSourceKind | null {
  const trimmed = rawInput.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }

  if (GITHUB_ADDRESS_PATTERN.test(trimmed)) {
    return "github";
  }

  if (PYPI_ADDRESS_PATTERN.test(trimmed) || PYPI_SCHEME_PATTERN.test(trimmed)) {
    return "pypi";
  }

  if (NPM_ADDRESS_PATTERN.test(trimmed) || NPM_SCHEME_PATTERN.test(trimmed)) {
    return "npm";
  }

  return null;
}

/**
 * 判断输入文本是否应触发搜索框贴址解析预览。
 *
 * @param {string} rawInput 搜索框原始输入文本
 * @returns {boolean} 命中支持地址返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
export function isResolvableMcpAddress(rawInput: string): boolean {
  return detectMcpAddressSourceKind(rawInput) !== null;
}

/**
 * 判断环境变量是否需要默认密文掩码显示。
 * 后端已标注 `sensitive` 或变量名命中常见密钥关键字时均按敏感项处理。
 *
 * @param {McpResolvedEnvVariable} variable 解析出的环境变量声明
 * @returns {boolean} 需要密文掩码返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
export function isSensitiveEnvVariable(
  variable: McpResolvedEnvVariable,
): boolean {
  if (variable.sensitive) {
    return true;
  }

  return SENSITIVE_ENV_NAME_PATTERN.test(variable.name);
}

/**
 * 清理贴址解析或安装返回的原始错误信息，剥离 Electron IPC 技术前缀与多行堆栈。
 *
 * @param {unknown} error 捕获到的异常对象
 * @returns {string} 适合直接展示给用户的单行简洁错误原因
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeMcpUiError(error: unknown): string {
  let rawMessage = "";
  if (error instanceof Error) {
    rawMessage = error.message;
  } else if (typeof error === "string") {
    rawMessage = error;
  } else {
    rawMessage = String(error ?? "");
  }

  const firstLine = rawMessage
    .replace(ELECTRON_IPC_ERROR_PREFIX, "")
    .split(/\r?\n/)[0]
    ?.trim();

  if (!firstLine) {
    return "";
  }

  if (firstLine.length > HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH) {
    return `${firstLine.slice(0, HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH - 1)}…`;
  }

  return firstLine;
}

/**
 * 将 MCP 粘贴配置或来源导入失败的异常转换为本地化且受控的安全错误提示。
 *
 * 优先识别主进程透传的结构化 `[MCP_IMPORT_*]` 错误码并映射到 7 语文案；
 * 其次仅放行精确命中 `KNOWN_STATIC_MCP_IMPORT_ERRORS` 白名单的静态报错；
 * 其余未知异常统一回退至本地化通用提示，绝不原样回显未知异常中的用户输入或凭据。
 *
 * @param {unknown} error 捕获到的异常对象或错误字符串
 * @param {TFunction} t 当前界面语言的 i18next 翻译函数
 * @returns {string} 可直接展示给用户的清晰错误提示
 * @throws {never} 本函数不主动抛出异常
 */
export function formatMcpImportErrorMessage(
  error: unknown,
  t: TFunction,
): string {
  const code = parseMcpImportParseErrorCode(error);
  if (code === MCP_IMPORT_ERROR_CODES.INVALID_JSON) {
    return t(
      "mcp.importErrorInvalidJson",
      "Invalid JSON format. Check brackets, quotes, and commas, then try again.",
    );
  }
  if (code === MCP_IMPORT_ERROR_CODES.INVALID_TOML) {
    return t(
      "mcp.importErrorInvalidToml",
      "Invalid TOML format. Check section headers, quotes, and key-value syntax, then try again.",
    );
  }
  if (code === MCP_IMPORT_ERROR_CODES.INVALID_YAML) {
    return t(
      "mcp.importErrorInvalidYaml",
      "Invalid YAML format. Check indentation, colons, and brackets, then try again.",
    );
  }
  if (code === MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT) {
    return t(
      "mcp.importErrorUnrecognizedFormat",
      "Unrecognized MCP config format. Paste valid MCP JSON/JSONC, Codex TOML, or Goose/Hermes YAML.",
    );
  }

  const sanitized = sanitizeMcpUiError(error);
  if (sanitized.length > 0 && KNOWN_STATIC_MCP_IMPORT_ERRORS.has(sanitized)) {
    if (
      Object.prototype.hasOwnProperty.call(
        LOCALIZED_STATIC_MCP_IMPORT_ERRORS,
        sanitized,
      )
    ) {
      const entry = LOCALIZED_STATIC_MCP_IMPORT_ERRORS[sanitized];
      return t(entry.key, entry.defaultValue);
    }
    return sanitized;
  }
  return t(
    "mcp.importErrorGeneric",
    "Could not import this MCP source. Check the input and try again.",
  );
}

/**
 * 对握手探活返回的错误原因做脱敏与截断，移除敏感凭据片段、本机路径与 Electron IPC 前缀。
 *
 * @param {string | undefined} reason 原始错误原因
 * @returns {string} 可安全展示在正文与 tooltip 中的简洁原因
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeHandshakeReason(reason?: string): string {
  const firstLine = (reason ?? "")
    .replace(ELECTRON_IPC_ERROR_PREFIX, "")
    .split(/\r?\n/)[0]
    ?.trim();

  if (!firstLine) {
    return "";
  }

  const redacted = firstLine
    .replace(SENSITIVE_VALUE_INLINE_PATTERN, "[redacted]")
    .replace(LOCAL_FILE_PATH_PATTERN, "[path]")
    .trim();

  if (redacted.length > HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH) {
    return `${redacted.slice(0, HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH - 1)}…`;
  }

  return redacted;
}

/**
 * 根据解析出的环境变量列表初始化表单值，优先填充声明的默认值。
 *
 * @param {McpResolvedEnvVariable[]} variables 解析得到的环境变量列表
 * @returns {Record<string, string>} 环境变量初始键值对
 * @throws {Error} 本函数不主动抛出异常
 */
export function createInitialEnvValues(
  variables: McpResolvedEnvVariable[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const variable of variables) {
    values[variable.name] = variable.defaultValue ?? "";
  }
  return values;
}

/**
 * 查找所有声明为必填但当前未填写（空字符串或全空白）的环境变量名称。
 *
 * @param {McpResolvedEnvVariable[]} variables 解析得到的环境变量声明
 * @param {Record<string, string>} envValues 当前表单输入值
 * @returns {string[]} 缺失的必填环境变量名列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function findMissingRequiredEnvNames(
  variables: McpResolvedEnvVariable[],
  envValues: Record<string, string>,
): string[] {
  const missing: string[] = [];
  for (const variable of variables) {
    if (!variable.required) {
      continue;
    }
    const currentValue = (envValues[variable.name] ?? "").trim();
    if (currentValue.length === 0) {
      missing.push(variable.name);
    }
  }
  return missing;
}

/**
 * 合并当前已写入配置文件的预设目标与数据库保留的绑定记录，
 * 确保 MCP 在全局暂停撤回配置后仍能完整展示已保留的 Agent 图标与数量。
 *
 * @param {McpServerConfig} server 当前 MCP 服务配置
 * @param {McpTargetPreset[]} distributedPresets 当前从目标配置文件实际读到的已分发预设
 * @param {McpTargetPreset[]} targetPresets 全部可见的目标预设列表
 * @param {McpTargetBinding[]} bindings MCP 库中持久化的绑定记录
 * @returns {McpTargetPreset[]} 合并去重后的已绑定预设列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveRetainedMcpPresets(
  server: McpServerConfig,
  distributedPresets: McpTargetPreset[],
  targetPresets: McpTargetPreset[],
  bindings: McpTargetBinding[],
): McpTargetPreset[] {
  const byId = new Map<string, McpTargetPreset>();

  for (const preset of distributedPresets) {
    byId.set(preset.id, preset);
  }

  const serverBindings = bindings.filter((binding) =>
    binding.serverIds.includes(server.id),
  );

  for (const binding of serverBindings) {
    const matchedByPath = targetPresets.find(
      (preset) =>
        preset.target === binding.target && preset.path === binding.path,
    );
    if (matchedByPath) {
      byId.set(matchedByPath.id, matchedByPath);
      continue;
    }

    const matchedByTarget = targetPresets.find(
      (preset) => preset.target === binding.target,
    );
    if (matchedByTarget) {
      byId.set(matchedByTarget.id, matchedByTarget);
      continue;
    }

    const fallbackId = `binding-${binding.id}`;
    byId.set(fallbackId, {
      id: fallbackId,
      target: binding.target,
      scope: binding.scope,
      label: binding.target,
      path: binding.path,
      platformId: binding.target,
    });
  }

  return Array.from(byId.values());
}

/**
 * 将单个 MCP 服务的异步探活状态与最近结果映射为握手徽章 4 态枚举。
 *
 * @param {boolean} isProbing 当前服务是否正在握手中
 * @param {McpHandshakeProbeResult | undefined} result 最近一次握手结果
 * @returns {McpHandshakeStatus} 4 态枚举值
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveHandshakeStatus(
  isProbing: boolean,
  result?: McpHandshakeProbeResult,
): McpHandshakeStatus {
  if (isProbing) {
    return "probing";
  }
  if (!result) {
    return "unchecked";
  }
  return result.status;
}
