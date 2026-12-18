import { useEffect, useRef, useState } from "react";
import type { PromptSummary } from "@prompthub/shared/types";

export const FULLTEXT_SEARCH_DEBOUNCE_MS = 150;

type PromptSearchIdsFn = (keyword: string) => Promise<string[]>;

interface FullTextSearchMatchState {
  query: string;
  prompts: PromptSummary[];
  ids: ReadonlySet<string> | undefined;
}

export interface PromptFullTextSearchState {
  matchedIds: ReadonlySet<string> | undefined;
  isPending: boolean;
}

const inFlightRequestsByApi = new WeakMap<
  PromptSearchIdsFn,
  WeakMap<PromptSummary[], Map<string, Promise<string[]>>>
>();

/**
 * 安全读取宿主桥接暴露的 `window.api.prompt.searchIds`。
 *
 * 兼容旧单测或最小化 mock 未提供 `searchIds` 的环境，缺失时返回 `undefined`
 * 使渲染层自然回退到本地标题/描述/标签即时筛选。
 *
 * @returns 可用的 `searchIds` 异步函数；若宿主未提供则返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function getPromptSearchIdsApi(): PromptSearchIdsFn | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  const candidate = window.api?.prompt?.searchIds;
  if (typeof candidate !== "function") {
    return undefined;
  }

  return candidate;
}

/**
 * 在同一 `prompts` 快照与同一 `searchIds` 实现下合并进行中的重复全文 ID 查询。
 *
 * TopBar 与主工作区会同时订阅顶栏搜索词，仅对仍在飞行中的同参数请求去重，
 * 请求落定后立即移除，确保列表变更或后续重查始终发起新请求。
 *
 * @param searchIdsApi - 宿主提供的 `searchIds` 实现
 * @param prompts - 当前 Prompt 摘要列表引用（作为快照失效边界）
 * @param query - 已去除首尾空白的搜索词
 * @returns 命中 ID 数组的 Promise
 * @throws {Error} 底层 IPC 或 HTTP 查询失败时透传异常给调用方处理
 */
function invokeDeduplicatedSearchIds(
  searchIdsApi: PromptSearchIdsFn,
  prompts: PromptSummary[],
  query: string,
): Promise<string[]> {
  let byPrompts = inFlightRequestsByApi.get(searchIdsApi);
  if (!byPrompts) {
    byPrompts = new WeakMap<PromptSummary[], Map<string, Promise<string[]>>>();
    inFlightRequestsByApi.set(searchIdsApi, byPrompts);
  }

  let byQuery = byPrompts.get(prompts);
  if (!byQuery) {
    byQuery = new Map<string, Promise<string[]>>();
    byPrompts.set(prompts, byQuery);
  }

  const existing = byQuery.get(query);
  if (existing) {
    return existing;
  }

  const request = Promise.resolve()
    .then(() => searchIdsApi(query))
    .finally(() => {
      const activeByQuery = inFlightRequestsByApi.get(searchIdsApi)?.get(prompts);
      if (activeByQuery?.get(query) === request) {
        activeByQuery.delete(query);
      }
    });

  byQuery.set(query, request);
  return request;
}

/**
 * 以防抖和单调递增请求序号异步查询底层全文检索命中的 Prompt ID 集合，并暴露是否仍在等待当前查询返回。
 *
 * 本地标题/描述/标签筛选仍保持同步零延迟；本 Hook 补充正文、系统提示词与备注命中 ID，
 * 并通过 `isPending` 让上游批选裁剪在防抖或请求飞行期间暂缓基于不完整搜索结果的永久裁剪，
 * 避免正文命中条目被提前误退批选。
 *
 * @param searchQuery - 顶栏原始搜索词
 * @param prompts - 当前渲染层 Prompt 摘要列表（列表增删改或刷新后自动失效重查）
 * @param enabled - 是否启用全文查询（默认 `true`）
 * @returns 当前查询的命中 ID 集合及是否仍在等待返回的状态对象
 * @throws {never} 底层请求异常在 Hook 内捕获降级，不向 React 渲染树抛出未捕获异常
 */
export function usePromptFullTextSearchState(
  searchQuery: string,
  prompts: PromptSummary[],
  enabled = true,
): PromptFullTextSearchState {
  const trimmedQuery = searchQuery.trim();
  const searchIdsApi = getPromptSearchIdsApi();
  const requestSequenceRef = useRef(0);
  const [matchedState, setMatchedState] =
    useState<FullTextSearchMatchState | null>(null);

  useEffect(() => {
    requestSequenceRef.current += 1;
    const requestId = requestSequenceRef.current;

    if (!enabled || trimmedQuery.length === 0) {
      setMatchedState(null);
      return;
    }

    const activeSearchIdsApi = getPromptSearchIdsApi();
    if (!activeSearchIdsApi) {
      setMatchedState(null);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      void invokeDeduplicatedSearchIds(
        activeSearchIdsApi,
        prompts,
        trimmedQuery,
      )
        .then((matchedIds) => {
          if (cancelled || requestSequenceRef.current !== requestId) {
            return;
          }

          if (!Array.isArray(matchedIds)) {
            setMatchedState({
              query: trimmedQuery,
              prompts,
              ids: undefined,
            });
            return;
          }

          setMatchedState({
            query: trimmedQuery,
            prompts,
            ids: new Set(matchedIds),
          });
        })
        .catch((error: unknown) => {
          if (cancelled || requestSequenceRef.current !== requestId) {
            return;
          }

          console.warn("[prompt-search] Full-text searchIds failed:", error);
          setMatchedState({
            query: trimmedQuery,
            prompts,
            ids: undefined,
          });
        });
    }, FULLTEXT_SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, prompts, trimmedQuery]);

  if (!enabled || trimmedQuery.length === 0 || !searchIdsApi) {
    return {
      matchedIds: undefined,
      isPending: false,
    };
  }

  let matchedIds: ReadonlySet<string> | undefined;
  if (matchedState && matchedState.query === trimmedQuery) {
    matchedIds = matchedState.ids;
  }

  const isSettledForCurrentSnapshot =
    matchedState !== null &&
    matchedState.query === trimmedQuery &&
    matchedState.prompts === prompts;

  return {
    matchedIds,
    isPending: !isSettledForCurrentSnapshot,
  };
}

/**
 * 以防抖和单调递增请求序号异步查询底层全文检索命中的 Prompt ID 集合。
 *
 * @param searchQuery - 顶栏原始搜索词
 * @param prompts - 当前渲染层 Prompt 摘要列表（列表增删改或刷新后自动失效重查）
 * @param enabled - 是否启用全文查询（默认 `true`）
 * @returns 与当前 `searchQuery` 对应的命中 ID 集合；空词、未就绪或宿主未实现时返回 `undefined`
 * @throws {never} 底层请求异常在 Hook 内捕获降级，不向 React 渲染树抛出未捕获异常
 */
export function usePromptFullTextSearchIds(
  searchQuery: string,
  prompts: PromptSummary[],
  enabled = true,
): ReadonlySet<string> | undefined {
  return usePromptFullTextSearchState(searchQuery, prompts, enabled).matchedIds;
}
