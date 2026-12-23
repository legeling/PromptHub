import type { DragEvent } from "react";

import { isWebRuntime } from "../runtime";
import { resolveLocalImageSrc } from "./media-url";

const GENERATION_PREFIX = "local-generation-image://";
const GENERATION_PATH_PATTERN = /^[^/\\?#]+\/[^/\\?#]+\.(?:png|jpe?g|webp)$/iu;
const STAGED_TOKEN_PATTERN = /^drag-staged:\/\/[A-Za-z0-9_-]+$/u;
const LOCAL_IMAGE_SCHEME_PREFIX = "local-image://";
const EXTERNAL_OR_NON_MANAGED_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_PATH_SEPARATOR = /%(?:2f|5c)/iu;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const UNSAFE_MANAGED_FILENAME_PATTERN = /[/\\:\u0000-\u001F\u007F]/u;
const ALLOWED_MANAGED_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
]);

/**
 * 提取图片扩展名（小写，含 `.`），无有效扩展名返回空串。
 *
 * @param fileName - 裸文件名
 * @returns 小写扩展名或空串
 * @throws {never} 本函数不抛出异常
 */
function getLowercaseExtension(fileName: string): string {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return "";
  }
  return fileName.slice(dotIndex).toLowerCase();
}

/**
 * 判断图片来源是否属于可发起 OS 原生拖出的桌面受管本地图片（裸文件名或 `local-image://` 协议）。
 * 自动排除 `http/https` 外链、`data:`/`blob:`/`file:` 等非受管来源以及路径穿越字符。
 *
 * @param src - 图片来源字符串
 * @returns 若为合法本地受管图片则返回 `true`
 * @throws {never} 本函数为纯校验逻辑，不抛出异常
 */
export function isManagedLocalImageSource(src: string): boolean {
  if (typeof src !== "string" || CONTROL_CHAR_PATTERN.test(src)) {
    return false;
  }

  // 对齐预览规则：裸名里的空格和百分号不能提前去掉或解码。
  let candidate = src;
  if (candidate.startsWith(LOCAL_IMAGE_SCHEME_PREFIX)) {
    const encoded = candidate.slice(LOCAL_IMAGE_SCHEME_PREFIX.length);
    if (
      encoded.length === 0 ||
      encoded.includes("/") ||
      encoded.includes("\\") ||
      encoded.includes("?") ||
      encoded.includes("#")
    ) {
      return false;
    }
    try {
      candidate = decodeURIComponent(encoded);
    } catch {
      return false;
    }
  } else if (EXTERNAL_OR_NON_MANAGED_SCHEME_PATTERN.test(candidate)) {
    return false;
  }

  if (
    candidate.length === 0 ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("..") ||
    UNSAFE_MANAGED_FILENAME_PATTERN.test(candidate)
  ) {
    return false;
  }

  return ALLOWED_MANAGED_IMAGE_EXTENSIONS.has(getLowercaseExtension(candidate));
}

/**
 * 判断当前运行环境与图片来源是否具备发起 Electron 原生文件拖出的全部前置条件。
 *
 * @param src - 图片来源字符串
 * @returns 处于 Electron 桌面端且为合法受管本地图片时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function canStartManagedImageDrag(src: string): boolean {
  if (
    typeof window === "undefined" ||
    isWebRuntime() ||
    typeof window.electron?.startImageDrag !== "function"
  ) {
    return false;
  }
  return isManagedLocalImageSource(src);
}

/**
 * 从渲染进程同步触发受管图片 OS 原生拖出 IPC；非受管来源或非 Electron 环境静默忽略。
 *
 * @param src - 受管图片文件名或 `local-image://` 地址
 * @returns 实际触发主进程拖出 IPC 返回 `true`，否则返回 `false`
 * @throws {never} 本函数不抛出异常
 */
export function startManagedImageDragFromRenderer(src: string): boolean {
  if (!canStartManagedImageDrag(src)) {
    return false;
  }
  window.electron?.startImageDrag?.(resolveLocalImageSrc(src));
  return true;
}

/**
 * 安全提取缺失图片用于 UI 展示的原始文件名（仅 `basename`），
 * 严禁向界面或提示文本暴露宿主机目录路径、协议头、查询参数或 `data:`/`blob:` 载荷。
 *
 * @param src - 原始图片 `src` 字符串
 * @returns 脱敏后的裸文件名；无法提取安全文件名时返回空串
 * @throws {never} 本函数不抛出异常
 */
