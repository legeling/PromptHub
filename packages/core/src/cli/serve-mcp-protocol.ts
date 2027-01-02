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

const REQUEST_ID_KEY = "id";
const JSON_WHITESPACE = /[ \t\r\n]/;
const JSON_NUMBER_CHAR = /[0-9.eE+-]/;
const ROOT_DEPTH = 0;
const CONTAINER_LEVEL = 1;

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

/** Node.js 24 原生 JSON.rawJSON 的返回值。当前 ES2022 类型库尚未声明该接口。 */
interface RawIntegerId {
  readonly rawJSON: string;
}

/** 合法 MCP 请求 ID。超出安全范围的整数由原生序列化器按数字原文输出。 */
export type JsonRpcRequestId = string | number | RawIntegerId;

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
 * 跳过完整 JSON 字符串，避免引号、转义反斜杠和结构字符干扰层级计数。
 *
 * @param line - 已由 JSON.parse 验证的帧
 * @param start - 开引号位置
 * @returns 闭引号之后的偏移，最多到达帧末尾
 * @throws {never} 不递归处理字符串内容
 */
function skipJsonString(line: string, start: number): number {
  for (let cursor = start + 1; cursor < line.length; cursor += 1) {
    if (line[cursor] === '"') {
      return cursor + 1;
    }
    if (line[cursor] === "\\") {
      cursor += 1;
    }
  }

  return line.length;
}

/**
 * 仅在字符串后紧跟冒号时将其视为键，按 JSON 语义解码转义键名。
 * 输入已通过整帧校验，此处只定位数字边界，不另行解释 JSON 语法。
 *
 * @param line - 已验证的帧
 * @param start - 字符串起点
 * @param end - 字符串结束后的偏移
 * @returns 数字 ID 的完整原文，其他成员或字符串值返回 undefined
 * @throws {never} 只解码完整的 JSON 字符串
 */
function readNumericIdMember(
  line: string,
  start: number,
  end: number,
): string | undefined {
  let cursor = end;
  while (cursor < line.length && JSON_WHITESPACE.test(line[cursor])) {
    cursor += 1;
  }

  if (cursor >= line.length || line[cursor] !== ":") {
    return undefined;
  }

  cursor += 1;
  while (cursor < line.length && JSON_WHITESPACE.test(line[cursor])) {
    cursor += 1;
  }

  const valueStart = cursor;
  while (cursor < line.length && JSON_NUMBER_CHAR.test(line[cursor])) {
    cursor += 1;
  }

  if (
    cursor === valueStart ||
    JSON.parse(line.slice(start, end)) !== REQUEST_ID_KEY
  ) {
    return undefined;
  }

  return line.slice(valueStart, cursor);
}

/**
 * 仅从已通过 JSON.parse 的输入中读取消息自身的数字 ID 原文。
 * 原生 reviver 会递归遍历参数，在合法深层通知上也可能溢栈，因此只迭代计数。
 *
 * @param rawLine - 已通过严格 JSON 语法校验的完整帧
 * @param batch - 是否为批量请求
 * @returns 按消息位置索引的数字原文，重复键沿用 JSON.parse 的末值规则
 * @throws {never} 仅扫描合法 JSON，不生成额外语法树
 */
function collectIdSources(rawLine: string, batch: boolean): string[] {
  const sources: string[] = [];
  let messageDepth = ROOT_DEPTH;
  if (batch) {
    messageDepth = CONTAINER_LEVEL;
  }

  const fieldDepth = messageDepth + CONTAINER_LEVEL;
  let depth = ROOT_DEPTH;
  let index = 0;
  let cursor = 0;

  while (cursor < rawLine.length) {
    const token = rawLine[cursor];
    if (token === '"') {
      const start = cursor;
      cursor = skipJsonString(rawLine, start);
      if (depth === fieldDepth) {
        const source = readNumericIdMember(rawLine, start, cursor);
        if (source !== undefined) {
          sources[index] = source;
        }
      }
      continue;
    }

    if (token === "{" || token === "[") {
      depth += CONTAINER_LEVEL;
    } else if (token === "}" || token === "]") {
      depth -= CONTAINER_LEVEL;
    } else if (depth === messageDepth && token === ",") {
      index += 1;
    }
    cursor += 1;
  }

  return sources;
}

