import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";

import { McpConfigError } from "@prompthub/shared/utils/mcp-config";
import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";

const INVALID_TARGET_UTF8_ERROR_CODE = "INVALID_TARGET_CONFIG";
const INVALID_TARGET_UTF8_ERROR_MESSAGE =
  "目标 MCP 配置文件包含无效的 UTF-8 字节序列，已拒绝读写以保护原文件";
const INVALID_TARGET_SYMLINK_ERROR_MESSAGE =
  "目标 MCP 配置文件或其祖先目录包含符号链接，已拒绝读写以防越界篡改";
const UTF8_BOM_CHAR = "\uFEFF";
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * 分离配置文本开头可选的 UTF-8 BOM（`\uFEFF`）与正文，避免底层 JSONC/YAML/TOML 解析器
 * 将偏移 0 处的 BOM 误报为语法错误，并确保写回磁盘时原样还原前导 BOM。
 *
 * @param content - 原始配置文本
 * @returns 前导 BOM（`"\uFEFF"` 或 `""`）与去 BOM 后的正文
 * @throws {never} 本函数不主动抛出异常
 */
export function splitLeadingUtf8Bom(content: string): {
  bom: string;
  body: string;
} {
  if (content.startsWith(UTF8_BOM_CHAR)) {
    return {
      bom: UTF8_BOM_CHAR,
      body: content.slice(UTF8_BOM_CHAR.length),
    };
  }

  return {
    bom: "",
    body: content,
  };
}

/**
 * 校验目标 MCP 配置文件及全部已存在祖先目录均无符号链接（合法跳过 macOS 系统符号根），
 * 防止通过软链或悬空软链越界读取或在外部位置创建/覆写文件。
 *
 * @param filePath - 目标 MCP 配置文件路径
 * @returns 无返回值
 * @throws {McpConfigError} 命中符号链接或无法安全核验时抛出 `INVALID_TARGET_CONFIG`
 */
export function assertMcpTargetPathNotSymlink(filePath: string): void {
  const resolved = path.resolve(filePath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    throw new McpConfigError(
      INVALID_TARGET_UTF8_ERROR_CODE,
      `${INVALID_TARGET_SYMLINK_ERROR_MESSAGE}: ${resolved}`,
    );
  }
}

/**
 * 以严格 UTF-8 模式读取外部目标 MCP 配置文件。
 * 遇到任意非法 UTF-8 字节序列时立即 fail-closed 抛错，避免静默替换为 U+FFFD 后写回破坏原文件；
 * 保留 `ignoreBOM: true` 以确保含 BOM 的合法 UTF-8 文件与 Node 原生读取结果逐字符一致。
 *
 * @param filePath - 目标配置文件路径
 * @returns 严格解码后的 UTF-8 文本内容
 * @throws {McpConfigError} 当路径命中软链或文件内容包含非法 UTF-8 字节序列时抛出 `INVALID_TARGET_CONFIG`
 */
export function readMcpTargetFileStrictUtf8(filePath: string): string {
  assertMcpTargetPathNotSymlink(filePath);
  const rawBuffer = fs.readFileSync(filePath);

  try {
    return STRICT_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new McpConfigError(
      INVALID_TARGET_UTF8_ERROR_CODE,
      INVALID_TARGET_UTF8_ERROR_MESSAGE,
    );
  }
}

export interface McpTargetProjectionCommit {
  filePath: string;
  previousContent?: string;
  nextContent: string;
  verify: () => void;
  persist: () => void;
}

export interface McpTargetProjectionCommitResult {
  changed: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeTextFileAtomic(filePath: string, content: string): void {
  assertMcpTargetPathNotSymlink(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  assertMcpTargetPathNotSymlink(filePath);
  let existingMode: number | undefined;
  if (fs.existsSync(filePath)) {
    fs.accessSync(filePath, fs.constants.W_OK);
    existingMode = fs.statSync(filePath).mode & 0o777;
  }
  let openMode = 0o600;
  if (existingMode !== undefined) {
    openMode = existingMode;
  }
  const tempPath = `${filePath}.prompthub-tmp-${process.pid}-${randomUUID()}`;
  let descriptor: number | undefined;

  try {
    descriptor = fs.openSync(tempPath, "wx", openMode);
    fs.writeFileSync(descriptor, content, "utf8");
    if (existingMode !== undefined && process.platform !== "win32") {
      fs.fchmodSync(descriptor, existingMode);
    }
    fs.fsyncSync(descriptor);
    try {
      fs.closeSync(descriptor);
    } finally {
      descriptor = undefined;
    }
    fs.renameSync(tempPath, filePath);
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
    fs.rmSync(tempPath, { force: true });
  }
}

function restoreProjection(filePath: string, content?: string): void {
  if (content === undefined) {
    fs.rmSync(filePath, { force: true });
    if (fs.existsSync(filePath)) {
      throw new Error("new target file still exists after rollback");
    }
    return;
  }

  writeTextFileAtomic(filePath, content);
  if (fs.readFileSync(filePath, "utf8") !== content) {
    throw new Error("target content differs after rollback");
  }
}

export function commitMcpTargetProjection(
  input: McpTargetProjectionCommit,
): McpTargetProjectionCommitResult {
  const changed = input.previousContent !== input.nextContent;
  let replaced = false;

  try {
    if (changed) {
      writeTextFileAtomic(input.filePath, input.nextContent);
      replaced = true;
    }
    input.verify();
    input.persist();
    return { changed };
  } catch (error) {
    if (replaced) {
      try {
        restoreProjection(input.filePath, input.previousContent);
      } catch (rollbackError) {
        throw new Error(
          `MCP target update failed (${errorMessage(error)}) and rollback failed (${errorMessage(rollbackError)})`,
        );
      }
    }
    throw error;
  }
}
