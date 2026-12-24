/** JSON-RPC 2.0 协议版本号常量。 */
export const JSON_RPC_VERSION = "2.0" as const;

/** MCP 服务端注册名称。 */
export const MCP_SERVER_NAME = "prompthub" as const;

/** 本服务端支持的 MCP 协议版本清单（按优先顺序排列）。 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-03-26",
  "2024-11-05",
] as const;

/** 客户端未指定或声明未知版本时的默认协商协议版本。 */
export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-03-26" as const;

/** 单条 NDJSON 输入行允许的最大 UTF-8 字节上限（1 MiB，不含行尾换行符），防止恶意超长行引发 OOM。 */
export const MCP_MAX_LINE_BYTES = 1024 * 1024;

/** 单个 JSON-RPC 批量请求数组允许的最大条目数，防止恶意超大批次放大计算开销。 */
export const MCP_MAX_BATCH_SIZE = 100;

/** JSON-RPC 2.0 标准错误码：JSON 解析失败。 */
export const JSON_RPC_ERROR_PARSE = -32700;

/** JSON-RPC 2.0 标准错误码：非法请求对象或超限帧。 */
export const JSON_RPC_ERROR_INVALID_REQUEST = -32600;

/** JSON-RPC 2.0 标准错误码：方法不存在。 */
export const JSON_RPC_ERROR_METHOD_NOT_FOUND = -32601;

/** JSON-RPC 2.0 标准错误码：参数非法。 */
export const JSON_RPC_ERROR_INVALID_PARAMS = -32602;

/** JSON-RPC 2.0 标准错误码：服务端内部错误。 */
export const JSON_RPC_ERROR_INTERNAL = -32603;

/** MCP 核心方法常量。 */
export const MCP_METHOD_INITIALIZE = "initialize" as const;
export const MCP_METHOD_INITIALIZED_NOTIFICATION =
  "notifications/initialized" as const;
export const MCP_METHOD_CANCELLED_NOTIFICATION =
  "notifications/cancelled" as const;
export const MCP_METHOD_PING = "ping" as const;
export const MCP_METHOD_TOOLS_LIST = "tools/list" as const;
export const MCP_METHOD_TOOLS_CALL = "tools/call" as const;
export const MCP_METHOD_PROMPTS_LIST = "prompts/list" as const;
export const MCP_METHOD_PROMPTS_GET = "prompts/get" as const;

/** 4 个严格只读 MCP 工具名称常量。 */
export const MCP_TOOL_SEARCH_PROMPTS = "search_prompts" as const;
export const MCP_TOOL_GET_PROMPT = "get_prompt" as const;
export const MCP_TOOL_RENDER_PROMPT = "render_prompt" as const;
export const MCP_TOOL_LIST_FOLDERS = "list_folders" as const;

/** MCP 文本内容块类型常量。 */
export const MCP_CONTENT_TYPE_TEXT = "text" as const;

/** MCP Prompt 消息角色常量（遵循 MCP 规范仅允许 user / assistant）。 */
export const MCP_MESSAGE_ROLE_USER = "user" as const;

/** `search_prompts` 默认与最大返回条数上限。 */
export const MCP_DEFAULT_SEARCH_LIMIT = 20;
export const MCP_MAX_SEARCH_LIMIT = 50;

/** `prompts/list` 单次返回的最大公开 Prompt 条数上限。 */
export const MCP_MAX_PROMPTS_LIST_LIMIT = 200;

/** 工具级结构化错误码常量。 */
export const MCP_TOOL_ERROR_PROMPT_NOT_FOUND = "PROMPT_NOT_FOUND" as const;
export const MCP_TOOL_ERROR_AMBIGUOUS_PROMPT = "AMBIGUOUS_PROMPT" as const;
export const MCP_TOOL_ERROR_MISSING_REQUIRED_VARIABLES =
  "MISSING_REQUIRED_VARIABLES" as const;
export const MCP_TOOL_ERROR_DATABASE_BUSY = "DATABASE_BUSY" as const;

const PARSE_KIND_REQUEST = "request" as const;
const PARSE_KIND_NOTIFICATION = "notification" as const;
const PARSE_KIND_ERROR = "error" as const;
const PARSE_KIND_BATCH = "batch" as const;

const JSON_RPC_PARSE_ERROR_MESSAGE = "Parse error: invalid JSON payload";
const JSON_RPC_INVALID_REQUEST_MESSAGE =
  "Invalid Request: expected JSON-RPC 2.0 object with non-empty method";
