import type { Readable } from "stream";

import { StorageMaintenanceBusyError } from "../storage-maintenance-intent";
import { ensureNoUnknownOptions, splitArgsAtTerminator } from "./args";
import { SERVE_MCP_HELP } from "./help";
import {
  buildJsonRpcErrorResponse,
  buildJsonRpcSuccessResponse,
  buildMcpToolCallResult,
  buildOversizedLineErrorResponse,
  getReadOnlyMcpToolDefinitions,
  isPlainObjectRecord,
  JSON_RPC_ERROR_INTERNAL,
  JSON_RPC_ERROR_INVALID_PARAMS,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
  JSON_RPC_PARSE_KIND_BATCH,
  JSON_RPC_PARSE_KIND_ERROR,
  JSON_RPC_PARSE_KIND_NOTIFICATION,
  MCP_MAX_LINE_BYTES,
  MCP_MAX_SEARCH_LIMIT,
  MCP_METHOD_CANCELLED_NOTIFICATION,
  MCP_METHOD_INITIALIZE,
  MCP_METHOD_INITIALIZED_NOTIFICATION,
  MCP_METHOD_PING,
  MCP_METHOD_PROMPTS_GET,
  MCP_METHOD_PROMPTS_LIST,
  MCP_METHOD_TOOLS_CALL,
  MCP_METHOD_TOOLS_LIST,
  MCP_SERVER_NAME,
  MCP_TOOL_ERROR_AMBIGUOUS_PROMPT,
  MCP_TOOL_ERROR_DATABASE_BUSY,
  MCP_TOOL_ERROR_MISSING_REQUIRED_VARIABLES,
  MCP_TOOL_ERROR_PROMPT_NOT_FOUND,
  MCP_TOOL_GET_PROMPT,
  MCP_TOOL_LIST_FOLDERS,
  MCP_TOOL_RENDER_PROMPT,
  MCP_TOOL_SEARCH_PROMPTS,
  negotiateMcpProtocolVersion,
  parseJsonRpcRequestLine,
  type JsonRpcId,
  type JsonRpcOutgoingFrame,
  type JsonRpcResponse,
  type ParsedJsonRpcItem,
} from "./serve-mcp-protocol";
import {
  createReadOnlyMcpStore,
  isValidPromptTypeFilter,
  MCP_LOOKUP_STATUS_AMBIGUOUS,
  MCP_LOOKUP_STATUS_NOT_FOUND,
  MCP_RENDER_STATUS_MISSING_REQUIRED,
  type McpReadOnlyStore,
  type McpSearchPromptsInput,
} from "./serve-mcp-store";
import {
  CLI_VERSION,
  CliError,
  EXIT_CODES,
  type CliContext,
} from "./types";

const NEWLINE_BYTE = 0x0a;
const CARRIAGE_RETURN_BYTE = 0x0d;
const MAX_BUFFERED_LINE_BYTES_WITH_CR = MCP_MAX_LINE_BYTES + 1;
const FLAG_HELP_LONG = "--help";
const FLAG_HELP_SHORT = "-h";
const CLI_USAGE_ERROR_CODE = "USAGE_ERROR";
const CLI_IO_ERROR_CODE = "IO_ERROR";
const SIGNAL_SIGINT = "SIGINT";
const SIGNAL_SIGTERM = "SIGTERM";
const STREAM_EVENT_DATA = "data";
const STREAM_EVENT_END = "end";
const STREAM_EVENT_CLOSE = "close";
const STREAM_EVENT_ERROR = "error";
const ENCODING_UTF8 = "utf8";

const MSG_INTERNAL_SERVER_ERROR = "Internal server error";

const MSG_PROMPT_NOT_FOUND = "Prompt not found";
const MSG_AMBIGUOUS_PROMPT =
  "Multiple visible prompts match that title; please specify the exact prompt ID";
const MSG_DATABASE_BUSY =
  "PromptHub database is temporarily busy with maintenance or a write transaction; please retry";
