import crypto from "node:crypto";
import {
  MARKET_DEFAULTS,
  type MarketMirrorMode,
} from "@prompthub/shared/types";
import {
  assertSafeMarketUrl,
  assertSafeRedirectTargetUrl,
  assertValidSha256Hex,
  buildPublicMarketHeaders,
} from "@prompthub/shared/utils/market-security";

const HTTP_STATUS_OK_MIN = 200;
const HTTP_STATUS_OK_MAX = 299;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** SHA-256 完整性校验失败的结构化错误码（供前端展示红条与重试按钮）。 */
export const MARKET_SHA256_MISMATCH_CODE = "MARKET_SHA256_MISMATCH";

/**
 * 将资源标签脱敏为安全短名称（去除路径分隔符与潜在目录前缀），避免向前端透出本地路径。
 *
 * @param {string} rawLabel 原始资源标签
 * @returns {string} 脱敏后的安全资源标识
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeIntegrityAssetName(rawLabel: string): string {
  const normalized = rawLabel.replace(/\\/g, "/").trim();
  const segments = normalized.split("/").filter((part) => part.length > 0);
  if (segments.length === 0) {
    return "market-asset";
  }

  return segments[segments.length - 1];
}

/**
 * 市场静态资源 SHA-256 完整性校验失败的结构化错误。
 */
export class MarketIntegrityError extends Error {
  readonly code = MARKET_SHA256_MISMATCH_CODE;
  readonly assetName: string;

  /**
   * 构造带结构化错误码与脱敏资源名的校验异常。
   *
   * @param {string} assetLabel 原始资源标识
   * @param {string} expectedSha256 期望摘要
   * @param {string} actualSha256 实际计算摘要
   */
  constructor(
    assetLabel: string,
    expectedSha256: string,
    actualSha256: string,
  ) {
    const safeAssetName = sanitizeIntegrityAssetName(assetLabel);
    super(
      `SHA-256 mismatch for ${safeAssetName}: expected ${expectedSha256}, got ${actualSha256}`,
    );
    this.name = "MarketIntegrityError";
    this.assetName = safeAssetName;
  }
}

export interface MarketHttpHeaders {
  get: (name: string) => string | null;
}

export interface MarketHttpResponse {
  ok: boolean;
  status: number;
  headers?: MarketHttpHeaders;
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export type MarketFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  },
) => Promise<MarketHttpResponse>;

export interface MarketRaceRequestOptions {
  officialUrl: string;
  mirrorUrls?: string[];
  mirrorMode: MarketMirrorMode;
  headers?: Record<string, string>;
  graceMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetchFn?: MarketFetchFn;
}

export interface MarketRaceFetchResult {
  buffer: Buffer;
  sourceLayer: "official" | "mirror";
  mirrorUsed: boolean;
  resolvedUrl: string;
}

export interface VerifiedAssetDownloadOptions extends MarketRaceRequestOptions {
  expectedSha256: string;
  assetLabel: string;
}

/**
 * 计算字节缓冲区的 SHA-256 十六进制小写摘要。
 *
 * @param {Buffer | Uint8Array} data 原始字节数据
 * @returns {string} 64 位小写十六进制 SHA-256 字符串
 * @throws {Error} 本函数不主动抛出异常
 */
