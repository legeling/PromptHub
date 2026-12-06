import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  McpHandshakeProbeResult,
  McpHandshakeToolSummary,
  McpServerConfig,
} from "@prompthub/shared/types/mcp";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_TOOLS_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_FRAME_HEADER_BYTES = 16 * 1024;
const FORCE_KILL_GRACE_MS = 300;
const MAX_STDERR_CHARS = 512;
const MAX_ERROR_CHARS = 512;
const MAX_OAUTH_CHALLENGE_CHARS = 512;
const MAX_TOOLS_COUNT = 200;
const MIN_SECRET_REDACT_LENGTH = 6;
const CLIENT_INFO = {
  name: "PromptHub",
  version: "1.0.0",
};
const HTTP_OAUTH_STATUS_CODES = new Set([401, 403]);

export type McpHandshakeFetchFn = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface ProbeMcpHandshakeOptions {
  timeoutMs?: number;
  toolsTimeoutMs?: number;
  maxBufferBytes?: number;
  fetchFn?: McpHandshakeFetchFn;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
}

interface ParsedInitializeResult {
  protocolVersion?: string;
  serverInfo?: {
    name: string;
    version?: string;
  };
}

interface StdioConsumeStep {
  message: JsonRpcResponse | null;
  remaining: Buffer;
  consumed: boolean;
  overflowError?: string;
}

/**
 * 判断未知值是否为非数组的普通对象。
 *
 * @param {unknown} value 待检查值
 * @returns {boolean} 为普通对象返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 对探活错误文本与响应头中的敏感凭据执行脱敏替换并裁剪长度，避免回传明文或超大文本。
 *
 * @param {string} text 原始错误、stderr 或认证质询文本
 * @param {McpServerConfig} server 当前探活的 MCP 服务配置
 * @param {number} maxChars 最大保留字符数
 * @returns {string} 脱敏且长度受限的安全文本
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeProbeText(
  text: string,
  server: McpServerConfig,
  maxChars: number = MAX_ERROR_CHARS,
): string {
  let sanitized = text.trim();
  const secrets: string[] = [];
  if (server.env !== undefined) {
    for (const value of Object.values(server.env)) {
      if (value.length >= MIN_SECRET_REDACT_LENGTH) {
        secrets.push(value);
      }
    }
  }
  if (server.headers !== undefined) {
    for (const value of Object.values(server.headers)) {
      if (value.length >= MIN_SECRET_REDACT_LENGTH) {
        secrets.push(value);
      }
      const schemeMatch = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/iu.exec(
        value.trim(),
      );
      if (
        schemeMatch !== null &&
        schemeMatch[1].trim().length >= MIN_SECRET_REDACT_LENGTH
      ) {
        secrets.push(schemeMatch[1].trim());
      }
    }
  }
  if (
    server.oauth?.clientSecret !== undefined &&
    server.oauth.clientSecret.length >= MIN_SECRET_REDACT_LENGTH
  ) {
    secrets.push(server.oauth.clientSecret);
  }
  for (const secret of secrets) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  if (sanitized.length > maxChars) {
    return `${sanitized.slice(0, maxChars)}...`;
  }
  return sanitized;
}

/**
 * 校验 JSON-RPC `initialize` 响应是否符合 MCP JSON-RPC 2.0 语义：
 * 要求 `jsonrpc === "2.0"`、匹配请求 `id === 1`，且为合法 `error` 对象或包含
 * `protocolVersion` / `capabilities` / `serverInfo` 之一的 `result` 对象。
 *
 * @param {JsonRpcResponse} payload 解析后的 JSON 对象
 * @returns {boolean} 符合 MCP initialize 语义返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
function isValidMcpInitializePayload(payload: JsonRpcResponse): boolean {
  if (payload.jsonrpc !== "2.0") {
    return false;
  }
  if (payload.id !== 1) {
    return false;
  }
  if (payload.error !== undefined) {
    return isPlainObject(payload.error);
  }
  if (!isPlainObject(payload.result)) {
    return false;
  }
  const hasProtocolVersion = typeof payload.result.protocolVersion === "string";
  const hasCapabilities = isPlainObject(payload.result.capabilities);
  const hasServerInfo = isPlainObject(payload.result.serverInfo);
  return hasProtocolVersion || hasCapabilities || hasServerInfo;
}

/**
 * 校验单条 JSON-RPC 2.0 响应是否匹配指定请求 ID。
 *
 * @param {unknown} candidate 解析后的 JSON 对象
 * @param {number} expectedId 期望匹配的 JSON-RPC 请求 ID
 * @returns {JsonRpcResponse | null} 合法且匹配时返回该响应对象，否则返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function matchJsonRpcResponse(
  candidate: unknown,
  expectedId: number,
): JsonRpcResponse | null {
  if (!isPlainObject(candidate)) {
    return null;
  }
  const response = candidate as JsonRpcResponse;
  if (response.jsonrpc !== "2.0") {
    return null;
  }
  if (response.id !== expectedId) {
    return null;
  }
  if (response.result === undefined && response.error === undefined) {
    return null;
  }
  return response;
}

/**
 * 从 MCP `initialize` JSON-RPC 响应中提取协议版本与服务端元数据。
 *
 * @param {unknown} result JSON-RPC `result` 字段
 * @returns {ParsedInitializeResult} 提取到的协议版本与 `serverInfo`
 * @throws {Error} 本函数不主动抛出异常
 */