export function extractSafeDisplayImageName(src: string): string {
  if (typeof src !== "string") {
    return "";
  }

  const trimmed = src.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:") || lower.startsWith("blob:")) {
    return "";
  }

  let normalized = trimmed;
  if (lower.startsWith(LOCAL_IMAGE_SCHEME_PREFIX)) {
    normalized = trimmed.slice(LOCAL_IMAGE_SCHEME_PREFIX.length);
  } else if (EXTERNAL_OR_NON_MANAGED_SCHEME_PATTERN.test(trimmed)) {
    const schemeEndIndex = trimmed.indexOf("://");
    if (schemeEndIndex !== -1) {
      normalized = trimmed.slice(schemeEndIndex + 3);
    }
  }

  const queryIndex = normalized.search(/[?#]/);
  if (queryIndex !== -1) {
    normalized = normalized.slice(0, queryIndex);
  }

  if (normalized.endsWith("/") || normalized.endsWith("\\")) {
    return "";
  }

  const segments = normalized.split(/[/\\]+/).filter((part) => part.length > 0);
  if (segments.length === 0) {
    return "";
  }

  let lastSegment = segments[segments.length - 1];
  if (ENCODED_PATH_SEPARATOR.test(lastSegment)) {
    return "";
  }
  if (EXTERNAL_OR_NON_MANAGED_SCHEME_PATTERN.test(trimmed)) {
    try {
      lastSegment = decodeURIComponent(lastSegment);
    } catch {
      // 非法百分号编码按原样继续脱敏处理。
    }
  }

  const cleaned = lastSegment.replace(CONTROL_CHAR_PATTERN, "").trim();
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.includes("/") ||
    cleaned.includes("\\") ||
    /^[a-zA-Z]:$/.test(cleaned)
  ) {
    return "";
  }

  return cleaned;
}

/**
 * 工作台只接收批次和文件名两段。先核对解码后的层级，最终磁盘边界由主进程复核。
 * @throws {never} 损坏的编码会禁用拖出。
 */
function isGenerationSource(source: string): boolean {
  if (!source.startsWith(GENERATION_PREFIX)) {
    return false;
  }

  const payload = source.slice(GENERATION_PREFIX.length);
  try {
    const decoded = decodeURIComponent(payload);
    return (
      GENERATION_PATH_PATTERN.test(payload) &&
      GENERATION_PATH_PATTERN.test(decoded) &&
      !decoded.includes("..") &&
      !decoded.startsWith("./") &&
      !decoded.includes(":") &&
      !CONTROL_CHAR_PATTERN.test(decoded)
    );
  } catch {
    return false;
  }
}

/**
 * 暂存令牌只由桌面桥提供，未暂存的结果必须能解析为本地预览来源。
 * @throws {never} 无法识别的来源不提供拖出目标。
 */
function generatedDragTarget(source: string, stagedToken?: string) {
  if (stagedToken && STAGED_TOKEN_PATTERN.test(stagedToken)) {
    return stagedToken;
  }
  if (isGenerationSource(source)) {
    return source;
  }
  if (isManagedLocalImageSource(source)) {
    return resolveLocalImageSrc(source);
  }
  return undefined;
}

/**
 * 生图结果只有在本地已落盘或收到了暂存令牌时才能拖出，远程地址和数据本身只用于预览。
 * @throws {never} 不具备桌面桥、预览失败或尚未就绪时禁拖。
 */
export function getGeneratedImageDragProps(
  source: string,
  failed: boolean,
  stagedToken?: string,
) {
  let target: string | undefined;
  if (
    !failed &&
    !isWebRuntime() &&
    typeof window !== "undefined" &&
    typeof window.electron?.startImageDrag === "function"
  ) {
    target = generatedDragTarget(source, stagedToken);
  }

  return {
    draggable: Boolean(target),
    /**
     * 接管浏览器默认拖出，避免将预览链接而非文件交给接收端。
     * @throws {Error} 桌面桥已销毁时由事件宿主处理。
     */
    onDragStart(event: DragEvent<HTMLImageElement>) {
      if (!target) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      window.electron?.startImageDrag?.(target);
    },
  };
}
