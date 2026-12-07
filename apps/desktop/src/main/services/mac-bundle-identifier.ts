import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PLIST_COMMAND_TIMEOUT_MS = 2_000;
const PLIST_COMMAND_MAX_BUFFER_BYTES = 512 * 1024;
const XML_COMMENT_PATTERN = /<!--[\s\S]*?-->/g;
const MAC_BUNDLE_ID_PATTERN =
  /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/i;

/**
 * 从 XML plist 文本中先剔除所有 XML 注释，再精确提取 `CFBundleIdentifier`。
 *
 * @param xmlContent - XML plist 字符串
 * @returns 提取到的 Bundle ID；未命中时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function extractXmlBundleIdentifier(xmlContent: string): string | null {
  const withoutComments = xmlContent.replace(XML_COMMENT_PATTERN, "");
  const match = MAC_BUNDLE_ID_PATTERN.exec(withoutComments);
  if (!match) {
    return null;
  }
  const bundleId = match[1].trim();
  if (bundleId.length === 0) {
    return null;
  }
  return bundleId;
}

/**
 * 在 macOS 上解析二进制 `Info.plist` 的 `CFBundleIdentifier`：
 * 优先调用 `/usr/bin/plutil -convert json -o -`，失败时回退 `/usr/libexec/PlistBuddy`。
 *
 * @param plistPath - `Info.plist` 绝对路径
 * @returns 提取到的 `CFBundleIdentifier`；解析失败时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export async function defaultParseBinaryPlistBundleId(
  plistPath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "CFBundleIdentifier" in parsed &&
      typeof parsed.CFBundleIdentifier === "string"
    ) {
      const bundleId = parsed.CFBundleIdentifier.trim();
      if (bundleId.length > 0) {
        return bundleId;
      }
    }
  } catch {
    // 回退至 PlistBuddy
  }
  try {
    const { stdout } = await execFileAsync(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleIdentifier", plistPath],
      {
        timeout: PLIST_COMMAND_TIMEOUT_MS,
        maxBuffer: PLIST_COMMAND_MAX_BUFFER_BYTES,
      },
    );
    const bundleId = stdout.trim();
    if (bundleId.length > 0) {
      return bundleId;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 从 macOS `.app` 包的 `Contents/Info.plist` 中提取 `CFBundleIdentifier`，
 * 同时兼容二进制 plist（`bplist` 头）与 XML plist。
 *
 * @param appBundlePath - `.app` 包路径
 * @param pathExists - 路径存在性检测函数
 * @param options - 可选的文件读取与二进制 plist 解析依赖
 * @returns 提取到的 `CFBundleIdentifier`；缺失或无法解析时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export async function readMacBundleIdentifier(
  appBundlePath: string,
  pathExists: (candidate: string) => Promise<boolean>,
  options: {
    readFile?: (candidate: string) => Promise<string>;
    readFileBuffer?: (candidate: string) => Promise<Buffer>;
    parseBinaryPlist: (plistPath: string) => Promise<string | null>;
  },
): Promise<string | null> {
  const plistPath = path.join(appBundlePath, "Contents", "Info.plist");
  if (!(await pathExists(plistPath))) {
    return null;
  }
  try {
    if (options.readFile && !options.readFileBuffer) {
      const content = await options.readFile(plistPath);
      if (content.startsWith("bplist")) {
        return options.parseBinaryPlist(plistPath);
      }
      return extractXmlBundleIdentifier(content);
    }
    const readBuffer =
      options.readFileBuffer ?? ((candidate: string) => fs.readFile(candidate));
    const raw = await readBuffer(plistPath);
    if (raw.subarray(0, 6).toString("ascii") === "bplist") {
      return options.parseBinaryPlist(plistPath);
    }
    return extractXmlBundleIdentifier(raw.toString("utf8"));
  } catch {
    return null;
  }
}