function parseInitializeResult(result: unknown): ParsedInitializeResult {
  if (!isPlainObject(result)) {
    return {};
  }
  const parsed: ParsedInitializeResult = {};
  if (typeof result.protocolVersion === "string") {
    parsed.protocolVersion = result.protocolVersion;
  }
  if (isPlainObject(result.serverInfo)) {
    const infoRecord = result.serverInfo;
    if (typeof infoRecord.name === "string" && infoRecord.name.length > 0) {
      const serverInfo: { name: string; version?: string } = {
        name: infoRecord.name,
      };
      if (typeof infoRecord.version === "string") {
        serverInfo.version = infoRecord.version;
      }
      parsed.serverInfo = serverInfo;
    }
  }
  return parsed;
}

/**
 * 从 MCP `tools/list` JSON-RPC 响应中提取工具摘要列表。
 *
 * @param {unknown} result JSON-RPC `result` 字段
 * @returns {McpHandshakeToolSummary[]} 裁剪后的工具摘要列表
 * @throws {Error} 本函数不主动抛出异常
 */
function parseToolsListResult(result: unknown): McpHandshakeToolSummary[] {
  if (!isPlainObject(result)) {
    return [];
  }
  const rawTools = result.tools;
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const summaries: McpHandshakeToolSummary[] = [];
  for (const item of rawTools) {
    if (summaries.length >= MAX_TOOLS_COUNT) {
      break;
    }
    if (!isPlainObject(item)) {
      continue;
    }
    if (typeof item.name !== "string" || item.name.trim().length === 0) {
      continue;
    }
    const summary: McpHandshakeToolSummary = {
      name: item.name.trim(),
    };
    if (
      typeof item.description === "string" &&
      item.description.trim().length > 0
    ) {
      summary.description = item.description.trim();
    }
    summaries.push(summary);
  }
  return summaries;
}

/**
 * 尝试从 stdout 缓冲区解析下一条完整的 JSON-RPC 消息（兼容 NDJSON 与 `Content-Length` 帧并执行字节上限保护）。
 *
 * @param {Buffer} buffer 当前累计的未消费字节缓冲区
 * @param {number} maxBufferBytes 允许的最大单帧/缓冲区字节上限
 * @returns {StdioConsumeStep} 解析结果、剩余缓冲区与可能的超限错误
 * @throws {Error} 本函数不主动抛出异常
 */
