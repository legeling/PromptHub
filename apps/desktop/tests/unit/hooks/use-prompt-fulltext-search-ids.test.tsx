import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptSummary } from "@prompthub/shared/types";
import {
  FULLTEXT_SEARCH_DEBOUNCE_MS,
  usePromptFullTextSearchIds,
  usePromptFullTextSearchState,
} from "../../../src/renderer/hooks/usePromptFullTextSearchIds";
import { installWindowMocks } from "../../helpers/window";

const TIMESTAMP_ISO = "2026-12-17T00:00:00.000Z";

function createPromptSummary(id: string, title: string): PromptSummary {
  return {
    id,
    title,
    description: "",
    tags: [],
    folderId: null,
    promptType: "text",
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
  };
}

describe("usePromptFullTextSearchIds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    installWindowMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("debounces rapid typing and sends only the latest trimmed query", async () => {
    const searchIdsMock = vi.fn().mockResolvedValue(["p-1"]);
    window.api.prompt.searchIds = searchIdsMock;
    const prompts = [createPromptSummary("p-1", "Alpha")];

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) =>
        usePromptFullTextSearchIds(query, prompts),
      { initialProps: { query: "--a" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS - 50);
    });
    expect(searchIdsMock).not.toHaveBeenCalled();

    rerender({ query: "  --ar 16:9  " });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS - 1);
    });
    expect(searchIdsMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    expect(searchIdsMock).toHaveBeenCalledTimes(1);
    expect(searchIdsMock).toHaveBeenCalledWith("--ar 16:9");
    expect(Array.from(result.current ?? [])).toEqual(["p-1"]);
  });

  it("discards stale out-of-order responses and resets immediately when cleared", async () => {
    const firstDeferred = createDeferred<string[]>();
    const secondDeferred = createDeferred<string[]>();
    const searchIdsMock = vi
      .fn()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);
    window.api.prompt.searchIds = searchIdsMock;

    const prompts = [
      createPromptSummary("p-old", "Old"),
      createPromptSummary("p-new", "New"),
    ];

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) =>
        usePromptFullTextSearchIds(query, prompts),
      { initialProps: { query: "first" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
    });
    expect(searchIdsMock).toHaveBeenNthCalledWith(1, "first");

    rerender({ query: "second" });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
    });
    expect(searchIdsMock).toHaveBeenNthCalledWith(2, "second");

    // 较新的 second 先返回
    await act(async () => {
      secondDeferred.resolve(["p-new"]);
      await Promise.resolve();
    });
    expect(Array.from(result.current ?? [])).toEqual(["p-new"]);

    // 较旧的 first 迟到返回，绝不能覆盖 second 的结果
    await act(async () => {
      firstDeferred.resolve(["p-old"]);
      await Promise.resolve();
    });
    expect(Array.from(result.current ?? [])).toEqual(["p-new"]);

    // 清空搜索词后必须立即复位为 undefined
    rerender({ query: "   " });
    expect(result.current).toBeUndefined();
  });

  it("re-queries automatically when prompts list changes so newly created or edited bodies become searchable", async () => {
    const searchIdsMock = vi
      .fn()
      .mockResolvedValueOnce(["p-1"])
      .mockResolvedValueOnce(["p-1", "p-2"]);
    window.api.prompt.searchIds = searchIdsMock;

    const initialPrompts = [createPromptSummary("p-1", "First")];
    const updatedPrompts = [
      ...initialPrompts,
      createPromptSummary("p-2", "Newly Edited"),
    ];

    const { result, rerender } = renderHook(
      ({ list }: { list: PromptSummary[] }) =>
        usePromptFullTextSearchIds("赛博朋克", list),
      { initialProps: { list: initialPrompts } },
    );

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(Array.from(result.current ?? [])).toEqual(["p-1"]);

    rerender({ list: updatedPrompts });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(searchIdsMock).toHaveBeenCalledTimes(2);
    expect(Array.from(result.current ?? [])).toEqual(["p-1", "p-2"]);
  });

  it("falls back safely when window.api.prompt.searchIds is missing or rejects", async () => {
    const prompts = [createPromptSummary("p-1", "Alpha")];
    Reflect.deleteProperty(window.api.prompt, "searchIds");

    const { result: missingResult } = renderHook(() =>
      usePromptFullTextSearchIds("keyword", prompts),
    );
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(missingResult.current).toBeUndefined();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    window.api.prompt.searchIds = vi
      .fn()
      .mockRejectedValue(new Error("IPC unavailable"));

    const { result: rejectedResult } = renderHook(() =>
      usePromptFullTextSearchIds("keyword", prompts),
    );
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(rejectedResult.current).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("reports isPending accurately across debounce, in-flight request, resolution, rejection, and empty query", async () => {
    const deferred = createDeferred<string[]>();
    window.api.prompt.searchIds = vi.fn(() => deferred.promise);
    const prompts = [createPromptSummary("p-1", "Alpha")];

    const { result, rerender } = renderHook(
      ({ query }: { query: string }) =>
        usePromptFullTextSearchState(query, prompts),
      { initialProps: { query: "" } },
    );

    expect(result.current.isPending).toBe(false);
    expect(result.current.matchedIds).toBeUndefined();

    rerender({ query: "灯塔" });
    expect(result.current.isPending).toBe(true);
    expect(result.current.matchedIds).toBeUndefined();

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
    });
    expect(result.current.isPending).toBe(true);

    await act(async () => {
      deferred.resolve(["p-1"]);
      await Promise.resolve();
    });
    expect(result.current.isPending).toBe(false);
    expect(Array.from(result.current.matchedIds ?? [])).toEqual(["p-1"]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    window.api.prompt.searchIds = vi
      .fn()
      .mockRejectedValue(new Error("searchIds failed"));

    rerender({ query: "失败词" });
    expect(result.current.isPending).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(result.current.isPending).toBe(false);
    expect(result.current.matchedIds).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("catches synchronous throws from searchIds and settles isPending to false", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const syncThrowMock = vi.fn(() => {
      throw new Error("sync searchIds failure");
    });
    window.api.prompt.searchIds = syncThrowMock;
    const prompts = [createPromptSummary("p-1", "Alpha")];

    const { result } = renderHook(() =>
      usePromptFullTextSearchState("同步异常词", prompts),
    );

    expect(result.current.isPending).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_SEARCH_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(syncThrowMock).toHaveBeenCalledTimes(1);
    expect(result.current.isPending).toBe(false);
    expect(result.current.matchedIds).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
