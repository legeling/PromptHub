import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  McpHandshakeProbeResult,
  McpHandshakeToolSummary,
  McpServerConfig,
} from "@prompthub/shared/types/mcp";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_TOOLS_TIMEOUT_MS = 3_000;
const FORCE_KILL_GRACE_MS = 300;
const MAX_STDERR_CHARS = 512;
const MAX_TOOLS_COUNT = 200;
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

/**
 * 对错误文本中的敏感环境变量值执行脱敏替换，避免探活报错回传明文凭据。
 *
 * @param {string} text 原始错误或 stderr 文本
 * @param {McpServerConfig} server 当前探活的 MCP 服务配置
 * @returns {string} 脱敏后的安全文本
 * @throws {Error} 本函数不主动抛出异常
 */
function redactServerSecrets(text: string, server: McpServerConfig): string {
  let sanitized = text;
  const secrets: string[] = [];
  if (server.env !== undefined) {
    for (const value of Object.values(server.env)) {
      if (value.length >= 6) {
        secrets.push(value);
      }
    }
  }
  if (server.headers !== undefined) {
    for (const value of Object.values(server.headers)) {
      if (value.length >= 6) {
        secrets.push(value);
      }
    }
  }
  for (const secret of secrets) {
    sanitized = sanitized.split(secret).join("[REDACTED]");
  }
  return sanitized;
}

/**
 * 从 MCP `initialize` JSON-RPC 响应中提取协议版本与服务端元数据。
 *
 * @param {unknown} result JSON-RPC `result` 字段
 * @returns {ParsedInitializeResult} 提取到的协议版本与 `serverInfo`
 * @throws {Error} 本函数不主动抛出异常
 */
function parseInitializeResult(result: unknown): ParsedInitializeResult {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return {};
  }
  const record = result as Record<string, unknown>;
  const parsed: ParsedInitializeResult = {};
  if (typeof record.protocolVersion === "string") {
    parsed.protocolVersion = record.protocolVersion;
  }
  if (
    typeof record.serverInfo === "object" &&
    record.serverInfo !== null &&
    !Array.isArray(record.serverInfo)
  ) {
    const infoRecord = record.serverInfo as Record<string, unknown>;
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
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return [];
  }
  const rawTools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const summaries: McpHandshakeToolSummary[] = [];
  for (const item of rawTools) {
    if (summaries.length >= MAX_TOOLS_COUNT) {
      break;
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name.trim().length === 0) {
      continue;
    }
    const summary: McpHandshakeToolSummary = {
      name: record.name.trim(),
    };
    if (
      typeof record.description === "string" &&
      record.description.trim().length > 0
    ) {
      summary.description = record.description.trim();
    }
    summaries.push(summary);
  }
  return summaries;
}

/**
 * 尝试从 stdout 缓冲区解析下一条完整的 JSON-RPC 消息（同时兼容 NDJSON 与 `Content-Length` 帧）。
 *
 * @param {Buffer} buffer 当前累计的未消费字节缓冲区
 * @returns {{ message: JsonRpcResponse | null; remaining: Buffer; consumed: boolean }} 解析结果与剩余缓冲区
 * @throws {Error} 本函数不主动抛出异常
 */
function consumeNextJsonRpcMessage(buffer: Buffer): {
  message: JsonRpcResponse | null;
  remaining: Buffer;
  consumed: boolean;
} {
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
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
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
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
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
 * 彻底清理探活拉起的 stdio 子进程，先发 `SIGTERM` 并在宽限期后强制 `SIGKILL`，防止僵尸进程残留。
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
  if (child.exitCode !== null || child.killed) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略进程已退出时的异常
      }
    }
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
 * @param {number} startedAt 探活起始时间戳（ms）
 * @returns {Promise<McpHandshakeProbeResult>} 握手探活结果
 * @throws {Error} 本函数捕获全部子进程与协议错误并统一返回结构化 `failed` 结果
 */