const MSG_MISSING_REQUIRED_VARIABLES_PREFIX = "Missing required variables: ";
const MSG_UNKNOWN_TOOL_PREFIX = "Unknown read-only tool: ";
const MSG_UNKNOWN_TOOL_ARGUMENTS_PREFIX = "Unexpected argument(s) for ";
const MSG_METHOD_NOT_FOUND_PREFIX = "Method not found: ";

const ALLOWED_KEYS_SEARCH_PROMPTS = new Set<string>([
  "query",
  "tags",
  "folder",
  "type",
  "limit",
]);
const ALLOWED_KEYS_GET_PROMPT = new Set<string>([
  "id_or_title",
]);
const ALLOWED_KEYS_RENDER_PROMPT = new Set<string>([
  "id_or_title",
  "variables",
  "clipboard",
]);
const ALLOWED_KEYS_LIST_FOLDERS = new Set<string>([]);
const MSG_INVALID_SEARCH_PARAMS = "Invalid arguments for search_prompts";
const MSG_INVALID_GET_PROMPT_PARAMS =
  "Invalid arguments for get_prompt: id_or_title must be a non-empty string";
const MSG_INVALID_RENDER_PROMPT_PARAMS =
  "Invalid arguments for render_prompt";
const MSG_INVALID_TOOLS_CALL_PARAMS =
  "Invalid params for tools/call: name must be a non-empty string and arguments must be an object";
const MSG_INVALID_PROMPTS_GET_PARAMS =
  "Invalid params for prompts/get: name must be a non-empty string and arguments must be a string map";

/**
 * 将未知错误映射为可读错误摘要文本，仅用于 `stderr` 日志与脱敏错误响应。
 *
 * @param error - 捕获到的原始错误
 * @returns 字符串错误描述
 * @throws {never} 本函数不主动抛出异常
 */
function toSafeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * 判断底层异常是否由 SQLite 锁竞争或存储维护锁引起，以便向客户端返回可重试提示。
 *
 * @param error - 捕获到的原始异常
 * @returns 属于瞬态并发忙态返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isTransientDatabaseBusyError(error: unknown): boolean {
  if (error instanceof StorageMaintenanceBusyError) {
    return true;
  }

  const normalized = toSafeErrorMessage(error).toLowerCase();
  if (normalized.includes("database is locked")) {
    return true;
  }

  if (normalized.includes("database table is locked")) {
    return true;
  }

  if (normalized.includes("sqlite_busy")) {
    return true;
  }

  return false;
}

/**
 * 严格校验对象值为 `Record<string, string>`（每个值必须为字符串）。
 *
 * @param raw - 原始参数值
 * @returns 校验通过返回清洗后的键值副本，非法返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parseStringRecordParam(raw: unknown): Record<string, string> | null {
  if (raw === undefined) {
    return {};
  }

  if (!isPlainObjectRecord(raw)) {
    return null;
  }

  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      return null;
    }

    result[key] = value;
  }

  return result;
}

/**
 * 按工具 Schema 白名单检查入参中是否存在未声明的额外字段（严格对齐 `additionalProperties: false`）。
 *
 * @param args - 工具入参对象
 * @param allowedKeys - 该工具允许的顶层参数名集合
 * @returns 发现的未知参数名数组（为空表示全部合法）
 * @throws {never} 本函数不主动抛出异常
 */
function findUnknownToolArgumentKeys(
  args: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): string[] {
  const unknownKeys: string[] = [];

  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      unknownKeys.push(key);
    }
  }

  return unknownKeys;
}

/**
 * 构造包含具体未知字段名清单的工具参数校验错误响应（`-32602`）。
 *
 * @param id - JSON-RPC 请求 ID
 * @param toolName - 工具名称
 * @param unknownKeys - 非法未知字段名列表
 * @returns JSON-RPC `-32602` 错误响应
 * @throws {never} 本函数不主动抛出异常
 */
function buildUnknownToolArgumentsError(
  id: JsonRpcId,
  toolName: string,
  unknownKeys: readonly string[],
): JsonRpcResponse {
  return buildJsonRpcErrorResponse(
    id,
    JSON_RPC_ERROR_INVALID_PARAMS,
    `${MSG_UNKNOWN_TOOL_ARGUMENTS_PREFIX}${toolName}: ${unknownKeys.join(", ")}`,
    {
      tool: toolName,
      unknownArguments: unknownKeys,
    },
  );
}

