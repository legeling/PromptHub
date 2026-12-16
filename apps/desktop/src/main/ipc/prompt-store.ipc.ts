import { ipcMain } from "electron";

import {
  createCommunityShareLocalStore,
  createPromptStoreService,
  type MarketFetchFn,
  type PromptStoreService,
} from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  MarketMirrorPreferences,
  MarketUpstreamQuery,
  PromptStoreInstallRequest,
  PromptStoreListQuery,
} from "@prompthub/shared/types";

import type { PromptDB } from "../database/prompt";
import { fetchWithNetworkProxy } from "../services/network-proxy";

const VALID_PROMPT_TYPE_FILTERS = new Set(["all", "text", "image", "video"]);
const VALID_TRUST_FILTERS = new Set([
  "all",
  "curated",
  "upstream",
  "unreviewed",
]);
const VALID_DOMAIN_FILTERS = new Set([
  "all",
  "prompt",
  "skill",
  "mcp",
  "plugin",
]);

/**
 * 校验并规范化来自渲染进程的 Prompt 商店查询参数。
 *
 * @param rawQuery - 原始 IPC 入参
 * @returns 合法的 `PromptStoreListQuery`
 * @throws {Error} 当字段类型或枚举值非法时抛出错误
 */
function parseListQuery(rawQuery: unknown): PromptStoreListQuery {
  if (rawQuery === undefined || rawQuery === null) {
    return {};
  }

  if (typeof rawQuery !== "object") {
    throw new Error("Prompt store list query must be an object");
  }

  const input = rawQuery as Record<string, unknown>;
  const result: PromptStoreListQuery = {};

  if (input.promptType !== undefined) {
    if (
      typeof input.promptType !== "string" ||
      !VALID_PROMPT_TYPE_FILTERS.has(input.promptType)
    ) {
      throw new Error(`Invalid promptType filter: ${String(input.promptType)}`);
    }
    result.promptType = input.promptType as PromptStoreListQuery["promptType"];
  }

  if (input.trust !== undefined) {
    if (
      typeof input.trust !== "string" ||
      !VALID_TRUST_FILTERS.has(input.trust)
    ) {
      throw new Error(`Invalid trust filter: ${String(input.trust)}`);
    }
    result.trust = input.trust as PromptStoreListQuery["trust"];
  }

  if (input.tag !== undefined) {
    if (typeof input.tag !== "string") {
      throw new Error("tag filter must be a string");
    }
    result.tag = input.tag;
  }

  if (input.query !== undefined) {
    if (typeof input.query !== "string") {
      throw new Error("query filter must be a string");
    }
    result.query = input.query;
  }

  if (input.forceRefresh !== undefined) {
    if (typeof input.forceRefresh !== "boolean") {
      throw new Error("forceRefresh must be a boolean");
    }
    result.forceRefresh = input.forceRefresh;
  }

  return result;
}

/**
 * 校验并规范化来自渲染进程的商店收藏入库请求。
 *
 * @param rawRequest - 原始 IPC 入参
 * @returns 合法的 `PromptStoreInstallRequest`
 * @throws {Error} 当 `id` 缺失或可选字段类型非法时抛出错误
 */
function parseInstallRequest(rawRequest: unknown): PromptStoreInstallRequest {
  if (typeof rawRequest !== "object" || rawRequest === null) {
    throw new Error("Prompt store install request must be an object");
  }

  const input = rawRequest as Record<string, unknown>;
  if (typeof input.id !== "string" || input.id.trim().length === 0) {
    throw new Error("Prompt store install requires a non-empty string id");
  }

  const request: PromptStoreInstallRequest = {
    id: input.id.trim(),
  };

  if (input.locale !== undefined) {
    if (input.locale !== "zh" && input.locale !== "en") {
      throw new Error(`Invalid locale: ${String(input.locale)}`);
    }
    request.locale = input.locale;
  }

  const rawFolderId = input.folderId;
  if (rawFolderId !== undefined) {
    if (rawFolderId === null) {
      request.folderId = null;
    } else if (typeof rawFolderId === "string") {
      request.folderId = rawFolderId;
    } else {
      throw new Error("folderId must be a string or null");
    }
  }

  return request;
}

/**
 * 校验并规范化来自渲染进程的四合一上游聚合市场查询参数。
 *
 * @param rawQuery - 原始 IPC 入参
 * @returns 合法的 `MarketUpstreamQuery`
 * @throws {Error} 当字段类型或枚举值非法时抛出错误
 */