const JSON_RPC_INVALID_BATCH_MESSAGE =
  "Invalid Request: JSON-RPC batch must be a non-empty array";
const JSON_RPC_BATCH_TOO_LARGE_MESSAGE = `Invalid Request: JSON-RPC batch exceeds maximum size of ${MCP_MAX_BATCH_SIZE} items`;
const JSON_RPC_INVALID_ID_MESSAGE =
  "Invalid Request: MCP request id must be a string or integer";
const JSON_RPC_LINE_TOO_LARGE_MESSAGE = `Invalid Request: line exceeds maximum size of ${MCP_MAX_LINE_BYTES} bytes`;

/** 合法 MCP 入站请求 ID 类型（按规范仅允许字符串或整数）。 */
export type JsonRpcRequestId = string | number;

/** JSON-RPC 2.0 出站响应 ID 类型（仅无法确定请求 ID 的错误响应使用 `null`）。 */
export type JsonRpcId = JsonRpcRequestId | null;

/** JSON-RPC 2.0 成功响应帧。 */
export interface JsonRpcSuccessResponse {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  result: unknown;
}

/** JSON-RPC 2.0 错误详情对象。 */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** JSON-RPC 2.0 错误响应帧。 */
export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

/** JSON-RPC 2.0 出站响应联合类型。 */
export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

/** 单条或批量 JSON-RPC 出站帧类型。 */
export type JsonRpcOutgoingFrame = JsonRpcResponse | JsonRpcResponse[];

/** 解析单条 JSON-RPC 消息对象后的判别联合结果。 */
export type ParsedJsonRpcItem =
  | {
      kind: typeof PARSE_KIND_REQUEST;
      id: JsonRpcRequestId;
      method: string;
      params: unknown;
    }
  | {
      kind: typeof PARSE_KIND_NOTIFICATION;
      method: string;
      params: unknown;
    }
  | {
      kind: typeof PARSE_KIND_ERROR;
      response: JsonRpcErrorResponse;
    };

/** 解析单行 NDJSON 输入后的判别联合结果（支持单消息与非空批量数组）。 */
export type ParsedJsonRpcLine =
  | ParsedJsonRpcItem
  | {
      kind: typeof PARSE_KIND_BATCH;
      items: ParsedJsonRpcItem[];
    };

/** MCP 工具文本内容项。 */
export interface McpTextContentBlock {
  type: typeof MCP_CONTENT_TYPE_TEXT;
  text: string;
}

/** MCP `tools/call` 标准返回载荷。 */
export interface McpToolCallResult {
  content: McpTextContentBlock[];
  isError: boolean;
}

/** MCP `tools/list` 单个工具描述定义。 */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** MCP `prompts/list` 变量参数定义。 */
export interface McpPromptArgumentDefinition {
  name: string;
  description: string;
  required: boolean;
}

/** MCP `prompts/list` 条目定义。 */
export interface McpPromptListEntry {
  name: string;
  title: string;
  description: string;
  arguments: McpPromptArgumentDefinition[];
}

/** MCP `prompts/get` 单条消息定义。 */
export interface McpPromptMessage {
  role: typeof MCP_MESSAGE_ROLE_USER;
  content: McpTextContentBlock;
}

/** MCP `prompts/get` 返回结构。 */
export interface McpPromptGetResult {
  description: string;
  messages: McpPromptMessage[];
}

/** 判别类型常量导出，供命令分发器复用，避免内联字面量。 */
export const JSON_RPC_PARSE_KIND_REQUEST = PARSE_KIND_REQUEST;
export const JSON_RPC_PARSE_KIND_NOTIFICATION = PARSE_KIND_NOTIFICATION;
export const JSON_RPC_PARSE_KIND_ERROR = PARSE_KIND_ERROR;
export const JSON_RPC_PARSE_KIND_BATCH = PARSE_KIND_BATCH;

/**
 * 判断未知值是否为普通键值对对象（排除 `null` 与数组）。
 *
 * @param value - 待判定值
 * @returns 普通对象返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPlainObjectRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object") {
    return false;
  }

  if (value === null) {
    return false;
  }

  if (Array.isArray(value)) {
    return false;
  }

  return true;
}

/**
 * 校验 MCP 请求 `id` 字段是否合法（按 MCP 规范仅允许 `string` 或整数，不允许 `null` 或小数）。
 *
 * @param value - 原始 `id` 字段值
 * @returns 合法返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function isValidJsonRpcRequestId(value: unknown): value is JsonRpcRequestId {
  if (typeof value === "string") {
    return true;
  }

  if (typeof value === "number" && Number.isInteger(value)) {
    return true;
  }

  return false;
}

/**
 * 构造标准 JSON-RPC 2.0 成功响应对象。
 *
 * @param id - 请求关联 ID
 * @param result - 响应结果载荷
 * @returns JSON-RPC 2.0 成功响应
 * @throws {never} 本函数不主动抛出异常
 */