/**
 * 校验并提取 `search_prompts` 工具入参。
 *
 * @param rawArgs - 工具调用原始 `arguments`
 * @returns 合法的结构化检索参数，非法返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parseSearchPromptsArgs(
  rawArgs: unknown,
): McpSearchPromptsInput | null {
  if (rawArgs === undefined) {
    return {};
  }

  if (!isPlainObjectRecord(rawArgs)) {
    return null;
  }

  const input: McpSearchPromptsInput = {};

  if (rawArgs.query !== undefined) {
    if (typeof rawArgs.query !== "string") {
      return null;
    }

    input.query = rawArgs.query;
  }

  if (rawArgs.tags !== undefined) {
    if (!Array.isArray(rawArgs.tags)) {
      return null;
    }

    const tags: string[] = [];
    for (const item of rawArgs.tags) {
      if (typeof item !== "string") {
        return null;
      }

      tags.push(item);
    }
    input.tags = tags;
  }

  if (rawArgs.folder !== undefined) {
    if (typeof rawArgs.folder !== "string") {
      return null;
    }

    input.folder = rawArgs.folder;
  }

  if (rawArgs.type !== undefined) {
    if (
      typeof rawArgs.type !== "string" ||
      !isValidPromptTypeFilter(rawArgs.type)
    ) {
      return null;
    }

    input.type = rawArgs.type;
  }

  if (rawArgs.limit !== undefined) {
    if (
      typeof rawArgs.limit !== "number" ||
      !Number.isInteger(rawArgs.limit) ||
      rawArgs.limit < 1
    ) {
      return null;
    }

    input.limit = Math.min(rawArgs.limit, MCP_MAX_SEARCH_LIMIT);
  }

  return input;
}

/**
 * 处理单个 `tools/call` 请求并路由到 4 个严格只读工具之一。
 *
 * @param id - JSON-RPC 请求 ID
 * @param params - `tools/call` 请求参数
 * @param store - 只读数据访问器
 * @returns JSON-RPC 2.0 响应对象
 * @throws {never} 本函数将所有工具错误封装为规范 JSON-RPC 或 MCP `isError` 响应
 */