/**
 * 判断已由 JSON 解析器验证过的数字是否精确表示整数。
 * 小数可能被浮点舍入为整数，负指数也可能下溢为零，因此还要检查移位后的末位。
 *
 * @param source - 严格 JSON 校验后的完整数字字面量
 * @param value - 解析后的数值
 * @returns 仅当解析值有限且数字原文在十进制下没有非零小数部分时返回 true
 * @throws {never} 不展开指数或构造任意精度整数
 */
function isIntegerToken(source: string, value: number): boolean {
  // 所有记法先统一拒绝溢出，纯数字也可能超出有限数值范围。
  if (!Number.isInteger(value)) {
    return false;
  }

  if (!/[.eE]/.test(source)) {
    return true;
  }

  const [mantissa, exponent = "0"] = source.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.split(".");
  const fractionalDigits = fraction.length - Number(exponent);
  if (fractionalDigits <= 0) {
    return true;
  }

  return !/[1-9]/.test((whole + fraction).slice(-fractionalDigits));
}

/**
 * 只读取消息对象自身的 ID。不能接受客户端构造的同形对象作为原生 JSON 值。
 *
 * @param value - 请求 ID
 * @param source - 当前消息的数字 ID 原文
 * @returns 可安全回写的 ID，非法 ID 返回 null
 * @throws {never} rawJSON 的输入仅来自原生解析器已验证的数字
 */
function readRequestId(value: unknown, source?: string): JsonRpcId {
  if (typeof value === "string") {
    return value;
  }

  if (typeof value !== "number" || !source || !isIntegerToken(source, value)) {
    return null;
  }

  // JSON.stringify 会输出 0，分发时也使用相同的零值。
  if (value === 0) {
    return 0;
  }

  if (Number.isSafeInteger(value)) {
    return value;
  }

  const nativeJson = JSON as JSON & {
    rawJSON(token: string): RawIntegerId;
  };
  return nativeJson.rawJSON(source);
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
 * @param source - 当前消息自身的数字 ID 原文
 * @returns 规范化的请求、通知或单条错误响应
 * @throws {never} 本函数不主动抛出异常
 */
function parseJsonRpcMessageValue(
  value: unknown,
  source?: string,
): ParsedJsonRpcItem {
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

  const hasIdProperty = Object.hasOwn(value, REQUEST_ID_KEY);
  let responseId: JsonRpcId = null;
  if (hasIdProperty) {
    responseId = readRequestId(value.id, source);
  }

  if (hasIdProperty && responseId === null) {
    return {
      kind: PARSE_KIND_ERROR,
      response: buildJsonRpcErrorResponse(
        null,
        JSON_RPC_ERROR_INVALID_REQUEST,
        JSON_RPC_INVALID_ID_MESSAGE,
      ),
    };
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

  if (responseId === null) {
    return {
      kind: PARSE_KIND_NOTIFICATION,
      method: value.method,
      params: value.params,
    };
  }

  return {
    kind: PARSE_KIND_REQUEST,
    id: responseId,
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

    const sources = collectIdSources(rawLine, true);
    const items: ParsedJsonRpcItem[] = [];
    for (const [index, element] of parsed.entries()) {
      items.push(parseJsonRpcMessageValue(element, sources[index]));
    }

    return {
      kind: PARSE_KIND_BATCH,
      items,
    };
  }

  if (isPlainObjectRecord(parsed) && typeof parsed.id === "number") {
    return parseJsonRpcMessageValue(
      parsed,
      collectIdSources(rawLine, false)[0],
    );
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