export function computeSha256Hex(data: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * 强校验下载或读取字节流的 SHA-256 完整性，不匹配立即抛出异常禁止落盘。
 *
 * @param {Buffer | Uint8Array} data 待校验字节内容
 * @param {string} expectedSha256 期望的 64 位十六进制 SHA-256 摘要
 * @param {string} label 用于报错上下文的资源名称
 * @returns {string} 实际计算得到的 SHA-256 摘要
 * @throws {Error} 当期望摘要格式非法或实际计算摘要不匹配时抛出异常
 */
export function assertSha256Match(
  data: Buffer | Uint8Array,
  expectedSha256: string,
  label: string,
): string {
  const normalizedExpected = assertValidSha256Hex(expectedSha256, label);
  const actual = computeSha256Hex(data);
  if (actual !== normalizedExpected) {
    throw new MarketIntegrityError(label, normalizedExpected, actual);
  }

  return actual;
}

/**
 * 将未知错误转换为 Error 实例。
 *
 * @param {unknown} error 捕获到的未知错误
 * @returns {Error} 标准化 Error 实例
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}

/**
 * 以流式分块方式读取 HTTP 响应体并在超出 `maxBytes` 时立即取消流，避免大文件先全量缓冲进内存。
 *
 * @param {MarketHttpResponse} response HTTP 响应对象
 * @param {number | undefined} maxBytes 允许的最大字节上限
 * @param {string} resolvedUrl 当前请求 URL（用于报错上下文）
 * @returns {Promise<Buffer>} 体积合规的完整字节缓冲
 * @throws {Error} 当 `Content-Length` 或流式累计字节数超过 `maxBytes` 时立即中止并抛出异常
 */
async function readResponseBufferWithLimit(
  response: MarketHttpResponse,
  maxBytes: number | undefined,
  resolvedUrl: string,
): Promise<Buffer> {
  if (maxBytes !== undefined && response.headers !== undefined) {
    const rawLength = response.headers.get("content-length");
    if (rawLength !== null) {
      const parsedLength = Number.parseInt(rawLength, 10);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        if (response.body !== undefined && response.body !== null) {
          try {
            await response.body.cancel();
          } catch {
            // 忽略取消流时的二次异常
          }
        }
        throw new Error(
          `Response size ${parsedLength} exceeds max allowed ${maxBytes} bytes for ${resolvedUrl}`,
        );
      }
    }
  }

  const stream = response.body;
  if (stream !== undefined && stream !== null && typeof stream.getReader === "function") {
    const reader = stream.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const step = await reader.read();
        if (step.done) {
          break;
        }

        const chunk = Buffer.from(
          step.value.buffer,
          step.value.byteOffset,
          step.value.byteLength,
        );
        totalBytes += chunk.byteLength;

        if (maxBytes !== undefined && totalBytes > maxBytes) {
          try {
            await reader.cancel("Response exceeded maxBytes limit");
          } catch {
            // 忽略取消流时的二次异常
          }
          throw new Error(
            `Response size ${totalBytes} exceeds max allowed ${maxBytes} bytes for ${resolvedUrl}`,
          );
        }

        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }

    return Buffer.concat(chunks, totalBytes);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
    throw new Error(
      `Response size ${buffer.byteLength} exceeds max allowed ${maxBytes} bytes for ${resolvedUrl}`,
    );
  }

  return buffer;
}

/**
 * 执行带超时、最小白名单请求头、手动逐跳安全重定向与流式限体积保护的单次 HTTP GET 请求。
 *
 * @param {string} rawUrl 目标 URL
 * @param {boolean} isMirror 是否为镜像或边缘源
 * @param {Record<string, string> | undefined} headers 调用方可选传入头（仅保留白名单公共头）
 * @param {number} timeoutMs 单次请求超时毫秒数
 * @param {number | undefined} maxBytes 允许的最大响应字节数
 * @param {MarketFetchFn} fetchFn HTTP 请求函数
 * @returns {Promise<MarketRaceFetchResult>} 拉取到的字节流与来源元数据
 * @throws {Error} 当 URL 非法、重定向不安全/超限、请求超时、状态码非 2xx 或超过体积上限时抛出异常
 */