function consumeNextJsonRpcMessage(
  buffer: Buffer,
  maxBufferBytes: number,
): StdioConsumeStep {
  let offset = 0;
  while (
    offset < buffer.length &&
    (buffer[offset] === 0x0d ||
      buffer[offset] === 0x0a ||
      buffer[offset] === 0x20 ||
      buffer[offset] === 0x09)
  ) {
    offset += 1;
  }
  if (offset >= buffer.length) {
    return { message: null, remaining: Buffer.alloc(0), consumed: false };
  }

  const trimmed = buffer.subarray(offset);
  const asciiPrefix = trimmed.subarray(0, 32).toString("ascii").toLowerCase();
  if (asciiPrefix.startsWith("content-length:")) {
    const headerEnd = trimmed.indexOf("\r\n\r\n");
    if (headerEnd < 0) {
      if (trimmed.length > MAX_FRAME_HEADER_BYTES) {
        return {
          message: null,
          remaining: Buffer.alloc(0),
          consumed: false,
          overflowError: `stdio Content-Length 帧头超过上限 (${MAX_FRAME_HEADER_BYTES} bytes)`,
        };
      }
      return { message: null, remaining: trimmed, consumed: false };
    }
    const headerText = trimmed.subarray(0, headerEnd).toString("ascii");
    const lengthMatch = /content-length:\s*(\d+)/iu.exec(headerText);
    if (lengthMatch === null) {
      return {
        message: null,
        remaining: trimmed.subarray(headerEnd + 4),
        consumed: true,
      };
    }
    const contentLength = Number.parseInt(lengthMatch[1], 10);
    if (
      !Number.isSafeInteger(contentLength) ||
      contentLength < 0 ||
      contentLength > maxBufferBytes
    ) {
      return {
        message: null,
        remaining: Buffer.alloc(0),
        consumed: false,
        overflowError: `stdio Content-Length 帧大小 (${String(contentLength)} bytes) 超过上限 (${maxBufferBytes} bytes)`,
      };
    }
    const bodyStart = headerEnd + 4;
    if (trimmed.length < bodyStart + contentLength) {
      return { message: null, remaining: trimmed, consumed: false };
    }
    const bodyText = trimmed
      .subarray(bodyStart, bodyStart + contentLength)
      .toString("utf8");
    const remaining = trimmed.subarray(bodyStart + contentLength);
    try {
      const parsed: unknown = JSON.parse(bodyText);
      if (isPlainObject(parsed)) {
        return {
          message: parsed as JsonRpcResponse,
          remaining,
          consumed: true,
        };
      }
    } catch {
      return { message: null, remaining, consumed: true };
    }
    return { message: null, remaining, consumed: true };
  }

  const newlineIndex = trimmed.indexOf(0x0a);
  if (newlineIndex < 0) {
    return { message: null, remaining: trimmed, consumed: false };
  }
  const lineText = trimmed.subarray(0, newlineIndex).toString("utf8").trim();
  const remaining = trimmed.subarray(newlineIndex + 1);
  if (lineText.length === 0) {
    return { message: null, remaining, consumed: true };
  }
  try {
    const parsed: unknown = JSON.parse(lineText);
    if (isPlainObject(parsed)) {
      return {
        message: parsed as JsonRpcResponse,
        remaining,
        consumed: true,
      };
    }
  } catch {
    // 忽略非 JSON 日志输出行
  }
  return { message: null, remaining, consumed: true };
}

/**
 * 向探活子进程（及其在非 Windows 平台上的整个独立进程组）发送终止信号，回收包装器派生的后代进程。
 *
 * @param {ChildProcessWithoutNullStreams} child 子进程句柄
 * @param {NodeJS.Signals} signal 待发送的 POSIX 信号
 * @returns {void}
 * @throws {Error} 本函数捕获进程已退出等异常，不向上抛出
 */
function signalProbeProcessTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  if (
    process.platform !== "win32" &&
    child.pid !== undefined &&
    child.pid > 0
  ) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 若进程组已退出或非组长，回退到直接终止子进程本身
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 忽略进程已退出时的异常
  }
}

/**
 * 彻底清理探活拉起的 stdio 子进程及后代进程组，先发 `SIGTERM` 并在宽限期后强制 `SIGKILL`。
 *
 * @param {ChildProcessWithoutNullStreams} child 子进程句柄
 * @returns {void}
 * @throws {Error} 本函数不主动抛出异常
 */
function terminateProbeChild(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.end();
  } catch {
    // 忽略 stdin 已关闭时的异常
  }
  if (child.exitCode !== null && child.killed) {
    return;
  }
  signalProbeProcessTree(child, "SIGTERM");
  const killTimer = setTimeout(() => {
    signalProbeProcessTree(child, "SIGKILL");
  }, FORCE_KILL_GRACE_MS);
  if (typeof killTimer.unref === "function") {
    killTimer.unref();
  }
}