function handleToolsCallRequest(
  id: JsonRpcId,
  params: unknown,
  store: McpReadOnlyStore,
): JsonRpcResponse {
  if (!isPlainObjectRecord(params)) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_INVALID_TOOLS_CALL_PARAMS,
    );
  }

  if (typeof params.name !== "string" || params.name.trim().length === 0) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_INVALID_TOOLS_CALL_PARAMS,
    );
  }

  const toolName = params.name.trim();
  const rawArguments = params.arguments;
  let toolArguments: Record<string, unknown> = {};

  if (rawArguments !== undefined) {
    if (!isPlainObjectRecord(rawArguments)) {
      return buildJsonRpcErrorResponse(
        id,
        JSON_RPC_ERROR_INVALID_PARAMS,
        MSG_INVALID_TOOLS_CALL_PARAMS,
      );
    }

    toolArguments = rawArguments;
  }

  if (toolName === MCP_TOOL_SEARCH_PROMPTS) {
    const unknownKeys = findUnknownToolArgumentKeys(
      toolArguments,
      ALLOWED_KEYS_SEARCH_PROMPTS,
    );
    if (unknownKeys.length > 0) {
      return buildUnknownToolArgumentsError(id, toolName, unknownKeys);
    }

    const parsedInput = parseSearchPromptsArgs(toolArguments);
    if (parsedInput === null) {
      return buildJsonRpcErrorResponse(
        id,
        JSON_RPC_ERROR_INVALID_PARAMS,
        MSG_INVALID_SEARCH_PARAMS,
      );
    }

    const result = store.searchPrompts(parsedInput);
    return buildJsonRpcSuccessResponse(
      id,
      buildMcpToolCallResult(result, false),
    );
  }

  if (toolName === MCP_TOOL_GET_PROMPT) {
    const unknownKeys = findUnknownToolArgumentKeys(
      toolArguments,
      ALLOWED_KEYS_GET_PROMPT,
    );
    if (unknownKeys.length > 0) {
      return buildUnknownToolArgumentsError(id, toolName, unknownKeys);
    }

    const idOrTitle = toolArguments.id_or_title;
    if (typeof idOrTitle !== "string" || idOrTitle.trim().length === 0) {
      return buildJsonRpcErrorResponse(
        id,
        JSON_RPC_ERROR_INVALID_PARAMS,
        MSG_INVALID_GET_PROMPT_PARAMS,
      );
    }

    const lookup = store.getPrompt(idOrTitle);
    if (lookup.status === MCP_LOOKUP_STATUS_NOT_FOUND) {
      return buildJsonRpcSuccessResponse(
        id,
        buildMcpToolCallResult(
          {
            error: {
              code: MCP_TOOL_ERROR_PROMPT_NOT_FOUND,
              message: MSG_PROMPT_NOT_FOUND,
            },
          },
          true,
        ),
      );
    }

    if (lookup.status === MCP_LOOKUP_STATUS_AMBIGUOUS) {
      return buildJsonRpcSuccessResponse(
        id,
        buildMcpToolCallResult(
          {
            error: {
              code: MCP_TOOL_ERROR_AMBIGUOUS_PROMPT,
              message: MSG_AMBIGUOUS_PROMPT,
              candidates: lookup.candidates,
            },
          },
          true,
        ),
      );
    }

    return buildJsonRpcSuccessResponse(
      id,
      buildMcpToolCallResult(lookup.detail, false),
    );
  }

  if (toolName === MCP_TOOL_RENDER_PROMPT) {
    const unknownKeys = findUnknownToolArgumentKeys(
      toolArguments,
      ALLOWED_KEYS_RENDER_PROMPT,
    );
    if (unknownKeys.length > 0) {
      return buildUnknownToolArgumentsError(id, toolName, unknownKeys);
    }

    const idOrTitle = toolArguments.id_or_title;
    if (typeof idOrTitle !== "string" || idOrTitle.trim().length === 0) {
      return buildJsonRpcErrorResponse(
        id,
        JSON_RPC_ERROR_INVALID_PARAMS,
        MSG_INVALID_RENDER_PROMPT_PARAMS,
      );
    }

    const variables = parseStringRecordParam(toolArguments.variables);
    if (variables === null) {
      return buildJsonRpcErrorResponse(
        id,
        JSON_RPC_ERROR_INVALID_PARAMS,
        MSG_INVALID_RENDER_PROMPT_PARAMS,
      );
    }

    let clipboardText = "";
    if (toolArguments.clipboard !== undefined) {
      if (typeof toolArguments.clipboard !== "string") {
        return buildJsonRpcErrorResponse(
          id,
          JSON_RPC_ERROR_INVALID_PARAMS,
          MSG_INVALID_RENDER_PROMPT_PARAMS,
        );
      }

      clipboardText = toolArguments.clipboard;
    }

    const outcome = store.renderPrompt(idOrTitle, variables, clipboardText);
    if (outcome.status === MCP_LOOKUP_STATUS_NOT_FOUND) {
      return buildJsonRpcSuccessResponse(
        id,
        buildMcpToolCallResult(
          {
            error: {
              code: MCP_TOOL_ERROR_PROMPT_NOT_FOUND,
              message: MSG_PROMPT_NOT_FOUND,
            },
          },
          true,
        ),
      );
    }

    if (outcome.status === MCP_LOOKUP_STATUS_AMBIGUOUS) {
      return buildJsonRpcSuccessResponse(
        id,
        buildMcpToolCallResult(
          {
            error: {
              code: MCP_TOOL_ERROR_AMBIGUOUS_PROMPT,
              message: MSG_AMBIGUOUS_PROMPT,
              candidates: outcome.candidates,
            },
          },
          true,
        ),
      );
    }

    if (outcome.status === MCP_RENDER_STATUS_MISSING_REQUIRED) {
      return buildJsonRpcSuccessResponse(
        id,
        buildMcpToolCallResult(
          {
            error: {
              code: MCP_TOOL_ERROR_MISSING_REQUIRED_VARIABLES,
              message: `${MSG_MISSING_REQUIRED_VARIABLES_PREFIX}${outcome.missingVariables.join(", ")}`,
              promptId: outcome.promptId,
              promptTitle: outcome.promptTitle,
              missingVariables: outcome.missingVariables,
              variables: outcome.variables,
            },
          },
          true,
        ),
      );
    }

    return buildJsonRpcSuccessResponse(
      id,
      buildMcpToolCallResult(outcome.result, false),
    );
  }

  if (toolName === MCP_TOOL_LIST_FOLDERS) {
    const unknownKeys = findUnknownToolArgumentKeys(
      toolArguments,
      ALLOWED_KEYS_LIST_FOLDERS,
    );
    if (unknownKeys.length > 0) {
      return buildUnknownToolArgumentsError(id, toolName, unknownKeys);
    }

    const result = store.listFolders();
    return buildJsonRpcSuccessResponse(
      id,
      buildMcpToolCallResult(result, false),
    );
  }

  return buildJsonRpcErrorResponse(
    id,
    JSON_RPC_ERROR_INVALID_PARAMS,
    `${MSG_UNKNOWN_TOOL_PREFIX}${toolName}`,
  );
}