function parseUpstreamQuery(rawQuery: unknown): MarketUpstreamQuery {
  if (rawQuery === undefined || rawQuery === null) {
    return {};
  }

  if (typeof rawQuery !== "object") {
    throw new Error("Market upstream query must be an object");
  }

  const input = rawQuery as Record<string, unknown>;
  const result: MarketUpstreamQuery = {};

  if (input.domain !== undefined) {
    if (
      typeof input.domain !== "string" ||
      !VALID_DOMAIN_FILTERS.has(input.domain)
    ) {
      throw new Error(`Invalid domain filter: ${String(input.domain)}`);
    }
    result.domain = input.domain as MarketUpstreamQuery["domain"];
  }

  if (input.trust !== undefined) {
    if (
      typeof input.trust !== "string" ||
      !VALID_TRUST_FILTERS.has(input.trust)
    ) {
      throw new Error(`Invalid trust filter: ${String(input.trust)}`);
    }
    result.trust = input.trust as MarketUpstreamQuery["trust"];
  }

  if (input.query !== undefined) {
    if (typeof input.query !== "string") {
      throw new Error("query filter must be a string");
    }
    result.query = input.query;
  }

  if (input.forceRefresh !== undefined) {
    if (typeof input.forceRefresh !== "boolean") {
      throw new Error("forceRefresh must be a boolean");
    }
    result.forceRefresh = input.forceRefresh;
  }

  return result;
}

/**
 * 校验并规范化市场镜像偏好更新入参。
 *
 * @param rawPatch - 原始 IPC 入参
 * @returns 合法的偏好增量对象
 * @throws {Error} 当入参非对象时抛出错误
 */
function parsePreferencesPatch(
  rawPatch: unknown,
): Partial<MarketMirrorPreferences> {
  if (typeof rawPatch !== "object" || rawPatch === null) {
    throw new Error("Market preferences patch must be an object");
  }

  return rawPatch as Partial<MarketMirrorPreferences>;
}

/**
 * 将桌面端统一代理网络栈适配为 `MarketFetchFn`，确保 Prompt 商店请求遵循系统/应用代理配置，
 * 并完整透传安全重定向策略与超时取消信号。
 *
 * @param {string} url 请求目标地址
 * @param {Parameters<MarketFetchFn>[1]} init 请求方法、请求头、重定向模式与中止信号
 * @returns {ReturnType<MarketFetchFn>} 经由代理网络栈返回的 HTTP 响应
 * @throws {Error} 当底层网络连接失败、被中止或代理不可达时抛出异常
 */
const fetchMarketWithNetworkProxy: MarketFetchFn = async (url, init) => {
  return fetchWithNetworkProxy(url, {
    method: init.method,
    headers: init.headers,
    redirect: init.redirect,
    signal: init.signal,
  });
};

/**
 * 注册零后端 Prompt Store 与四合一市场偏好/上游聚合 IPC 处理器。
 *
 * @param promptDb - Desktop 主进程 SQLite PromptDB 实例
 * @param serviceOverride - 可选注入的服务实例（仅单测覆写使用）
 * @throws {Error} 当 Electron IPC 重复注册或服务内部校验失败时抛出错误
 */
export function registerPromptStoreIPC(
  promptDb: PromptDB,
  serviceOverride?: PromptStoreService,
): void {
  const communityLocalStore = createCommunityShareLocalStore();
  let service: PromptStoreService;
  if (serviceOverride !== undefined) {
    service = serviceOverride;
  } else {
    service = createPromptStoreService({
      promptDb,
      fetchFn: fetchMarketWithNetworkProxy,
      resolveCommunityDeviceHash: () =>
        communityLocalStore.getOrCreateDeviceHash(),
      onCommunityPromptInstalled: ({ shareId, assetId, importedVersion }) => {
        communityLocalStore.upsertImportedSource({
          shareId,
          kind: "prompt",
          assetId,
          importedVersion,
          importedAt: new Date().toISOString(),
        });
      },
    });
  }

  ipcMain.handle(IPC_CHANNELS.PROMPT_STORE_LIST, async (_event, rawQuery) => {
    const query = parseListQuery(rawQuery);
    return service.list(query);
  });

  ipcMain.handle(
    IPC_CHANNELS.PROMPT_STORE_GET_DETAIL,
    async (_event, rawId: unknown) => {
      if (typeof rawId !== "string" || rawId.trim().length === 0) {
        throw new Error("Prompt store id must be a non-empty string");
      }
      return service.getDetail(rawId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.PROMPT_STORE_INSTALL,
    async (_event, rawRequest: unknown) => {
      const request = parseInstallRequest(rawRequest);
      return service.install(request);
    },
  );

  ipcMain.handle(IPC_CHANNELS.PROMPT_STORE_LIST_INSTALLED_IDS, async () => {
    return service.listInstalledIds();
  });

  ipcMain.handle(IPC_CHANNELS.MARKET_PREFERENCES_GET, async () => {
    return service.getPreferences();
  });

  ipcMain.handle(
    IPC_CHANNELS.MARKET_PREFERENCES_SET,
    async (_event, rawPatch: unknown) => {
      const patch = parsePreferencesPatch(rawPatch);
      return service.setPreferences(patch);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.MARKET_UPSTREAM_LIST,
    async (_event, rawQuery: unknown) => {
      const query = parseUpstreamQuery(rawQuery);
      return service.listUpstream(query);
    },
  );
}