/**
 * 对 `stdio` 类型的 MCP 服务执行真实 JSON-RPC `initialize` 与 `tools/list` 握手探活。
 *
 * @param {McpServerConfig} server 待探活的 MCP 服务配置
 * @param {number} timeoutMs 握手总超时毫秒数
 * @param {number} toolsTimeoutMs `tools/list` 子阶段超时毫秒数
 * @param {number} maxBufferBytes stdout 缓冲区与单帧最大字节上限
 * @param {number} startedAt 探活起始时间戳（ms）
 * @returns {Promise<McpHandshakeProbeResult>} 握手探活结果
 * @throws {Error} 本函数捕获全部子进程与协议错误并统一返回结构化 `failed` 结果
 */
async function probeStdioMcpHandshake(
  server: McpServerConfig,
  timeoutMs: number,
  toolsTimeoutMs: number,
  maxBufferBytes: number,
  startedAt: number,
): Promise<McpHandshakeProbeResult> {
  const checkedAt = new Date().toISOString();
  if (server.command === undefined || server.command.trim().length === 0) {
    return {
      serverId: server.id,
      serverName: server.name,
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt,
      requiresOAuth: false,
      errorReason: "缺少可执行命令 (command)，无法发起 stdio 握手",
    };
  }

  return new Promise<McpHandshakeProbeResult>((resolve) => {
    let settled = false;
    let stdoutBuffer: Buffer = Buffer.alloc(0);
    let stderrText = "";
    let initialized = false;
    let initMeta: ParsedInitializeResult = {};
    let toolsTimer: ReturnType<typeof setTimeout> | null = null;
    let child: ChildProcessWithoutNullStreams | null = null;

    const finish = (result: McpHandshakeProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(overallTimer);
      if (toolsTimer !== null) {
        clearTimeout(toolsTimer);
        toolsTimer = null;
      }
      if (child !== null) {
        terminateProbeChild(child);
      }
      resolve(result);
    };

    const buildResult = (
      status: "healthy" | "failed",
      tools: McpHandshakeToolSummary[],
      errorReason?: string,
    ): McpHandshakeProbeResult => {
      let safeReason: string | undefined;
      if (errorReason !== undefined) {
        safeReason = sanitizeProbeText(errorReason, server, MAX_ERROR_CHARS);
      }
      return {
        serverId: server.id,
        serverName: server.name,
        status,
        protocolVersion: initMeta.protocolVersion,
        serverInfo: initMeta.serverInfo,
        tools,
        toolCount: tools.length,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: safeReason,
      };
    };

    const overallTimer = setTimeout(() => {
      if (initialized) {
        finish(buildResult("healthy", []));
        return;
      }
      let reason = `stdio 握手超时（超过 ${timeoutMs}ms 未收到 initialize 响应）`;
      const trimmedStderr = sanitizeProbeText(
        stderrText,
        server,
        MAX_STDERR_CHARS,
      );
      if (trimmedStderr.length > 0) {
        reason = `${reason}: ${trimmedStderr}`;
      }
      finish(buildResult("failed", [], reason));
    }, timeoutMs);

    try {
      const mergedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(server.env ?? {}),
      };
      child = spawn(server.command as string, server.args ?? [], {
        cwd: server.cwd,
        env: mergedEnv,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error: unknown) {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      finish(buildResult("failed", [], `启动 stdio 进程失败: ${message}`));
      return;
    }

    const sendMessage = (payload: Record<string, unknown>): void => {
      if (child === null || child.stdin.destroyed) {
        return;
      }
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
      } catch {
        // 忽略进程提前退出造成的 EPIPE
      }
    };

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < MAX_STDERR_CHARS) {
        stderrText = `${stderrText}${chunk.toString("utf8")}`.slice(
          0,
          MAX_STDERR_CHARS,
        );
      }
    });

    child.on("error", (error: Error) => {
      finish(buildResult("failed", [], `stdio 进程启动错误: ${error.message}`));
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      if (initialized) {
        finish(buildResult("healthy", []));
        return;
      }
      const trimmedStderr = sanitizeProbeText(
        stderrText,
        server,
        MAX_STDERR_CHARS,
      );
      let detail = `stdio 进程在握手完成前退出 (code=${String(code)}, signal=${String(signal)})`;
      if (trimmedStderr.length > 0) {
        detail = `${detail}: ${trimmedStderr}`;
      }
      finish(buildResult("failed", [], detail));
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      if (stdoutBuffer.length + chunk.length > maxBufferBytes) {
        finish(
          buildResult(
            "failed",
            [],
            `stdio 输出缓冲区超过上限 (${maxBufferBytes} bytes)，已中止探活`,
          ),
        );
        return;
      }
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      while (true) {
        const step = consumeNextJsonRpcMessage(stdoutBuffer, maxBufferBytes);
        stdoutBuffer = step.remaining;
        if (step.overflowError !== undefined) {
          finish(buildResult("failed", [], step.overflowError));
          return;
        }
        if (!step.consumed) {
          break;
        }
        const msg = step.message;
        if (msg === null) {
          continue;
        }
        if (msg.id === 1 && !initialized) {
          if (!isValidMcpInitializePayload(msg)) {
            finish(
              buildResult(
                "failed",
                [],
                "stdio 响应不符合 MCP JSON-RPC 2.0 initialize 协议语义",
              ),
            );
            return;
          }
          if (msg.error !== undefined) {
            const rpcErr = msg.error.message ?? "initialize 返回错误";
            finish(buildResult("failed", [], `MCP initialize 失败: ${rpcErr}`));
            return;
          }
          initialized = true;
          initMeta = parseInitializeResult(msg.result);
          sendMessage({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          });
          sendMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          });
          toolsTimer = setTimeout(() => {
            finish(buildResult("healthy", []));
          }, toolsTimeoutMs);
          continue;
        }
        if (msg.id === 2 && initialized) {
          let tools: McpHandshakeToolSummary[] = [];
          if (msg.jsonrpc === "2.0" && msg.error === undefined) {
            tools = parseToolsListResult(msg.result);
          }
          finish(buildResult("healthy", tools));
          return;
        }
      }
    });

    sendMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    });
  });
}