async function fetchSingleSource(
  rawUrl: string,
  isMirror: boolean,
  headers: Record<string, string> | undefined,
  timeoutMs: number,
  maxBytes: number | undefined,
  fetchFn: MarketFetchFn,
): Promise<MarketRaceFetchResult> {
  let currentUrl = assertSafeMarketUrl(rawUrl, {
    allowDataImage: false,
  });

  // 所有公开市场静态请求（含官方与镜像）统一只发最小白名单头，不透传调用方任意头或凭据。
  const safeHeaders = buildPublicMarketHeaders(headers);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    let response: MarketHttpResponse | null = null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      response = await fetchFn(currentUrl, {
        method: "GET",
        headers: safeHeaders,
        redirect: "manual",
        signal: controller.signal,
      });

      if (!REDIRECT_STATUS_CODES.has(response.status)) {
        break;
      }

      if (response.body !== undefined && response.body !== null) {
        try {
          await response.body.cancel();
        } catch {
          // 忽略重定向响应体取消异常
        }
      }

      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error(
          `Too many redirects (max ${MAX_REDIRECT_HOPS}) for ${currentUrl}`,
        );
      }

      const locationHeader = response.headers?.get("location") ?? null;
      if (locationHeader === null || locationHeader.trim().length === 0) {
        throw new Error(
          `Redirect response ${response.status} missing Location header for ${currentUrl}`,
        );
      }

      const nextAbsoluteUrl = new URL(locationHeader, currentUrl).toString();
      currentUrl = assertSafeRedirectTargetUrl(nextAbsoluteUrl);
    }

    if (
      response === null ||
      !response.ok ||
      response.status < HTTP_STATUS_OK_MIN ||
      response.status > HTTP_STATUS_OK_MAX
    ) {
      let statusText = "unknown";
      if (response !== null) {
        statusText = String(response.status);
      }
      throw new Error(`HTTP ${statusText} from ${currentUrl}`);
    }

    const buffer = await readResponseBufferWithLimit(
      response,
      maxBytes,
      currentUrl,
    );

    let sourceLayer: "official" | "mirror" = "official";
    if (isMirror) {
      sourceLayer = "mirror";
    }

    return {
      buffer,
      sourceLayer,
      mirrorUsed: isMirror,
      resolvedUrl: currentUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 依次尝试可信镜像列表，返回首个成功的镜像响应。
 *
 * @param {string[]} mirrorUrls 可信静态镜像 URL 列表
 * @param {Record<string, string> | undefined} headers 原始请求头（发往镜像前将被强制剥离凭据）
 * @param {number} timeoutMs 单次请求超时毫秒数
 * @param {number | undefined} maxBytes 最大响应字节数
 * @param {MarketFetchFn} fetchFn HTTP 请求函数
 * @returns {Promise<MarketRaceFetchResult>} 首个成功的镜像结果
 * @throws {Error} 当所有镜像均不可用时抛出异常
 */
async function fetchFirstAvailableMirror(
  mirrorUrls: string[],
  headers: Record<string, string> | undefined,
  timeoutMs: number,
  maxBytes: number | undefined,
  fetchFn: MarketFetchFn,
): Promise<MarketRaceFetchResult> {
  const failures: string[] = [];

  for (const mirrorUrl of mirrorUrls) {
    try {
      return await fetchSingleSource(
        mirrorUrl,
        true,
        headers,
        timeoutMs,
        maxBytes,
        fetchFn,
      );
    } catch (error) {
      failures.push(normalizeError(error).message);
    }
  }

  throw new Error(`All market mirrors failed: ${failures.join("; ")}`);
}

/**
 * 解析默认全局 fetch 适配器。
 *
 * @returns {MarketFetchFn} 包装后的标准 Fetch 函数
 * @throws {Error} 本函数不主动抛出异常
 */
function defaultFetchFn(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  },
): Promise<MarketHttpResponse> {
  return fetch(url, init);
}

/**
 * 执行官方源与可信静态镜像的 5 秒宽限竞速拉取，并强制剥离镜像请求的敏感凭据头。
 *
 * - `official` 模式：仅请求官方源；
 * - `mirror` 模式：优先走可信镜像列表，全部失败时回退官方源；
 * - `auto` 模式：并发发起官方与镜像请求；官方先到直接返回官方；镜像先到则最多等待官方 `graceMs`（默认 5 秒），
 *   超时或官方失败立刻采用镜像，兼顾官方新鲜度与国内直连速度。
 *
 * @param {MarketRaceRequestOptions} options 竞速拉取配置
 * @returns {Promise<MarketRaceFetchResult>} 最终胜出的字节流与来源标识
 * @throws {Error} 当所有候选源均请求失败或校验不通过时抛出异常
 */