export function buildJsonRpcSuccessResponse(
  id: JsonRpcId,
  result: unknown,
): JsonRpcSuccessResponse {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    result,
  };
}

/**
 * 构造标准 JSON-RPC 2.0 错误响应对象。
 *
 * @param id - 请求关联 ID（无法解析时传 `null`）
 * @param code - JSON-RPC 整数错误码
 * @param message - 可读错误描述
 * @param data - 可选结构化附加错误数据
 * @returns JSON-RPC 2.0 错误响应
 * @throws {never} 本函数不主动抛出异常
 */
export function buildJsonRpcErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  const errorObject: JsonRpcErrorObject = {
    code,
    message,
  };

  if (data !== undefined) {
    errorObject.data = data;
  }

  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    error: errorObject,
  };
}

/**
 * 构造单行超出最大字节上限时的规范 JSON-RPC 错误响应。
 *
 * @returns 带 `-32600` 错误码的 JSON-RPC 错误响应
 * @throws {never} 本函数不主动抛出异常
 */
export function buildOversizedLineErrorResponse(): JsonRpcErrorResponse {
  return buildJsonRpcErrorResponse(
    null,
    JSON_RPC_ERROR_INVALID_REQUEST,
    JSON_RPC_LINE_TOO_LARGE_MESSAGE,
    {
      maxLineBytes: MCP_MAX_LINE_BYTES,
    },
  );
}

/**
 * 构造标准 MCP `tools/call` 文本载荷返回（成功或业务级错误）。
 *
 * @param payload - 可序列化为 JSON 的结构化结果
 * @param isError - 是否标记为工具执行错误
 * @returns 标准 MCP `tools/call` 返回对象
 * @throws {never} 本函数不主动抛出异常
 */
export function buildMcpToolCallResult(
  payload: unknown,
  isError: boolean,
): McpToolCallResult {
  return {
    content: [
      {
        type: MCP_CONTENT_TYPE_TEXT,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

/**
 * 依据客户端在 `initialize` 请求中声明的版本协商最终协议版本。
 * 若命中受支持版本则原样回传，否则回退为默认最新版本。
 *
 * @param requestedVersion - 客户端请求的 `protocolVersion`
 * @returns 最终协商的 MCP 协议版本字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function negotiateMcpProtocolVersion(requestedVersion: unknown): string {
  if (typeof requestedVersion === "string") {
    for (const supported of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      if (supported === requestedVersion) {
        return supported;
      }
    }
  }

  return MCP_DEFAULT_PROTOCOL_VERSION;
}

/**
 * 校验并归类单个已反序列化的 JSON-RPC 消息对象（用于单帧与批量数组逐项校验）。
 *
 * @param value - 已解析的单个 JSON 值
 * @returns 规范化的请求、通知或单条错误响应
 * @throws {never} 本函数不主动抛出异常
 */
function parseJsonRpcMessageValue(value: unknown): ParsedJsonRpcItem {
  if (!isPlainObjectRecord(value)) {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        null,
        JSON_RPC_ERROR_INVALID_REQUEST,
        JSON_RPC_INVALID_REQUEST_MESSAGE,
      ),
    };
  }

  const hasIdProperty = Object.prototype.hasOwnProperty.call(value, "id");
  const rawId = value.id;
  if (hasIdProperty && !isValidJsonRpcRequestId(rawId)) {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        null,
        JSON_RPC_ERROR_INVALID_REQUEST,
        JSON_RPC_INVALID_ID_MESSAGE,
      ),
    };
  }

  let responseId: JsonRpcId = null;
  if (hasIdProperty && isValidJsonRpcRequestId(rawId)) {
    responseId = rawId;
  }

  if (value.jsonrpc !== JSON_RPC_VERSION) {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        responseId,
        JSON_RPC_ERROR_INVALID_REQUEST,
        JSON_RPC_INVALID_REQUEST_MESSAGE,
      ),
    };
  }

  if (typeof value.method !== "string" || value.method.trim().length === 0) {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        responseId,
        JSON_RPC_ERROR_INVALID_REQUEST,
        JSON_RPC_INVALID_REQUEST_MESSAGE,
      ),
    };
  }

  if (!hasIdProperty) {
    return {
      kind: PARSE_KIND_NOTIFICATION,
      method: value.method,
      params: value.params,
    };
  }

  return {
    kind: PARSE_KIND_REQUEST,
    id: rawId as JsonRpcRequestId,
    method: value.method,
    params: value.params,
  };
}