/**
 * 从 SSE 事件文本中尝试提取首条匹配指定请求 ID 的合法 JSON-RPC 2.0 响应。
 *
 * @param {string} eventBlock 单个以空行分隔的 SSE 事件块或单行 `data:` 负载
 * @param {number} expectedId 期望匹配的 JSON-RPC 请求 ID
 * @returns {JsonRpcResponse | null} 匹配到的 JSON-RPC 响应对象，未匹配时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function parseSseDataLinesForResponse(
  eventBlock: string,
  expectedId: number,
): JsonRpcResponse | null {
  const dataParts: string[] = [];
  const lines = eventBlock.split(/\r?\n/u);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("data:")) {
      continue;
    }
    const piece = trimmed.slice(5).trim();
    if (piece.length === 0 || piece === "[DONE]") {
      continue;
    }
    dataParts.push(piece);
    try {
      const singleParsed: unknown = JSON.parse(piece);
      const matched = matchJsonRpcResponse(singleParsed, expectedId);
      if (matched !== null) {
        return matched;
      }
    } catch {
      // 多行 JSON 片段留待拼接后统一解析
    }
  }
  if (dataParts.length > 1) {
    try {
      const joinedParsed: unknown = JSON.parse(dataParts.join("\n"));
      return matchJsonRpcResponse(joinedParsed, expectedId);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解析完整 HTTP 响应体中的 JSON-RPC 2.0 负载（兼容纯 JSON 与 SSE `data:` 事件文本）。
 *
 * @param {string} bodyText 原始响应正文
 * @param {string} contentType 响应 `Content-Type` 头
 * @param {number} expectedId 期望匹配的 JSON-RPC 请求 ID
 * @returns {JsonRpcResponse | null} 首个匹配请求 ID 的合法 JSON-RPC 2.0 响应对象
 * @throws {Error} 本函数不主动抛出异常
 */