/**
 * 处理单个 `prompts/get` MCP 协议请求。
 *
 * @param id - JSON-RPC 请求 ID
 * @param params - `prompts/get` 参数（`name` 与可选 `arguments`）
 * @param store - 只读数据访问器
 * @returns JSON-RPC 2.0 响应对象
 * @throws {never} 本函数不主动抛出异常
 */
function handlePromptsGetRequest(
  id: JsonRpcId,
  params: unknown,
  store: McpReadOnlyStore,
): JsonRpcResponse {
  if (!isPlainObjectRecord(params)) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_INVALID_PROMPTS_GET_PARAMS,
    );
  }

  if (typeof params.name !== "string" || params.name.trim().length === 0) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_INVALID_PROMPTS_GET_PARAMS,
    );
  }

  const parsedArguments = parseStringRecordParam(params.arguments);
  if (parsedArguments === null) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_INVALID_PROMPTS_GET_PARAMS,
    );
  }

  const outcome = store.getMcpPrompt(params.name, parsedArguments);
  if (outcome.status === MCP_LOOKUP_STATUS_NOT_FOUND) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_PROMPT_NOT_FOUND,
    );
  }

  if (outcome.status === MCP_LOOKUP_STATUS_AMBIGUOUS) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      MSG_AMBIGUOUS_PROMPT,
      {
        candidates: outcome.candidates,
      },
    );
  }

  if (outcome.status === MCP_RENDER_STATUS_MISSING_REQUIRED) {
    return buildJsonRpcErrorResponse(
      id,
      JSON_RPC_ERROR_INVALID_PARAMS,
      `${MSG_MISSING_REQUIRED_VARIABLES_PREFIX}${outcome.missingVariables.join(", ")}`,
      {
        missingVariables: outcome.missingVariables,
      },
    );
  }

  return buildJsonRpcSuccessResponse(id, outcome.result);
}

/**
 * 分发单条已解析的 JSON-RPC 消息（请求、通知或解析错误），供单帧与批量数组统一复用。
 *
 * @param parsed - 单条解析后的 JSON-RPC 消息项
 * @param store - 只读数据访问器
 * @param logError - 诊断日志回调（严格写向 `stderr`）
 * @returns 通知返回 `null`，请求或错误项返回 JSON-RPC 2.0 响应对象
 * @throws {never} 本函数捕获所有业务异常并映射为规范错误响应
 */