export async function fetchWithMirrorRace(
  options: MarketRaceRequestOptions,
): Promise<MarketRaceFetchResult> {
  const fetchFn = options.fetchFn ?? defaultFetchFn;
  const timeoutMs = options.timeoutMs ?? MARKET_DEFAULTS.REQUEST_TIMEOUT_MS;
  const graceMs = options.graceMs ?? MARKET_DEFAULTS.OFFICIAL_GRACE_MS;
  const mirrorUrls = options.mirrorUrls ?? [];

  if (options.mirrorMode === "official" || mirrorUrls.length === 0) {
    return fetchSingleSource(
      options.officialUrl,
      false,
      options.headers,
      timeoutMs,
      options.maxBytes,
      fetchFn,
    );
  }

  if (options.mirrorMode === "mirror") {
    try {
      return await fetchFirstAvailableMirror(
        mirrorUrls,
        options.headers,
        timeoutMs,
        options.maxBytes,
        fetchFn,
      );
    } catch (mirrorError) {
      try {
        return await fetchSingleSource(
          options.officialUrl,
          false,
          options.headers,
          timeoutMs,
          options.maxBytes,
          fetchFn,
        );
      } catch (officialError) {
        throw new Error(
          `Mirror and official fallback both failed: ${normalizeError(mirrorError).message}; ${normalizeError(officialError).message}`,
        );
      }
    }
  }

  return new Promise<MarketRaceFetchResult>((resolve, reject) => {
    let settled = false;
    let officialFinished = false;
    let mirrorFinished = false;
    let mirrorResult: MarketRaceFetchResult | null = null;
    let officialError: Error | null = null;
    let mirrorError: Error | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimer = () => {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    const finishWithResult = (result: MarketRaceFetchResult) => {
      if (settled) {
        return;
      }

      settled = true;
      cleanupTimer();
      resolve(result);
    };

    const finishWithFailureIfExhausted = () => {
      if (settled) {
        return;
      }

      if (officialFinished && mirrorFinished) {
        settled = true;
        cleanupTimer();
        const officialMsg = officialError?.message ?? "unknown official error";
        const mirrorMsg = mirrorError?.message ?? "unknown mirror error";
        reject(
          new Error(
            `All market sources failed (official: ${officialMsg}; mirror: ${mirrorMsg})`,
          ),
        );
      }
    };

    void fetchSingleSource(
      options.officialUrl,
      false,
      options.headers,
      timeoutMs,
      options.maxBytes,
      fetchFn,
    )
      .then((result) => {
        officialFinished = true;
        finishWithResult(result);
      })
      .catch((error: unknown) => {
        officialFinished = true;
        officialError = normalizeError(error);
        if (mirrorResult !== null) {
          finishWithResult(mirrorResult);
          return;
        }

        finishWithFailureIfExhausted();
      });

    void fetchFirstAvailableMirror(
      mirrorUrls,
      options.headers,
      timeoutMs,
      options.maxBytes,
      fetchFn,
    )
      .then((result) => {
        mirrorFinished = true;
        mirrorResult = result;

        if (settled) {
          return;
        }

        if (officialFinished) {
          finishWithResult(result);
          return;
        }

        graceTimer = setTimeout(() => {
          if (mirrorResult !== null) {
            finishWithResult(mirrorResult);
          }
        }, graceMs);
      })
      .catch((error: unknown) => {
        mirrorFinished = true;
        mirrorError = normalizeError(error);
        finishWithFailureIfExhausted();
      });
  });
}

/**
 * 下载远端静态资产并强制执行体积限制与 SHA-256 校验，确保损坏或被篡改内容永不落盘。
 *
 * @param {VerifiedAssetDownloadOptions} options 下载源、体积上限与期望 SHA-256
 * @returns {Promise<MarketRaceFetchResult>} 校验通过后的字节缓冲区与来源信息
 * @throws {Error} 当下载失败、体积超限或 SHA-256 不匹配时抛出异常
 */
export async function downloadVerifiedAsset(
  options: VerifiedAssetDownloadOptions,
): Promise<MarketRaceFetchResult> {
  const downloaded = await fetchWithMirrorRace(options);
  assertSha256Match(
    downloaded.buffer,
    options.expectedSha256,
    options.assetLabel,
  );
  return downloaded;
}