function parseHttpJsonRpcPayload(
  bodyText: string,
  contentType: string,
  expectedId: number,
): JsonRpcResponse | null {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const matched = matchJsonRpcResponse(parsed, expectedId);
      if (matched !== null) {
        return matched;
      }
    } catch {
      // 回退尝试按 SSE data 行解析
    }
  }
  return parseSseDataLinesForResponse(trimmed, expectedId);
}

/**
 * 以流式分块与字节上限保护读取 HTTP/SSE 响应并提取首个匹配的 JSON-RPC 2.0 响应；
 * 当 `Content-Type` 为 `text/event-stream` 时，读到首个匹配响应立即取消流读取，不等待长连接 EOF。
 *
 * @param {Response} response Fetch 返回的 HTTP 响应对象
 * @param {number} expectedId 期望匹配的 JSON-RPC 请求 ID
 * @param {number} maxBytes 允许读取的最大字节上限
 * @returns {Promise<JsonRpcResponse | null>} 首个匹配的 JSON-RPC 响应，未命中则返回 null
 * @throws {Error} 当响应体积超过 `maxBytes` 时抛出异常
 */
async function readHttpJsonRpcResponse(
  response: Response,
  expectedId: number,
  maxBytes: number,
): Promise<JsonRpcResponse | null> {
  const contentType = response.headers.get("content-type") ?? "";
  const isSse = contentType.toLowerCase().includes("text/event-stream");
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null) {
    const declaredLength = Number.parseInt(rawLength, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      if (response.body !== null) {
        try {
          await response.body.cancel();
        } catch {
          // 忽略取消流时的二次异常
        }
      }
      throw new Error(
        `远端 MCP 响应体积 (${declaredLength} bytes) 超过上限 (${maxBytes} bytes)`,
      );
    }
  }

  const stream = response.body;
  if (stream !== null && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8");
    let totalBytes = 0;

    if (isSse) {
      let pendingText = "";
      let currentEventLines: string[] = [];
      try {
        while (true) {
          const step = await reader.read();
          if (step.done) {
            break;
          }
          totalBytes += step.value.byteLength;
          if (totalBytes > maxBytes) {
            try {
              await reader.cancel("Response exceeded maxBytes");
            } catch {
              // 忽略取消流异常
            }
            throw new Error(
              `远端 MCP SSE 响应体积超过上限 (${maxBytes} bytes)`,
            );
          }
          pendingText += decoder.decode(step.value, { stream: true });
          const splitLines = pendingText.split(/\r?\n/u);
          pendingText = splitLines.pop() ?? "";
          for (const line of splitLines) {
            const trimmedLine = line.trim();
            if (trimmedLine.length === 0) {
              if (currentEventLines.length > 0) {
                const matched = parseSseDataLinesForResponse(
                  currentEventLines.join("\n"),
                  expectedId,
                );
                currentEventLines = [];
                if (matched !== null) {
                  try {
                    await reader.cancel("Matched JSON-RPC response");
                  } catch {
                    // 忽略取消流异常
                  }
                  return matched;
                }
              }
              continue;
            }
            currentEventLines.push(line);
            if (trimmedLine.startsWith("data:")) {
              const directMatch = parseSseDataLinesForResponse(
                trimmedLine,
                expectedId,
              );
              if (directMatch !== null) {
                try {
                  await reader.cancel("Matched JSON-RPC response");
                } catch {
                  // 忽略取消流异常
                }
                return directMatch;
              }
            }
          }
        }
        pendingText += decoder.decode();
        if (pendingText.trim().length > 0) {
          currentEventLines.push(pendingText);
        }
        if (currentEventLines.length > 0) {
          return parseSseDataLinesForResponse(
            currentEventLines.join("\n"),
            expectedId,
          );
        }
        return null;
      } finally {
        reader.releaseLock();
      }
    }

    const chunks: Buffer[] = [];
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) {
          break;
        }
        const chunk = Buffer.from(
          step.value.buffer,
          step.value.byteOffset,
          step.value.byteLength,
        );
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel("Response exceeded maxBytes");
          } catch {
            // 忽略取消流异常
          }
          throw new Error(`远端 MCP 响应体积超过上限 (${maxBytes} bytes)`);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const bodyText = Buffer.concat(chunks, totalBytes).toString("utf8");
    return parseHttpJsonRpcPayload(bodyText, contentType, expectedId);
  }

  const fallbackBuffer = Buffer.from(await response.arrayBuffer());
  if (fallbackBuffer.byteLength > maxBytes) {
    throw new Error(
      `远端 MCP 响应体积 (${fallbackBuffer.byteLength} bytes) 超过上限 (${maxBytes} bytes)`,
    );
  }
  return parseHttpJsonRpcPayload(
    fallbackBuffer.toString("utf8"),
    contentType,
    expectedId,
  );
}

