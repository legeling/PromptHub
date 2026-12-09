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
