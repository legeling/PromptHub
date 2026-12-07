import {
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareLicense,
  type CommunityShareMcpInputSpec,
  type CommunityShareVisibility,
  type PreparedCommunitySharePreview,
} from "@prompthub/shared/types";
import type { McpResolvedEnvVariable } from "@prompthub/shared/types/mcp";

/** 复制链接成功反馈持续时间（毫秒）。 */
export const COMMUNITY_SHARE_COPY_FEEDBACK_MS = 2000;

/** 社区分享字节换算基数。 */
const BYTES_PER_KB = 1024;

/** 社区分享兆字节换算基数。 */
const BYTES_PER_MB = 1024 * 1024;

/** 错误提示文本最大截断长度。 */
const MAX_ERROR_MESSAGE_LENGTH = 200;

/** 轨道 B 发布表单字段状态。 */
export interface ShareFormFields {
  title: string;
  description: string;
  tagsText: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
}

/** 轨道 B 表单默认初始值。 */
export const INITIAL_SHARE_FORM_FIELDS: ShareFormFields = {
  title: "",
  description: "",
  tagsText: "",
  author: "",
  license: "MIT",
  visibility: "public",
};

/**
 * 从脱敏预览结果构造初始发布表单字段。
 *
 * @param {PreparedCommunitySharePreview} preview 脱敏预览结果
 * @returns {ShareFormFields} 表单初始字段
 * @throws {never} 纯函数不抛出异常
 */
export function buildShareFormFieldsFromPreview(
  preview: PreparedCommunitySharePreview,
): ShareFormFields {
  return {
    title: preview.title,
    description: preview.description,
    author: preview.author,
    license: preview.license,
    visibility: preview.visibility,
    tagsText: preview.payload.tags.join(", "),
  };
}

/**
 * 校验外部链接是否符合受控协议白名单（仅允许 `http:` 与 `https:`）。
 *
 * @param {string | undefined} rawUrl 待校验链接
 * @returns {boolean} 是否为安全的外部网页链接
 * @throws {never} 纯函数不抛出异常
 */
export function isSafeHttpUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 将字节数格式化为易读体积文本（B / KB / MB）。
 *
 * @param {number} bytes 原始字节数
 * @returns {string} 格式化后的体积文本
 * @throws {never} 纯函数不抛出异常
 */
export function formatShareByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  if (bytes >= BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }

  if (bytes >= BYTES_PER_KB) {
    return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  }

  return `${Math.round(bytes)} B`;
}

/**
 * 解析逗号分隔的标签输入文本，完成去空白、去重与上限裁剪。
 *
 * @param {string} rawInput 原始标签输入
 * @returns {string[]} 规范化标签数组
 * @throws {never} 纯函数不抛出异常
 */
export function parseShareTagsInput(rawInput: string): string[] {
  const tokens = rawInput.split(/[,，]/u);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const token of tokens) {
    const trimmed = token.trim().slice(0, COMMUNITY_SHARE_LIMITS.MAX_TAG_LENGTH);
    if (trimmed.length === 0) {
      continue;
    }

    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    result.push(trimmed);
    if (result.length >= COMMUNITY_SHARE_LIMITS.MAX_TAGS) {
      break;
    }
  }

  return result;
}

/**
 * 提取并脱敏分享流程错误信息，剥离 Electron IPC 前缀与本机路径。
 *
 * @param {unknown} error 捕获的原始异常
 * @param {string} fallback 兜底提示文本
 * @returns {string} 脱敏后的用户可读错误文本
 * @throws {never} 纯函数不抛出异常
 */
export function getShareErrorMessage(error: unknown, fallback: string): string {
  let raw = "";
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
  }

  const cleaned = raw
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*/iu, "")
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s,;'")]+/gu, "[local path]")
    .replace(/\s+/gu, " ")
    .trim();

  if (cleaned.length === 0) {
    return fallback;
  }

  if (cleaned.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`;
  }

  return cleaned;
}

/**
 * 提取路径末段文件名，用于向用户展示导出包文件名而不暴露本机完整目录。
 *
 * @param {string} filePath 原始文件路径
 * @returns {string} 文件名
 * @throws {never} 纯函数不抛出异常
 */
export function getShareFileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/").trim();
  const segments = normalized.split("/");
  const lastSegment = segments[segments.length - 1];
  if (lastSegment && lastSegment.length > 0) {
    return lastSegment;
  }
  return normalized;
}

/**
 * 将社区分享 MCP `inputSpecs` 转换为可复用 `McpAddressEnvFields` 的变量描述数组。
 *
 * @param {readonly CommunityShareMcpInputSpec[]} specs MCP 待填参数规范
 * @returns {McpResolvedEnvVariable[]} 兼容 `McpAddressEnvFields` 的变量列表
 * @throws {never} 纯函数不抛出异常
 */
export function mapShareInputSpecsToEnvVariables(
  specs: readonly CommunityShareMcpInputSpec[],
): McpResolvedEnvVariable[] {
  return specs.map((spec) => ({
    name: `${spec.target}:${spec.key}`,
    required: spec.required,
    sensitive: spec.sensitive,
    placeholder: spec.placeholder,
    description: spec.description,
  }));
}

/**
 * 将 `McpAddressEnvFields` 的扁平键值对拆回 `mcpEnvValues` 与 `mcpHeaderValues`。
 *
 * @param {readonly CommunityShareMcpInputSpec[]} specs MCP 待填参数规范
 * @param {Record<string, string>} fieldValues 表单输入映射
 * @returns {{ envValues: Record<string, string>; headerValues: Record<string, string>; missingKeys: Set<string> }} 拆分结果与缺失必填项
 * @throws {never} 纯函数不抛出异常
 */
export function splitShareMcpInputValues(
  specs: readonly CommunityShareMcpInputSpec[],
  fieldValues: Record<string, string>,
): {
  envValues: Record<string, string>;
  headerValues: Record<string, string>;
  missingKeys: Set<string>;
} {
  const envValues: Record<string, string> = {};
  const headerValues: Record<string, string> = {};
  const missingKeys = new Set<string>();

  for (const spec of specs) {
    const fieldName = `${spec.target}:${spec.key}`;
    const rawValue = fieldValues[fieldName] ?? "";
    const trimmed = rawValue.trim();

    if (spec.required && trimmed.length === 0) {
      missingKeys.add(fieldName);
      continue;
    }

    if (trimmed.length === 0) {
      continue;
    }

    if (spec.target === "header") {
      headerValues[spec.key] = rawValue;
    } else {
      envValues[spec.key] = rawValue;
    }
  }

  return {
    envValues,
    headerValues,
    missingKeys,
  };
}

/**
 * 返回协议下拉选项描述，便于在发布表单中以统一选项展示。
 *
 * @param {CommunityShareLicense} license 开源协议标识
 * @returns {string} 展示文案
 * @throws {never} 纯函数不抛出异常
 */
export function formatShareLicenseLabel(license: CommunityShareLicense): string {
  if (license === "CC0-1.0") {
    return "CC0-1.0 (Public Domain)";
  }
  if (license === "CC-BY-4.0") {
    return "CC-BY-4.0 (Attribution)";
  }
  if (license === "Apache-2.0") {
    return "Apache-2.0";
  }
  return "MIT";
}