/**
 * 丢弃并取消非关键 HTTP 响应体，避免占用底层连接。
 *
 * @param {Response} response 待释放的响应对象
 * @returns {Promise<void>}
 * @throws {Error} 本函数不主动抛出异常
 */
async function discardResponseBody(response: Response): Promise<void> {
  if (response.body !== null && typeof response.body.cancel === "function") {
    try {
      await response.body.cancel();
    } catch {
      // 忽略取消流时的二次异常
    }
  }
}

/**
 * 对 `streamable-http` / `sse` 远程 MCP 服务执行真实 HTTP JSON-RPC 握手并识别 OAuth 401/403 质询。
 *
 * @param {McpServerConfig} server 待探活的 MCP 服务配置
 * @param {number} timeoutMs 请求总超时毫秒数
 * @param {number} maxBufferBytes 响应体最大字节上限
 * @param {McpHandshakeFetchFn} fetchFn HTTP 请求函数
 * @param {number} startedAt 探活起始时间戳（ms）
 * @returns {Promise<McpHandshakeProbeResult>} 握手探活结果
 * @throws {Error} 本函数捕获全部网络与协议错误并统一返回结构化 `failed` 结果
 */
async function probeHttpMcpHandshake(
  server: McpServerConfig,
  timeoutMs: number,
  maxBufferBytes: number,
  fetchFn: McpHandshakeFetchFn,
  startedAt: number,
): Promise<McpHandshakeProbeResult> {
  if (server.url === undefined || server.url.trim().length === 0) {
    return {
      serverId: server.id,
      serverName: server.name,
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      requiresOAuth: false,
      errorReason: "缺少远端 MCP URL，无法发起 HTTP/SSE 握手",
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(server.url);
  } catch {
    return {
      serverId: server.id,
      serverName: server.name,
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      requiresOAuth: false,
      errorReason: sanitizeProbeText(
        `远端 MCP URL 格式非法: ${server.url}`,
        server,
      ),
    };
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return {
      serverId: server.id,
      serverName: server.name,
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      requiresOAuth: false,
      errorReason: `不支持的远端协议: ${parsedUrl.protocol}`,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const baseHeaders: Record<string, string> = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      ...(server.headers ?? {}),
    };

    const initResponse = await fetchFn(parsedUrl.toString(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: CLIENT_INFO,
        },
      }),
      signal: controller.signal,
    });

    if (HTTP_OAUTH_STATUS_CODES.has(initResponse.status)) {
      await discardResponseBody(initResponse);
      const rawChallenge = initResponse.headers.get("www-authenticate")?.trim();
      let safeChallenge: string | undefined;
      if (rawChallenge !== undefined && rawChallenge.length > 0) {
        safeChallenge = sanitizeProbeText(
          rawChallenge,
          server,
          MAX_OAUTH_CHALLENGE_CHARS,
        );
      }
      const requiresOAuth =
        initResponse.status === 401 || safeChallenge !== undefined;
      let errorReason = `远端 MCP 返回 HTTP ${initResponse.status}，需要 OAuth/Bearer 授权后才可连接`;
      if (safeChallenge !== undefined) {
        errorReason = `${errorReason} (${safeChallenge})`;
      }
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth,
        oauthChallenge: safeChallenge,
        errorReason: sanitizeProbeText(errorReason, server, MAX_ERROR_CHARS),
      };
    }

    if (!initResponse.ok) {
      await discardResponseBody(initResponse);
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: `远端 MCP 握手失败，HTTP 状态码 ${initResponse.status}`,
      };
    }

    const initPayload = await readHttpJsonRpcResponse(
      initResponse,
      1,
      maxBufferBytes,
    );
    if (initPayload === null || !isValidMcpInitializePayload(initPayload)) {
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: "远端响应不包含合法的 MCP JSON-RPC 2.0 initialize 结果",
      };
    }
    if (initPayload.error !== undefined) {
      const rpcErrorMessage = initPayload.error.message ?? "unknown error";
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: sanitizeProbeText(
          `MCP initialize 返回错误: ${rpcErrorMessage}`,
          server,
          MAX_ERROR_CHARS,
        ),
      };
    }

    const initMeta = parseInitializeResult(initPayload.result);
    const sessionId = initResponse.headers.get("mcp-session-id");
    const sessionHeaders: Record<string, string> = { ...baseHeaders };
    if (sessionId !== null && sessionId.trim().length > 0) {
      sessionHeaders["Mcp-Session-Id"] = sessionId.trim();
    }

    // 按 MCP 规范在 initialize 成功后尽力发送 notifications/initialized 通知（兼容 202/204）
    try {
      const notifyResponse = await fetchFn(parsedUrl.toString(), {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
        signal: controller.signal,
      });
      await discardResponseBody(notifyResponse);
    } catch {
      // 通知尽力发送，不因网络或非标准实现阻断后续 tools/list 与 healthy 判定
    }

    let tools: McpHandshakeToolSummary[] = [];
    try {
      const toolsResponse = await fetchFn(parsedUrl.toString(), {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
        signal: controller.signal,
      });
      if (toolsResponse.ok) {
        const toolsPayload = await readHttpJsonRpcResponse(
          toolsResponse,
          2,
          maxBufferBytes,
        );
        if (toolsPayload !== null && toolsPayload.error === undefined) {
          tools = parseToolsListResult(toolsPayload.result);
        }
      } else {
        await discardResponseBody(toolsResponse);
      }
    } catch {
      // `tools/list` 为增强信息，失败时仍保留 initialize 握手成功结论
    }

    return {
      serverId: server.id,
      serverName: server.name,
      status: "healthy",
      protocolVersion: initMeta.protocolVersion,
      serverInfo: initMeta.serverInfo,
      tools,
      toolCount: tools.length,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      requiresOAuth: false,
    };
  } catch (error: unknown) {
    let rawErrorMessage = String(error);
    if (error instanceof Error) {
      rawErrorMessage = error.message;
    }
    let errorReason = `远端 MCP 握手请求失败: ${rawErrorMessage}`;
    if (error instanceof Error && error.name === "AbortError") {
      errorReason = `远端 MCP 握手超时（超过 ${timeoutMs}ms）`;
    }
    return {
      serverId: server.id,
      serverName: server.name,
      status: "failed",
      tools: [],
      toolCount: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
      checkedAt: new Date().toISOString(),
      requiresOAuth: false,
      errorReason: sanitizeProbeText(errorReason, server, MAX_ERROR_CHARS),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 对指定 MCP 服务执行真实 MCP JSON-RPC 协议握手（`initialize` + `notifications/initialized` + `tools/list`）。
 * 支持 `stdio` 临时拉起与进程组回收、流式字节上限防护，以及 `streamable-http`/`sse` 远端探活与 OAuth 401/403 质询识别。
 *
 * @param {McpServerConfig} server 已解封凭据的完整 MCP 服务配置
 * @param {ProbeMcpHandshakeOptions} options 可选超时、缓冲区上限与自定义 `fetchFn`
 * @returns {Promise<McpHandshakeProbeResult>} 结构化真实协议握手结果
 * @throws {Error} 本函数不主动抛出未捕获异常，全部探活失败均以 `status: "failed"` 返回
 */
export async function probeMcpHandshake(
  server: McpServerConfig,
  options: ProbeMcpHandshakeOptions = {},
): Promise<McpHandshakeProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const toolsTimeoutMs = options.toolsTimeoutMs ?? DEFAULT_TOOLS_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  if (server.transport === "stdio") {
    return probeStdioMcpHandshake(
      server,
      timeoutMs,
      toolsTimeoutMs,
      maxBufferBytes,
      startedAt,
    );
  }

  const fetchFn: McpHandshakeFetchFn =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  return probeHttpMcpHandshake(
    server,
    timeoutMs,
    maxBufferBytes,
    fetchFn,
    startedAt,
  );
}