function dispatchParsedJsonRpcItem(
  parsed: ParsedJsonRpcItem,
  store: McpReadOnlyStore,
  logError: (message: string) => void,
): JsonRpcResponse | null {
  if (parsed.kind === JSON_RPC_PARSE_KIND_ERROR) {
    return parsed.response;
  }

  if (parsed.kind === JSON_RPC_PARSE_KIND_NOTIFICATION) {
    if (
      parsed.method !== MCP_METHOD_INITIALIZED_NOTIFICATION &&
      parsed.method !== MCP_METHOD_CANCELLED_NOTIFICATION
    ) {
      logError(`[serve-mcp] Ignored unknown notification: ${parsed.method}`);
    }

    return null;
  }

  try {
    if (parsed.method === MCP_METHOD_INITIALIZE) {
      let requestedVersion: unknown = undefined;
      if (isPlainObjectRecord(parsed.params)) {
        requestedVersion = parsed.params.protocolVersion;
      }

      return buildJsonRpcSuccessResponse(parsed.id, {
        protocolVersion: negotiateMcpProtocolVersion(requestedVersion),
        capabilities: {
          tools: {},
          prompts: {},
        },
        serverInfo: {
          name: MCP_SERVER_NAME,
          version: CLI_VERSION,
        },
      });
    }

    if (parsed.method === MCP_METHOD_PING) {
      return buildJsonRpcSuccessResponse(parsed.id, {});
    }

    if (parsed.method === MCP_METHOD_TOOLS_LIST) {
      return buildJsonRpcSuccessResponse(parsed.id, {
        tools: getReadOnlyMcpToolDefinitions(),
      });
    }

    if (parsed.method === MCP_METHOD_TOOLS_CALL) {
      return handleToolsCallRequest(parsed.id, parsed.params, store);
    }

    if (parsed.method === MCP_METHOD_PROMPTS_LIST) {
      return buildJsonRpcSuccessResponse(parsed.id, {
        prompts: store.listMcpPrompts(),
      });
    }

    if (parsed.method === MCP_METHOD_PROMPTS_GET) {
      return handlePromptsGetRequest(parsed.id, parsed.params, store);
    }

    return buildJsonRpcErrorResponse(
      parsed.id,
      JSON_RPC_ERROR_METHOD_NOT_FOUND,
      `${MSG_METHOD_NOT_FOUND_PREFIX}${parsed.method}`,
    );
  } catch (error) {
    logError(
      `[serve-mcp] Request failed (${parsed.method}): ${toSafeErrorMessage(error)}`,
    );

    if (isTransientDatabaseBusyError(error)) {
      if (parsed.method === MCP_METHOD_TOOLS_CALL) {
        return buildJsonRpcSuccessResponse(
          parsed.id,
          buildMcpToolCallResult(
            {
              error: {
                code: MCP_TOOL_ERROR_DATABASE_BUSY,
                message: MSG_DATABASE_BUSY,
              },
            },
            true,
          ),
        );
      }

      return buildJsonRpcErrorResponse(
        parsed.id,
        JSON_RPC_ERROR_INTERNAL,
        MSG_DATABASE_BUSY,
      );
    }

    return buildJsonRpcErrorResponse(
      parsed.id,
      JSON_RPC_ERROR_INTERNAL,
      MSG_INTERNAL_SERVER_ERROR,
    );
  }
}

/**
 * 创建纯函数风格的 MCP JSON-RPC 行分发器，供 stdio 循环与单元测试共用。
 * 支持单消息与 JSON-RPC 2.0 / MCP `2025-03-26` 非空批量请求数组。
 *
 * @param store - 只读资产库访问器（默认使用每请求短生命周期只读 SQLite 实现）
 * @param logError - 诊断日志回调（严格写向 `stderr`，不得污染 `stdout`）
 * @returns 单行 JSON-RPC 文本处理函数（纯通知行或纯通知批次返回 `null`，其余返回单响应或响应数组）
 * @throws {never} 本函数不主动抛出异常
 */
export function createServeMcpDispatcher(
  store: McpReadOnlyStore = createReadOnlyMcpStore(),
  logError: (message: string) => void = () => undefined,
): (rawLine: string) => JsonRpcOutgoingFrame | null {
  return (rawLine: string): JsonRpcOutgoingFrame | null => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return null;
    }

    const parsed = parseJsonRpcRequestLine(trimmed);
    if (parsed.kind === JSON_RPC_PARSE_KIND_BATCH) {
      const batchResponses: JsonRpcResponse[] = [];

      for (const item of parsed.items) {
        const response = dispatchParsedJsonRpcItem(item, store, logError);
        if (response !== null) {
          batchResponses.push(response);
        }
      }

      if (batchResponses.length === 0) {
        return null;
      }

      return batchResponses;
    }

    return dispatchParsedJsonRpcItem(parsed, store, logError);
  };
}

