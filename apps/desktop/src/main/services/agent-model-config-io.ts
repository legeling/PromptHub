import fs from "node:fs/promises";

/**
 * Shared bounded config-file IO helpers for Agent model/provider adapters.
 * Extracted from agent-model-config.ts so sibling readers (e.g. the Pi model
 * catalog) can reuse the same symlink/size guards without circular imports.
 */

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const CONFIG_SYMLINK_INVALID_ERROR = "AGENT_MODEL_CONFIG_SYMLINK_INVALID";
const CONFIG_SIZE_INVALID_ERROR = "AGENT_MODEL_CONFIG_SIZE_INVALID";
const CONFIG_ENCODING_INVALID_ERROR = "AGENT_MODEL_CONFIG_ENCODING_INVALID";
const FILE_NOT_FOUND_CODE = "ENOENT";

export function sanitizeEndpoint(value: string | null): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

/**
 * 检查目标路径本身是否存在（使用 `lstat` 不跟随软链，可识别悬空软链）。
 *
 * @param filePath - 待检测的文件路径
 * @returns 路径本身存在（含悬空软链）返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 检查目标路径本身是否为符号链接（含悬空软链）。
 *
 * @param filePath - 待检测的文件路径
 * @returns 路径本身为符号链接时返回 `true`，不存在或非软链返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
export async function isSymbolicLinkPath(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * 校验目标路径不是符号链接（含悬空软链）；路径不存在时直接放行。
 *
 * @param filePath - 待校验的目标文件路径
 * @returns 无返回值
 * @throws {Error} 路径为符号链接时抛出 `AGENT_MODEL_CONFIG_SYMLINK_INVALID`，其他非 `ENOENT` 文件系统错误原样上抛
 */
export async function assertNotSymbolicLinkPath(
  filePath: string,
): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(CONFIG_SYMLINK_INVALID_ERROR);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === CONFIG_SYMLINK_INVALID_ERROR
    ) {
      throw error;
    }
    const errCode = (error as NodeJS.ErrnoException).code;
    if (errCode !== FILE_NOT_FOUND_CODE) {
      throw error;
    }
  }
}

/**
 * 读取受体积、软链与严格 UTF-8 解码约束的文本配置文件，禁止静默将非法字节替换为 U+FFFD。
 *
 * @param filePath - 目标配置文件绝对路径
 * @returns 合法 UTF-8 文本内容
 * @throws {Error} 命中符号链接、非普通文件/超限或非法 UTF-8 字节序列时抛出对应错误码
 */
export async function readTextConfig(filePath: string): Promise<string> {
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(CONFIG_SYMLINK_INVALID_ERROR);
  }
  if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
    throw new Error(CONFIG_SIZE_INVALID_ERROR);
  }
  const buffer = await fs.readFile(filePath);
  if (buffer.byteLength > MAX_CONFIG_BYTES) {
    throw new Error(CONFIG_SIZE_INVALID_ERROR);
  }
  try {
    return new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buffer);
  } catch {
    throw new Error(CONFIG_ENCODING_INVALID_ERROR);
  }
}
