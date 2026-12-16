import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CACHE_FILE_EXTENSION = ".json";
const TEMP_FILE_SUFFIX = ".tmp";
const CACHE_SCHEMA_VERSION = 1;

export interface MarketCacheEnvelope<TData> {
  schemaVersion: number;
  fetchedAtMs: number;
  fetchedAt: string;
  sourceLayer: "official" | "mirror";
  mirrorUsed: boolean;
  data: TData;
}

export interface MarketDiskCacheReadResult<TData> {
  envelope: MarketCacheEnvelope<TData>;
  isFresh: boolean;
}

export interface SingleFlightRunner {
  run: <TValue>(key: string, task: () => Promise<TValue>) => Promise<TValue>;
  getInFlightCount: () => number;
}

/**
 * 将缓存键映射为确定性、防路径穿越的哈希文件名。
 *
 * @param {string} cacheDir 磁盘缓存目录
 * @param {string} cacheKey 逻辑缓存键
 * @returns {string} 位于 `cacheDir` 内的绝对缓存文件路径
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveCacheFilePath(cacheDir: string, cacheKey: string): string {
  const hash = crypto.createHash("sha256").update(cacheKey).digest("hex");
  return path.join(cacheDir, `${hash}${CACHE_FILE_EXTENSION}`);
}

/**
 * 读取磁盘 SWR 缓存并根据 TTL 判断是否仍在新鲜窗口内。
 *
 * 当缓存文件不存在、JSON 损坏或 schema 版本不匹配时安全返回 `null`，不阻塞主流程。
 *
 * @param {string} cacheDir 磁盘缓存目录
 * @param {string} cacheKey 逻辑缓存键
 * @param {number} ttlMs 新鲜有效时长（毫秒）
 * @param {number} nowMs 当前时间戳（毫秒）
 * @returns {MarketDiskCacheReadResult<TData> | null} 命中缓存及新鲜状态，未命中返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function readMarketDiskCache<TData>(
  cacheDir: string,
  cacheKey: string,
  ttlMs: number,
  nowMs: number,
  validateData?: (raw: unknown) => TData,
): MarketDiskCacheReadResult<TData> | null {
  const filePath = resolveCacheFilePath(cacheDir, cacheKey);
  if (!fs.existsSync(filePath)) {
    return null;
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Partial<MarketCacheEnvelope<unknown>>;
  if (
    record.schemaVersion !== CACHE_SCHEMA_VERSION ||
    typeof record.fetchedAtMs !== "number" ||
    !Number.isFinite(record.fetchedAtMs) ||
    typeof record.fetchedAt !== "string" ||
    (record.sourceLayer !== "official" && record.sourceLayer !== "mirror") ||
    typeof record.mirrorUsed !== "boolean" ||
    record.data === undefined ||
    record.data === null ||
    typeof record.data !== "object"
  ) {
    return null;
  }

  let validatedData: TData;
  if (validateData !== undefined) {
    try {
      validatedData = validateData(record.data);
    } catch {
      return null;
    }
  } else {
    validatedData = record.data as TData;
  }

  const ageMs = nowMs - record.fetchedAtMs;
  const isFresh = ageMs >= 0 && ageMs < ttlMs;

  return {
    envelope: {
      schemaVersion: CACHE_SCHEMA_VERSION,
      fetchedAtMs: record.fetchedAtMs,
      fetchedAt: record.fetchedAt,
      sourceLayer: record.sourceLayer,
      mirrorUsed: record.mirrorUsed,
      data: validatedData,
    },
    isFresh,
  };
}

/**
 * 以临时文件原子重命名方式写入磁盘 SWR 缓存，避免进程异常中断留下半截 JSON。
 *
 * @param {string} cacheDir 磁盘缓存目录
 * @param {string} cacheKey 逻辑缓存键
 * @param {Omit<MarketCacheEnvelope<TData>, "schemaVersion">} payload 待缓存的数据封装
 * @returns {void}
 * @throws {Error} 当目录创建或文件原子重命名失败时抛出异常
 */
export function writeMarketDiskCache<TData>(
  cacheDir: string,
  cacheKey: string,
  payload: Omit<MarketCacheEnvelope<TData>, "schemaVersion">,
): void {
  fs.mkdirSync(cacheDir, {
    recursive: true,
  });

  const targetPath = resolveCacheFilePath(cacheDir, cacheKey);
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}${TEMP_FILE_SUFFIX}`;
  const document: MarketCacheEnvelope<TData> = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    fetchedAtMs: payload.fetchedAtMs,
    fetchedAt: payload.fetchedAt,
    sourceLayer: payload.sourceLayer,
    mirrorUsed: payload.mirrorUsed,
    data: payload.data,
  };

  fs.writeFileSync(tempPath, JSON.stringify(document, null, 2), "utf8");
  fs.renameSync(tempPath, targetPath);
}

/**
 * 原子写入字节数据到目标文件路径（临时文件写入后重命名），避免半写脏文件。
 *
 * @param {string} targetPath 最终落盘路径
 * @param {Buffer | string} payload 待写入字节或 UTF-8 文本
 * @returns {void}
 * @throws {Error} 当目录创建或文件系统写入失败时抛出错误
 */
export function writeFileAtomically(
  targetPath: string,
  payload: Buffer | string,
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, {
    recursive: true,
  });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}${TEMP_FILE_SUFFIX}`;

  try {
    fs.writeFileSync(tempPath, payload);
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw error;
  }
}

/**
 * 将已校验通过的媒体字节写入本次安装专属临时文件，便于全量校验通过后再统一原子落盘。
 *
 * @param {string} targetDir 目标图片或视频目录
 * @param {string} finalFileName 目标落盘文件名
 * @param {Buffer} payload 已通过 SHA-256 校验的字节内容
 * @returns {{ tempPath: string; finalPath: string }} 本次暂存文件与最终目标路径记录
 * @throws {Error} 当目录创建或临时文件写入失败时抛出错误
 */
export function stageVerifiedMediaTempFile(
  targetDir: string,
  finalFileName: string,
  payload: Buffer,
): { tempPath: string; finalPath: string } {
  fs.mkdirSync(targetDir, {
    recursive: true,
  });
  const finalPath = path.join(targetDir, finalFileName);
  const tempPath = path.join(
    targetDir,
    `.${finalFileName}.${process.pid}.${crypto.randomUUID()}${TEMP_FILE_SUFFIX}`,
  );
  fs.writeFileSync(tempPath, payload);
  return {
    tempPath,
    finalPath,
  };
}

/**
 * 创建进程内单飞去重器（single-flight），合并同一缓存键的并发在途请求。
 *
 * 防止页面切换、窗口失焦回焦或多组件同时挂载时对同一远端清单发起重复网络请求。
 *
 * @returns {SingleFlightRunner} 单飞去重执行器
 * @throws {Error} 被执行的任务失败时将错误透传给共享该请求的全部调用方
 */
export function createSingleFlightRunner(): SingleFlightRunner {
  const inFlightMap = new Map<string, Promise<unknown>>();

  return {
    run: <TValue>(key: string, task: () => Promise<TValue>): Promise<TValue> => {
      const existing = inFlightMap.get(key);
      if (existing !== undefined) {
        return existing as Promise<TValue>;
      }

      const promise = Promise.resolve()
        .then(() => task())
        .finally(() => {
          inFlightMap.delete(key);
        });

      inFlightMap.set(key, promise);
      return promise;
    },
    getInFlightCount: () => {
      return inFlightMap.size;
    },
  };
}