/**
 * 解析单行 NDJSON 文本并校验 JSON-RPC 2.0 帧格式，准确区分单请求、通知、非空批量数组与协议错误。
 *
 * @param rawLine - 去除行尾换行符后的单行文本
 * @returns 规范化的单条消息、批量条目数组或待回写的 JSON-RPC 错误响应
 * @throws {never} 本函数捕获所有 JSON 解析错误而不向外抛出
 */
export function parseJsonRpcRequestLine(rawLine: string): ParsedJsonRpcLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        null,
        JSON_RPC_ERROR_PARSE,
        JSON_RPC_PARSE_ERROR_MESSAGE,
      ),
    };
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return {
        kind: PARSE_KIND_ERROR,
        response: buildJsonRpcErrorResponse(
          null,
          JSON_RPC_ERROR_INVALID_REQUEST,
          JSON_RPC_INVALID_BATCH_MESSAGE,
        ),
      };
    }

    if (parsed.length > MCP_MAX_BATCH_SIZE) {
      return {
        kind: PARSE_KIND_ERROR,
        response: buildJsonRpcErrorResponse(
          null,
          JSON_RPC_ERROR_INVALID_REQUEST,
          JSON_RPC_BATCH_TOO_LARGE_MESSAGE,
          {
            maxBatchSize: MCP_MAX_BATCH_SIZE,
          },
        ),
      };
    }

    const items: ParsedJsonRpcItem[] = [];
    for (const element of parsed) {
      items.push(parseJsonRpcMessageValue(element));
    }

    return {
      kind: PARSE_KIND_BATCH,
      items,
    };
  }

  return parseJsonRpcMessageValue(parsed);
}

/**
 * 返回 4 个严格只读 MCP 工具的静态 JSON Schema 元信息清单。
 * 刻意不包含任何创建、修改、删除、分享或公开发布能力，守住本地只读资产底座边界。
 *
 * @returns 只读工具定义列表
 * @throws {never} 本函数不主动抛出异常
 */
export function getReadOnlyMcpToolDefinitions(): McpToolDefinition[] {
  return [
    {
      name: MCP_TOOL_SEARCH_PROMPTS,
      description:
        "Search visible non-private prompts in the local PromptHub library by multi-word keyword, tags, folder, or prompt type. Returns bounded summaries only.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description:
              "Optional keyword query (whitespace-separated multi-term AND matching title, description, prompts, notes, and tags).",
          },
          tags: {
            type: "array",
            items: {
              type: "string",
            },
            description:
              "Optional list of tags; returned prompts must contain all specified tags (case-insensitive).",
          },
          folder: {
            type: "string",
            description:
              "Optional non-private folder ID or exact folder name to filter within (including its non-private subfolders).",
          },
          type: {
            type: "string",
            enum: [
              "text",
              "image",
              "video",
            ],
            description: "Optional prompt type filter.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MCP_MAX_SEARCH_LIMIT,
            description: `Maximum number of items to return (default ${MCP_DEFAULT_SEARCH_LIMIT}, max ${MCP_MAX_SEARCH_LIMIT}).`,
          },
        },
      },
    },
    {
      name: MCP_TOOL_GET_PROMPT,
      description:
        "Fetch the full read-only content and variable definitions of a visible non-private prompt by exact ID or title.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: [
          "id_or_title",
        ],
        properties: {
          id_or_title: {
            type: "string",
            description: "Prompt ID or exact title.",
          },
        },
      },
    },
    {
      name: MCP_TOOL_RENDER_PROMPT,
      description:
        "Render a visible non-private prompt using PromptHub's unified variable engine (defaults, inline select options, system variables, and {{CLIPBOARD}}).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: [
          "id_or_title",
        ],
        properties: {
          id_or_title: {
            type: "string",
            description: "Prompt ID or exact title.",
          },
          variables: {
            type: "object",
            additionalProperties: {
              type: "string",
            },
            description: "Optional map of variable names to string values.",
          },
          clipboard: {
            type: "string",
            description:
              "Optional clipboard text used to fill {{CLIPBOARD}} placeholders.",
          },
        },
      },
    },
    {
      name: MCP_TOOL_LIST_FOLDERS,
      description:
        "List all visible non-private, non-hidden folders in the local PromptHub library along with their visible prompt counts.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
  ];
}