/**
 * 将单条或批量 JSON-RPC 响应以严格单行 NDJSON 形式写入 `stdout`。
 *
 * @param context - CLI 运行上下文
 * @param response - 待发送的 JSON-RPC 2.0 单响应或批量响应数组
 * @throws {never} 本函数不主动抛出异常
 */
function writeJsonRpcLine(
  context: CliContext,
  response: JsonRpcOutgoingFrame,
): void {
  const serialized = JSON.stringify(response);
  if (context.io.stdoutRaw) {
    context.io.stdoutRaw(`${serialized}\n`);
    return;
  }

  context.io.stdout(serialized);
}

/**
 * 以有界内存 NDJSON 帧读取器运行 stdio MCP 服务端，直到 `stdin` EOF 或收到 `SIGINT`/`SIGTERM`。
 * 超出 `MCP_MAX_LINE_BYTES`（1 MiB，不含行尾 `\r\n` / `\n`）的单行会在流式扫描阶段即时丢弃多余字节并回写 `-32600`，
 * 防止恶意超长输入导致内存膨胀或进程崩溃。
 *
 * @param stdin - 标准输入可读流
 * @param context - CLI 运行上下文
 * @param dispatchLine - 单行 JSON-RPC 处理器
 * @param registerProcessSignals - 是否挂载进程级 `SIGINT` / `SIGTERM` 退出监听
 * @returns 优雅退出时解析的 Promise
 * @throws {never} 流级异常通过 `stderr` 记录并优雅结束
 */
export async function runServeMcpStdioLoop(
  stdin: Readable,
  context: CliContext,
  dispatchLine: (rawLine: string) => JsonRpcOutgoingFrame | null,
  registerProcessSignals: boolean,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let bufferedChunks: Buffer[] = [];
    let bufferedBytes = 0;
    let discardingOversizedLine = false;
    let finished = false;
    let shuttingDown = false;

    const emitResponse = (response: JsonRpcOutgoingFrame | null): void => {
      if (response === null) {
        return;
      }

      writeJsonRpcLine(context, response);
    };

    const flushCurrentLine = (terminatedByNewline: boolean): void => {
      if (discardingOversizedLine) {
        discardingOversizedLine = false;
        bufferedChunks = [];
        bufferedBytes = 0;
        emitResponse(buildOversizedLineErrorResponse());
        return;
      }

      if (bufferedBytes === 0) {
        return;
      }

      const fullBuffer = Buffer.concat(bufferedChunks, bufferedBytes);
      bufferedChunks = [];
      bufferedBytes = 0;

      let effectiveLength = fullBuffer.length;
      if (
        terminatedByNewline &&
        effectiveLength > 0 &&
        fullBuffer[effectiveLength - 1] === CARRIAGE_RETURN_BYTE
      ) {
        effectiveLength -= 1;
      }

      if (effectiveLength > MCP_MAX_LINE_BYTES) {
        emitResponse(buildOversizedLineErrorResponse());
        return;
      }

      const lineText = fullBuffer
        .subarray(0, effectiveLength)
        .toString(ENCODING_UTF8);
      emitResponse(dispatchLine(lineText));
    };

    const appendSegmentBytes = (segment: Buffer): void => {
      if (segment.length === 0) {
        return;
      }

      if (discardingOversizedLine) {
        return;
      }

      if (bufferedBytes + segment.length > MAX_BUFFERED_LINE_BYTES_WITH_CR) {
        discardingOversizedLine = true;
        bufferedChunks = [];
        bufferedBytes = 0;
        return;
      }

      bufferedChunks.push(segment);
      bufferedBytes += segment.length;
    };

    const finishGracefully = (): void => {
      if (finished) {
        return;
      }

      finished = true;
      stdin.off(STREAM_EVENT_DATA, handleData);
      stdin.off(STREAM_EVENT_END, handleEnd);
      stdin.off(STREAM_EVENT_CLOSE, handleClose);
      stdin.off(STREAM_EVENT_ERROR, handleError);

      if (registerProcessSignals) {
        process.off(SIGNAL_SIGINT, handleSignal);
        process.off(SIGNAL_SIGTERM, handleSignal);
      }

      if (typeof stdin.pause === "function") {
        stdin.pause();
      }

      resolve();
    };

    const handleData = (rawChunk: Buffer | string): void => {
      if (shuttingDown || finished) {
        return;
      }

      let chunk: Buffer;
      if (Buffer.isBuffer(rawChunk)) {
        chunk = rawChunk;
      } else {
        chunk = Buffer.from(rawChunk, ENCODING_UTF8);
      }

      let sliceStart = 0;
      let newlineIndex = chunk.indexOf(NEWLINE_BYTE, sliceStart);

      while (newlineIndex !== -1) {
        appendSegmentBytes(chunk.subarray(sliceStart, newlineIndex));
        flushCurrentLine(true);
        if (shuttingDown || finished) {
          return;
        }

        sliceStart = newlineIndex + 1;
        newlineIndex = chunk.indexOf(NEWLINE_BYTE, sliceStart);
      }

      if (sliceStart < chunk.length) {
        appendSegmentBytes(chunk.subarray(sliceStart));
      }
    };

    const handleEnd = (): void => {
      if (!shuttingDown) {
        flushCurrentLine(false);
      }
      finishGracefully();
    };

    const handleClose = (): void => {
      finishGracefully();
    };

    const handleError = (error: unknown): void => {
      context.io.stderr(
        `[serve-mcp] stdin error: ${toSafeErrorMessage(error)}`,
      );
      finishGracefully();
    };

    const handleSignal = (): void => {
      shuttingDown = true;
      finishGracefully();
    };

    stdin.on(STREAM_EVENT_DATA, handleData);
    stdin.on(STREAM_EVENT_END, handleEnd);
    stdin.on(STREAM_EVENT_CLOSE, handleClose);
    stdin.on(STREAM_EVENT_ERROR, handleError);

    if (registerProcessSignals) {
      process.on(SIGNAL_SIGINT, handleSignal);
      process.on(SIGNAL_SIGTERM, handleSignal);
    }

    if (typeof stdin.resume === "function") {
      stdin.resume();
    }
  });
}

