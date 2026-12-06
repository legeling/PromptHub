import crypto from "node:crypto";
import {
  MARKET_DEFAULTS,
  type MarketMirrorMode,
} from "@prompthub/shared/types";
import {
  assertSafeMarketUrl,
  assertValidSha256Hex,
  stripSensitiveHeaders,
} from "@prompthub/shared/utils/market-security";

const HTTP_STATUS_OK_MIN = 200;
const HTTP_STATUS_OK_MAX = 299;

export interface MarketHttpResponse {
  ok: boolean;
  status: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export type MarketFetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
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
    throw new Error(
      `SHA-256 mismatch for ${label}: expected ${normalizedExpected}, got ${actual}`,
    );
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
 * 执行带超时、体积上限与敏感头剥离保护的单次 HTTP GET 请求。
 *
 * @param {string} rawUrl 目标 URL
 * @param {boolean} isMirror 是否为镜像或边缘源（为真时强制剥离全部敏感 Header）
 * @param {Record<string, string> | undefined} headers 原始请求头
 * @param {number} timeoutMs 单次请求超时毫秒数
 * @param {number | undefined} maxBytes 允许的最大响应字节数
 * @param {MarketFetchFn} fetchFn HTTP 请求函数
 * @returns {Promise<MarketRaceFetchResult>} 拉取到的字节流与来源元数据
 * @throws {Error} 当 URL 非法、请求超时、状态码非 2xx 或超过体积上限时抛出异常
 */
async function fetchSingleSource(
  rawUrl: string,
  isMirror: boolean,
  headers: Record<string, string> | undefined,
  timeoutMs: number,
  maxBytes: number | undefined,
  fetchFn: MarketFetchFn,
): Promise<MarketRaceFetchResult> {
  const safeUrl = assertSafeMarketUrl(rawUrl, {
    allowDataImage: false,
  });

  // 发往任何静态镜像或边缘节点的请求必须强制剥离 Authorization / Token / Cookie 等凭据头。
  let safeHeaders: Record<string, string> = {};
  if (isMirror) {
    safeHeaders = stripSensitiveHeaders(headers);
  } else if (headers) {
    safeHeaders = {
      ...headers,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchFn(safeUrl, {
      method: "GET",
      headers: safeHeaders,
      signal: controller.signal,
    });

    if (
      !response.ok ||
      response.status < HTTP_STATUS_OK_MIN ||
      response.status > HTTP_STATUS_OK_MAX
    ) {
      throw new Error(`HTTP ${response.status} from ${safeUrl}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
      throw new Error(
        `Response size ${buffer.byteLength} exceeds max allowed ${maxBytes} bytes for ${safeUrl}`,
      );
    }

    let sourceLayer: "official" | "mirror" = "official";
    if (isMirror) {
      sourceLayer = "mirror";
    }

    return {
      buffer,
      sourceLayer,
      mirrorUsed: isMirror,
      resolvedUrl: safeUrl,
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
