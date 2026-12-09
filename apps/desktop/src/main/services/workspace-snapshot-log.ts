import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getLogsDir } from "../runtime-paths";

/** 工作区备份诊断日志文件名（落盘在 `<userData>/logs/` 下）。 */
export const WORKSPACE_SNAPSHOT_LOG_FILE_NAME = "workspace-snapshot.jsonl";

/** 脱敏替换占位符。 */
export const WORKSPACE_SNAPSHOT_REDACTED = "[redacted]";

/** 单文件最大日志容量（512 KiB），超限时截断最早一半并按换行对齐。 */
const MAX_WORKSPACE_SNAPSHOT_LOG_BYTES = 512 * 1024;

/** 常规日志文本截断上限。 */
const MAX_LOG_TEXT_CHARS = 512;

/** 失败事件安全错误摘要截断上限（防止自由文本或大块配置落盘）。 */
const MAX_FAILURE_SUMMARY_CHARS = 240;

/** 失败事件允许保留的精简堆栈帧上限（仅含脱敏文件路径与行列号）。 */
const MAX_FAILURE_STACK_FRAMES = 8;

/** 失败事件错误类名截断上限。 */
const MAX_ERROR_NAME_CHARS = 64;

/** 未知错误码的固定安全兜底摘要（绝不将未知异常原始首行自由文本落盘）。 */
export const DEFAULT_FAILURE_ERROR_SUMMARY = "Workspace snapshot export failed";

/** 已知错误码到固定安全可读摘要的严格映射表。 */
const FAILURE_ERROR_CODE_SUMMARIES: Readonly<Record<string, string>> = {
  INSUFFICIENT_DISK_SPACE:
    "Insufficient disk space for workspace snapshot export",
  SNAPSHOT_CONCURRENT_MODIFICATION:
    "Workspace file modified concurrently during snapshot export",
  SNAPSHOT_LIMIT_EXCEEDED:
    "Workspace snapshot exceeded shared archive safety limits",
  EACCES: "Permission denied while accessing workspace snapshot path",
  EPERM: "Operation not permitted while writing workspace snapshot",
  ENOENT: "Required workspace snapshot file or directory was not found",
  ENOSPC: "No space left on device while writing workspace snapshot",
  EEXIST: "Target workspace snapshot path already exists",
  EROFS: "Target filesystem is read-only during workspace snapshot export",
  EBUSY: "Workspace file or resource is busy during snapshot export",
  EMFILE: "Too many open files during workspace snapshot export",
};

/** 结构化日志敏感键名匹配模式：命中后一律无条件遮盖其值（兼容非标准凭据格式）。 */
const SENSITIVE_LOG_KEY_PATTERN =
  /(?:token|secret|key|password|passwd|auth|cookie|credential)/iu;

/** V8 堆栈帧解析正则（仅匹配 `at <fn> (<file>:<line>:<col>)` 或 `at <file>:<line>:<col>`，跳过第 0 行原始消息）。 */
const V8_STACK_FRAME_PATTERN =
  /^\s*at\s+(?:(?<fn>[A-Za-z0-9_.$<>[\]\s]+?)\s+\()?(?<loc>[^()\r\n]+:\d+:\d+)\)?\s*$/u;

/** `backup.failed` 事件允许持久化的白名单字段集合（严禁落盘原始 stack 或未裁剪自由对象）。 */
const BACKUP_FAILED_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  "event",
  "operationId",
  "action",
  "includeMedia",
  "phase",
  "errorName",
  "errorCode",
  "errorSummary",
  "stackFrames",
  "processedFiles",
  "totalFiles",
  "processedBytes",
  "totalBytes",
  "durationMs",
]);

/** 失败事件精简脱敏诊断摘要结构。 */
export interface SafeWorkspaceSnapshotFailureDetails {
  errorName: string;
  errorCode?: string;
  errorSummary: string;
  stackFrames: string[];
}

/**
 * 工作区快照审计日志事件结构。
 */
export interface WorkspaceSnapshotLogRecord {
  event:
    | "backup.start"
    | "backup.preflight"
    | "backup.completed"
    | "backup.failed";
  operationId: string;
  action: "export" | "capture";
  includeMedia: boolean;
  [key: string]: unknown;
}