/**
 * `prompthub serve-mcp` 命令入口：处理 `--help`、参数校验并启动本地只读 stdio MCP Server。
 *
 * @param args - `serve-mcp` 之后的参数数组
 * @param context - CLI 运行上下文
 * @param store - 可选注入的只读数据访问器（默认使用按请求打开关闭的只读 SQLite 实现）
 * @throws {CliError} 传入未知选项、多余位置参数或标准输入流不可用时抛出
 */
export async function handleServeMcpCommand(
  args: string[],
  context: CliContext,
  store: McpReadOnlyStore = createReadOnlyMcpStore(),
): Promise<void> {
  const { optionArgs, literalArgs } = splitArgsAtTerminator(args);

  if (
    optionArgs.includes(FLAG_HELP_LONG) ||
    optionArgs.includes(FLAG_HELP_SHORT)
  ) {
    context.io.stdout(SERVE_MCP_HELP);
    return;
  }

  ensureNoUnknownOptions(optionArgs);

  if (optionArgs.length > 0 || literalArgs.length > 0) {
    const unexpected = [...optionArgs, ...literalArgs].join(", ");
    throw new CliError(
      CLI_USAGE_ERROR_CODE,
      `serve-mcp 不接受额外位置参数: ${unexpected}`,
      EXIT_CODES.USAGE,
    );
  }

  const stdin = context.io.stdin;
  if (!stdin) {
    throw new CliError(
      CLI_IO_ERROR_CODE,
      "无法启动 serve-mcp：标准输入流不可用",
      EXIT_CODES.IO,
    );
  }

  const dispatchLine = createServeMcpDispatcher(store, (message) => {
    context.io.stderr(message);
  });
  const shouldRegisterSignals = stdin === process.stdin;

  const originalDebug = console.debug;
  console.debug = () => undefined;

  try {
    await runServeMcpStdioLoop(
      stdin,
      context,
      dispatchLine,
      shouldRegisterSignals,
    );
  } finally {
    console.debug = originalDebug;
  }
}
