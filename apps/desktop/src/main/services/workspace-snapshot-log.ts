import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getLogsDir } from "../runtime-paths";

/** 工作区备份诊断日志文件名（落盘在 `<userData>/logs/` 下）。 */
export const WORKSPACE_SNAPSHOT_LOG_FILE_NAME = "workspace-snapshot.jsonl";

/** 单文件最大日志容量（512 KiB），超限时截断最早一半并按换行对齐。 */
const MAX_WORKSPACE_SNAPSHOT_LOG_BYTES = 512 * 1024;

/** 文本截断上限（防止超长堆栈或异常信息刷爆日志）。 */
const MAX_LOG_TEXT_CHARS = 2000;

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
 * 对错误消息、堆栈与路径执行严格凭据脱敏与用户主目录替换，避免泄露 Token、密钥、密码或本机路径。
 *
 * @param rawText - 原始日志文本
 * @returns 安全可落盘的脱敏文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function sanitizeWorkspaceSnapshotLogText(rawText: string): string {
  const scrubbedHome = scrubHomeDirInText(rawText);
  const scrubbedUrls = scrubbedHome.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/giu,
    "$1[redacted]:[redacted]@",
  );
  const scrubbedTokens = scrubbedUrls
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, "$1[redacted]")
    .replace(
      /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/gu,
      "[redacted]",
    )
    .replace(
      /((?:api[_-]?key|password|passwd|secret|token|authorization)\s*[=:]\s*)(["']?)[^\s"',;}\]]+\2/giu,
      "$1[redacted]",
    );

  return scrubbedTokens.slice(0, MAX_LOG_TEXT_CHARS);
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
 * 递归清洗日志对象中的字符串字段，确保不落盘任何敏感凭据或用户主目录绝对路径。
 *
 * @param value - 待清洗值
 * @returns 脱敏后的值
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeLogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeWorkspaceSnapshotLogText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item));
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      clean[key] = sanitizeLogValue(entry);
    }
    return clean;
  }
  return value;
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
    const sanitized = sanitizeLogValue(record) as Record<string, unknown>;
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