/**
 * 将路径字符串中的本机用户主目录替换为 `~`，防止日志泄露操作系统用户名。
 *
 * @param value - 原始路径或文本
 * @returns 脱敏后的字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function scrubHomeDirInText(value: string): string {
  const home = os.homedir();
  if (!home || home.length === 0) {
    return value;
  }

  const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  let flags = "gu";
  if (process.platform === "win32" || process.platform === "darwin") {
    flags = "giu";
  }
  return value.replace(new RegExp(escaped, flags), "~");
}

/**
 * 对错误摘要与路径执行严格凭据脱敏与用户主目录替换，避免泄露 Token、密钥、密码、Cookie 或本机路径。
 *
 * @param rawText - 原始日志文本
 * @param maxLength - 可选最大截断长度（默认 512 字符）
 * @returns 安全可落盘的脱敏文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeWorkspaceSnapshotLogText(
  rawText: string,
  maxLength: number = MAX_LOG_TEXT_CHARS,
): string {
  const scrubbedHome = scrubHomeDirInText(rawText);
  const scrubbedUrls = scrubbedHome
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/giu,
      `$1${WORKSPACE_SNAPSHOT_REDACTED}:${WORKSPACE_SNAPSHOT_REDACTED}@`,
    )
    .replace(
      /([?&][^=&\s]*(?:token|secret|key|password|passwd|auth|cookie|credential|signature|sig)[^=&\s]*=)[^&#\s]+/giu,
      `$1${WORKSPACE_SNAPSHOT_REDACTED}`,
    );
  const scrubbedTokens = scrubbedUrls
    .replace(
      /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/-]+=*/giu,
      `$1 ${WORKSPACE_SNAPSHOT_REDACTED}`,
    )
    .replace(
      /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gu,
      WORKSPACE_SNAPSHOT_REDACTED,
    )
    .replace(
      /(["']?[A-Za-z0-9_.-]*(?:token|secret|key|password|passwd|auth|cookie|credential)[A-Za-z0-9_.-]*["']?\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;}\]]+)/giu,
      `$1${WORKSPACE_SNAPSHOT_REDACTED}`,
    );

  return scrubbedTokens.slice(0, maxLength);
}

/**
 * 从异常堆栈中仅提取包含脱敏文件路径与行列号的精简堆栈帧，彻底丢弃第 0 行自由错误消息文本。
 *
 * @param rawStack - 原始 `Error.stack` 字符串
 * @returns 最多 8 条精简安全堆栈帧
 * @throws {Error} 本函数不主动抛出异常
 */
export function extractSafeStackFrames(rawStack?: string): string[] {
  if (typeof rawStack !== "string" || rawStack.length === 0) {
    return [];
  }

  const lines = rawStack.split(/\r?\n/u);
  const frames: string[] = [];
  // 跳过第 0 行，避免包含原始 Error.message 自由文本。
  for (let index = 1; index < lines.length; index += 1) {
    const match = V8_STACK_FRAME_PATTERN.exec(lines[index]);
    if (!match || !match.groups) {
      continue;
    }
    const rawLoc = match.groups.loc;
    const scrubbedLoc = sanitizeWorkspaceSnapshotLogText(
      rawLoc,
      MAX_FAILURE_SUMMARY_CHARS,
    );
    const fnName = match.groups.fn?.trim();
    if (fnName && fnName.length > 0) {
      frames.push(`${fnName} (${scrubbedLoc})`);
    } else {
      frames.push(scrubbedLoc);
    }
    if (frames.length >= MAX_FAILURE_STACK_FRAMES) {
      break;
    }
  }

  return frames;
}

/**
 * 依据结构化错误码映射到固定安全可读摘要；未知错误码统一返回固定兜底摘要，
 * 杜绝未知异常原始首行（含非标准中文口令或任意凭据文本）落盘。
 *
 * @param errorCode - 可选结构化错误码
 * @returns 固定安全可读摘要
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveSafeFailureSummary(errorCode?: string): string {
  if (typeof errorCode === "string" && errorCode.length > 0) {
    const mapped = FAILURE_ERROR_CODE_SUMMARIES[errorCode];
    if (mapped) {
      return mapped;
    }
  }
  return DEFAULT_FAILURE_ERROR_SUMMARY;
}

/**
 * 构造 `backup.failed` 事件的白名单安全诊断摘要：仅保留错误名、错误码、按错误码映射的固定安全摘要与精简帧。
 *
 * @param error - 捕获到的异常对象
 * @param errorCode - 可选结构化错误码
 * @returns 严格脱敏后的白名单失败摘要
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildSafeFailureLogDetails(
  error: unknown,
  errorCode?: string,
): SafeWorkspaceSnapshotFailureDetails {
  let rawName = "Error";
  let rawStack: string | undefined;

  if (error instanceof Error) {
    rawName = error.name || "Error";
    rawStack = error.stack;
  }

  const errorName = sanitizeWorkspaceSnapshotLogText(rawName, MAX_ERROR_NAME_CHARS);
  const errorSummary = resolveSafeFailureSummary(errorCode);
  const stackFrames = extractSafeStackFrames(rawStack);

  return {
    errorName,
    errorCode,
    errorSummary,
    stackFrames,
  };
}

/**
 * 解析当前运行环境下的工作区备份日志绝对路径。
 *
 * @param logsDirOverride - 可选日志目录覆写（供隔离单测指定）
 * @returns 备份日志文件路径
 * @throws {Error} 本函数不主动抛出异常
 */
export function getWorkspaceSnapshotLogPath(logsDirOverride?: string): string {
  const logsDir = logsDirOverride ?? getLogsDir();
  return path.join(logsDir, WORKSPACE_SNAPSHOT_LOG_FILE_NAME);
}

/**
 * 当备份日志文件超过上限时，保留后半部分并对齐到完整 JSON 行边界。
 *
 * @param logFilePath - 日志文件绝对路径
 * @throws {Error} 本函数不主动抛出异常（轮转失败不中断日志追加）
 */
function rotateLogIfOversized(logFilePath: string): void {
  try {
    if (!fs.existsSync(logFilePath)) {
      return;
    }
    const stat = fs.statSync(logFilePath);
    if (stat.size <= MAX_WORKSPACE_SNAPSHOT_LOG_BYTES) {
      return;
    }
    const buffer = fs.readFileSync(logFilePath);
    const halfStart = Math.floor(buffer.length / 2);
    const newlineOffset = buffer.indexOf(0x0a, halfStart);
    let sliceStart = halfStart;
    if (newlineOffset >= 0) {
      sliceStart = newlineOffset + 1;
    }
    fs.writeFileSync(logFilePath, buffer.subarray(sliceStart));
  } catch (error) {
    console.error("Failed to rotate workspace snapshot log", error);
  }
}

/**
 * 递归清洗日志对象：对所有命中敏感键名模式（`token`/`secret`/`key`/`password`/`auth`/`cookie`/`credential`）
 * 的属性无条件遮盖为 `[redacted]`，并对普通字符串执行文本脱敏，防止任意非标准格式凭据对象落盘。
 *
 * @param value - 待清洗值
 * @returns 脱敏后的值
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeWorkspaceSnapshotLogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeWorkspaceSnapshotLogText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeWorkspaceSnapshotLogValue(item));
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_LOG_KEY_PATTERN.test(key)) {
        clean[key] = WORKSPACE_SNAPSHOT_REDACTED;
      } else {
        clean[key] = sanitizeWorkspaceSnapshotLogValue(entry);
      }
    }
    return clean;
  }
  return value;
}

/**
 * 对审计日志记录执行事件白名单过滤（针对 `backup.failed`）与递归敏感键脱敏。
 *
 * @param record - 原始结构化审计日志记录
 * @returns 仅包含安全字段与脱敏值的对象
 * @throws {Error} 本函数不主动抛出异常
 */
function prepareSafeLogRecord(
  record: WorkspaceSnapshotLogRecord,
): Record<string, unknown> {
  if (record.event === "backup.failed") {
    const filtered: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (!BACKUP_FAILED_ALLOWED_FIELDS.has(key) || entry === undefined) {
        continue;
      }
      filtered[key] = entry;
    }
    return sanitizeWorkspaceSnapshotLogValue(filtered) as Record<string, unknown>;
  }

  return sanitizeWorkspaceSnapshotLogValue(record) as Record<string, unknown>;
}

/**
 * 向 `<userData>/logs/workspace-snapshot.jsonl` 追加一条脱敏后的备份审计日志。
 * 日志写入失败仅输出到主进程 stderr，绝不掩盖或中断主备份流程。
 *
 * @param record - 结构化审计日志记录
 * @param logsDirOverride - 可选日志目录覆写
 * @throws {Error} 本函数不主动抛出异常
 */
export function writeWorkspaceSnapshotLog(
  record: WorkspaceSnapshotLogRecord,
  logsDirOverride?: string,
): void {
  try {
    const logFilePath = getWorkspaceSnapshotLogPath(logsDirOverride);
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
    rotateLogIfOversized(logFilePath);
    const sanitized = prepareSafeLogRecord(record);
    const payload = {
      ts: new Date().toISOString(),
      pid: process.pid,
      platform: process.platform,
      ...sanitized,
    };
    fs.appendFileSync(logFilePath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch (error) {
    console.error("Failed to append workspace snapshot log", error);
  }
}