async function probeStdioMcpHandshake(
  server: McpServerConfig,
  timeoutMs: number,
  toolsTimeoutMs: number,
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
        errorReason,
      };
    };

    const overallTimer = setTimeout(() => {
      if (initialized) {
        finish(buildResult("healthy", []));
        return;
      }
      let reason = `stdio 握手超时（超过 ${timeoutMs}ms 未收到 initialize 响应）`;
      const trimmedStderr = redactServerSecrets(stderrText.trim(), server);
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
        windowsHide: true,
      });
    } catch (error: unknown) {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      finish(
        buildResult(
          "failed",
          [],
          `启动 stdio 进程失败: ${redactServerSecrets(message, server)}`,
        ),
      );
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
      finish(
        buildResult(
          "failed",
          [],
          `stdio 进程启动错误: ${redactServerSecrets(error.message, server)}`,
        ),
      );
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      if (initialized) {
        finish(buildResult("healthy", []));
        return;
      }
      const trimmedStderr = redactServerSecrets(stderrText.trim(), server);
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
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      while (true) {
        const step = consumeNextJsonRpcMessage(stdoutBuffer);
        stdoutBuffer = step.remaining;
        if (!step.consumed) {
          break;
        }
        const msg = step.message;
        if (msg === null) {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error !== undefined) {
            const rpcErr = msg.error.message ?? "initialize 返回错误";
            finish(
              buildResult(
                "failed",
                [],
                `MCP initialize 失败: ${redactServerSecrets(rpcErr, server)}`,
              ),
            );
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
          if (msg.error === undefined) {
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
 * 解析 HTTP 响应体中的 JSON-RPC 负载（兼容纯 JSON 与 SSE `data:` 事件流）。
 *
 * @param {string} bodyText 原始响应正文
 * @param {string} contentType 响应 `Content-Type` 头
 * @returns {JsonRpcResponse | null} 首个合法 JSON-RPC 响应对象
 * @throws {Error} 本函数不主动抛出异常
 */
function parseHttpJsonRpcPayload(
  bodyText: string,
  contentType: string,
): JsonRpcResponse | null {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as JsonRpcResponse;
      }
    } catch {
      // 回退尝试按 SSE data 行解析
    }
  }
  const lines = trimmed.split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (payload.length === 0 || payload === "[DONE]") {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(payload);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as JsonRpcResponse;
      }
    } catch {
      // 忽略非 JSON 事件数据
    }
  }
  return null;
}

/**
 * 对 `streamable-http` / `sse` 远程 MCP 服务执行真实 HTTP JSON-RPC 握手并识别 OAuth 401/403 质询。
 *
 * @param {McpServerConfig} server 待探活的 MCP 服务配置
 * @param {number} timeoutMs 请求总超时毫秒数
 * @param {McpHandshakeFetchFn} fetchFn HTTP 请求函数
 * @param {number} startedAt 探活起始时间戳（ms）
 * @returns {Promise<McpHandshakeProbeResult>} 握手探活结果
 * @throws {Error} 本函数捕获全部网络与协议错误并统一返回结构化 `failed` 结果
 */
async function probeHttpMcpHandshake(
  server: McpServerConfig,
  timeoutMs: number,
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
      errorReason: `远端 MCP URL 格式非法: ${server.url}`,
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
      const challenge = initResponse.headers.get("www-authenticate")?.trim();
      const requiresOAuth =
        initResponse.status === 401 ||
        (challenge !== undefined && challenge.length > 0);
      let errorReason = `远端 MCP 返回 HTTP ${initResponse.status}，需要 OAuth/Bearer 授权后才可连接`;
      if (challenge !== undefined && challenge.length > 0) {
        errorReason = `${errorReason} (${challenge})`;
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
        oauthChallenge: challenge,
        errorReason,
      };
    }

    if (!initResponse.ok) {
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

    const contentType = initResponse.headers.get("content-type") ?? "";
    const initText = await initResponse.text();
    const initPayload = parseHttpJsonRpcPayload(initText, contentType);
    if (initPayload === null) {
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: "远端响应不包含合法的 MCP JSON-RPC initialize 结果",
      };
    }
    if (initPayload.error !== undefined) {
      return {
        serverId: server.id,
        serverName: server.name,
        status: "failed",
        tools: [],
        toolCount: 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        requiresOAuth: false,
        errorReason: `MCP initialize 返回错误: ${initPayload.error.message ?? "unknown error"}`,
      };
    }

    const initMeta = parseInitializeResult(initPayload.result);
    const sessionId = initResponse.headers.get("mcp-session-id");
    const toolsHeaders: Record<string, string> = { ...baseHeaders };
    if (sessionId !== null && sessionId.trim().length > 0) {
      toolsHeaders["Mcp-Session-Id"] = sessionId.trim();
    }

    let tools: McpHandshakeToolSummary[] = [];
    try {
      const toolsResponse = await fetchFn(parsedUrl.toString(), {
        method: "POST",
        headers: toolsHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
        signal: controller.signal,
      });
      if (toolsResponse.ok) {
        const toolsContentType = toolsResponse.headers.get("content-type") ?? "";
        const toolsBody = await toolsResponse.text();
        const toolsPayload = parseHttpJsonRpcPayload(toolsBody, toolsContentType);
        if (toolsPayload !== null && toolsPayload.error === undefined) {
          tools = parseToolsListResult(toolsPayload.result);
        }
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
      errorReason: redactServerSecrets(errorReason, server),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 对指定 MCP 服务执行真实 MCP JSON-RPC 协议握手（`initialize` + `tools/list`）。
 * 支持 `stdio` 临时拉起并强制清理子进程，以及 `streamable-http`/`sse` 远端探活与 OAuth 401/403 质询识别。
 *
 * @param {McpServerConfig} server 已解封凭据的完整 MCP 服务配置
 * @param {ProbeMcpHandshakeOptions} options 可选超时与自定义 `fetchFn`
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

  if (server.transport === "stdio") {
    return probeStdioMcpHandshake(server, timeoutMs, toolsTimeoutMs, startedAt);
  }

  const fetchFn: McpHandshakeFetchFn =
    options.fetchFn ?? ((input, init) => fetch(input, init));
  return probeHttpMcpHandshake(server, timeoutMs, fetchFn, startedAt);
}
