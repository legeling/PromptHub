import type { Readable } from "stream";

import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { CoreMcpError } from "../mcp-library";
import {
  CliError,
  EXIT_CODES,
  type CliContext,
  type ExitCode,
  type OutputFormat,
} from "./types";

const MCP_ERROR_CODE_TARGET_CONFLICT = "TARGET_CONFLICT";
const MCP_ERROR_CODE_NOT_FOUND = "NOT_FOUND";

export function suppressConsoleNoise(): () => void {
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  console.log = () => undefined;
  console.info = () => undefined;
  console.warn = () => undefined;
  return () => {
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
  };
}
export function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}
export function cloneArgs(argv: string[]): string[] {
  return [...argv];
}

export function formatCell(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  if (typeof value === "boolean") {
    return value ? "yes" : "no";
  }
  return String(value);
}

export function renderTable(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) {
    return "(empty)";
  }

  const columns = Array.from(
    rows.reduce((set, row) => {
      Object.keys(row).forEach((key) => set.add(key));
      return set;
    }, new Set<string>()),
  );

  // Pre-compute all formatted cells once (avoids double formatCell calls)
  const formattedCells = rows.map((row) =>
    columns.map((column) => formatCell(row[column])),
  );

  const widths = columns.map((column, colIndex) => {
    let max = column.length;
    for (const rowCells of formattedCells) {
      const len = rowCells[colIndex].length;
      if (len > max) max = len;
    }
    return max;
  });

  const renderLine = (cells: string[]) =>
    cells
      .map((cell, index) => cell.padEnd(widths[index], " "))
      .join("  ")
      .trimEnd();

  const header = renderLine(columns);
  const separator = widths.map((width) => "-".repeat(width)).join("  ");
  const body = formattedCells.map((rowCells) => renderLine(rowCells));

  return [header, separator, ...body].join("\n");
}

export function emitSuccess(
  context: CliContext,
  payload: unknown,
  tableRows?: Array<Record<string, unknown>>,
): void {
  if (context.detail === "quiet") {
    return;
  }
  if (context.output === "table") {
    if (tableRows) {
      context.io.stdout(renderTable(tableRows));
      return;
    }
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      context.io.stdout(
        renderTable(
          Object.entries(payload as Record<string, unknown>).map(
            ([key, value]) => ({
              field: key,
              value,
            }),
          ),
        ),
      );
      return;
    }
  }

  context.io.stdout(toJson(payload));
}

/**
 * 以纯文本方式将渲染结果原样写入 stdout（无 JSON 包装、无表格边框且不额外追加末尾换行），
 * 确保 `| pbcopy` 与下游管道逐字节无损；开启 `--quiet` 时保持静默。
 *
 * @param context - CLI 运行上下文
 * @param text - 待输出的纯文本内容
 * @throws {never} 本函数不主动抛出异常
 */
export function emitRaw(context: CliContext, text: string): void {
  if (context.detail === "quiet") {
    return;
  }
  if (context.io.stdoutRaw) {
    context.io.stdoutRaw(text);
    return;
  }
  context.io.stdout(text);
}

/**
 * 从标准输入流完整读取 UTF-8 文本，供 `prompt copy --var key=-` 管道注入变量值使用。
 *
 * @param stdin - 可读标准输入流
 * @returns 完整 UTF-8 字符串内容（原样保留换行与缩进）
 * @throws {CliError} 当标准输入流不可用或读取出错时抛出 `IO_ERROR`
 */
export async function readStdinText(
  stdin: Readable | undefined,
): Promise<string> {
  if (!stdin) {
    throw new CliError(
      "IO_ERROR",
      "无法从 stdin 读取变量值：标准输入流不可用",
      EXIT_CODES.IO,
    );
  }

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string): void => {
      if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk);
      } else {
        chunks.push(Buffer.from(chunk, "utf8"));
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onError = (error: unknown): void => {
      cleanup();
      let causeMessage = String(error);
      if (error instanceof Error) {
        causeMessage = error.message;
      }
      reject(
        new CliError(
          "IO_ERROR",
          `从 stdin 读取变量值失败: ${causeMessage}`,
          EXIT_CODES.IO,
        ),
      );
    };
    const cleanup = (): void => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
    };

    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
  });
}

export function emitError(context: CliContext, error: CliError): void {
  if (context.output === "json") {
    context.io.stderr(
      toJson({
        error: {
          code: error.code,
          message: error.message,
          exitCode: error.exitCode,
          details: error.details,
        },
      }),
    );
    return;
  }

  const detailText = error.details ? ` details=${toJson(error.details)}` : "";
  context.io.stderr(
    `[${error.code}] exit=${error.exitCode} ${error.message}${detailText}`,
  );
}

/**
 * 将核心 MCP 领域错误码统一映射为 CLI 错误对象与标准退出码。
 *
 * @param code - MCP 错误码（如 `INVALID_TARGET_CONFIG`、`TARGET_CONFLICT`、`NOT_FOUND`）
 * @param message - 错误详情说明
 * @returns 标准化 CLI 错误对象
 * @throws {never} 本函数不主动抛出异常
 */
function buildMcpCliError(code: string, message: string): CliError {
  let exitCode: ExitCode = EXIT_CODES.USAGE;
  if (code === MCP_ERROR_CODE_TARGET_CONFLICT) {
    exitCode = EXIT_CODES.CONFLICT;
  } else if (code === MCP_ERROR_CODE_NOT_FOUND) {
    exitCode = EXIT_CODES.NOT_FOUND;
  }

  return new CliError(code, message, exitCode);
}

/**
 * 将 `CoreMcpError` 映射为统一 CLI 错误码与退出码。
 *
 * @param error - `CoreMcpError` 实例
 * @returns 标准化 CLI 错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function mapCoreMcpError(error: CoreMcpError): CliError {
  return buildMcpCliError(error.code, error.message);
}

/**
 * 将 `McpConfigError` 映射为与 `CoreMcpError` 一致的 CLI 错误码与退出码，
 * 确保 `mcp import` / `apply` / `remove` 遇到非法配置或无效 UTF-8 时统一返回 `INVALID_TARGET_CONFIG`（退出码 `2`）。
 *
 * @param error - `McpConfigError` 实例
 * @returns 标准化 CLI 错误对象
 * @throws {never} 本函数不主动抛出异常
 */
export function mapMcpConfigError(error: McpConfigError): CliError {
  return buildMcpCliError(error.code, error.message);
}
