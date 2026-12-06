import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type {
  MarketFetchStatus,
  MarketMirrorMode,
  MarketMirrorPreferences,
  PromptStoreEntrySummary,
} from "@prompthub/shared/types";

import { useToast } from "../ui/Toast";
import {
  DEFAULT_FILTER_ALL,
  SEARCH_DEBOUNCE_MS,
  getNextMirrorMode,
  type PromptStoreTrustFilter,
  type PromptStoreTypeFilter,
} from "./prompt-store-utils";
import {
  usePromptStoreDetail,
  type PromptStoreDetailController,
} from "./usePromptStoreDetail";

export interface PromptStoreController extends PromptStoreDetailController {
  items: PromptStoreEntrySummary[];
  installedIds: Set<string>;
  availableTags: string[];
  fetchStatus: MarketFetchStatus | null;
  mirrorMode: MarketMirrorMode;
  isUpdatingMirror: boolean;
  isLoading: boolean;
  loadError: string | null;
  promptTypeFilter: PromptStoreTypeFilter;
  trustFilter: PromptStoreTrustFilter;
  selectedTag: string;
  searchDraft: string;
  hasActiveFilters: boolean;
  showUnreviewed: boolean;
  setPromptTypeFilter: (value: PromptStoreTypeFilter) => void;
  setTrustFilter: (value: PromptStoreTrustFilter) => void;
  setSelectedTag: (value: string) => void;
  setSearchDraft: (value: string) => void;
  toggleShowUnreviewed: () => void;
  submitSearchImmediately: () => void;
  clearFilters: () => void;
  refreshCatalog: () => void;
  cycleMirrorMode: () => Promise<void>;
}

/**
 * 管理多模态 Prompt 商店列表查询、防抖检索、镜像切换、未审显式展开及详情收藏状态编排。
 *
 * @returns {PromptStoreController} 商店视图所需的全部状态与操作方法
 * @throws {Error} 本函数不主动抛出异常
 */
export function usePromptStoreController(): PromptStoreController {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [items, setItems] = useState<PromptStoreEntrySummary[]>([]);
  const [installedIds, setInstalledIds] = useState<Set<string>>(() => new Set());
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [fetchStatus, setFetchStatus] = useState<MarketFetchStatus | null>(null);
  const [mirrorPreferences, setMirrorPreferences] =
    useState<MarketMirrorPreferences | null>(null);
  const [isUpdatingMirror, setIsUpdatingMirror] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [promptTypeFilter, setPromptTypeFilter] =
    useState<PromptStoreTypeFilter>(DEFAULT_FILTER_ALL);
  const [trustFilter, setTrustFilterState] =
    useState<PromptStoreTrustFilter>(DEFAULT_FILTER_ALL);
  const [selectedTag, setSelectedTag] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [showUnreviewed, setShowUnreviewed] = useState(false);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  // 递增请求序号隔离并发响应；会话已收藏集合避免迟到列表快照冲掉刚完成的收藏。
  const listRequestIdRef = useRef(0);
  const forceRefreshRef = useRef(false);
  const sessionCollectedIdsRef = useRef<Set<string>>(new Set());

  const handleEntryCollected = useCallback((id: string) => {
    sessionCollectedIdsRef.current.add(id);
    setInstalledIds((previous) => {
      const next = new Set(previous);
      next.add(id);
      return next;
    });
  }, []);

  const detailController = usePromptStoreDetail(
    installedIds,
    handleEntryCollected,
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchDraft.trim());
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [searchDraft]);

  useEffect(() => {
    if (trustFilter !== "unreviewed") {
      setShowUnreviewed(false);
    }
  }, [debouncedQuery, trustFilter]);

  useEffect(() => {
    const requestId = listRequestIdRef.current + 1;
    listRequestIdRef.current = requestId;
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;

    const runFetch = async (): Promise<void> => {
      setIsLoading(true);
      setLoadError(null);

      try {
        let tagParam: string | undefined;
        if (selectedTag.length > 0) {
          tagParam = selectedTag;
        }

        let queryParam: string | undefined;
        if (debouncedQuery.length > 0) {
          queryParam = debouncedQuery;
        }

        const response = await window.api.promptStore.list({
          promptType: promptTypeFilter,
          trust: trustFilter,
          tag: tagParam,
          query: queryParam,
          forceRefresh,
        });

        if (listRequestIdRef.current !== requestId) {
          return;
        }

        const mergedInstalled = new Set<string>(response.installedIds);
        for (const collectedId of sessionCollectedIdsRef.current) {
          mergedInstalled.add(collectedId);
        }

        setItems(response.items);
        setInstalledIds(mergedInstalled);
        setAvailableTags(response.availableTags);
        setFetchStatus(response.status);
      } catch {
        if (listRequestIdRef.current !== requestId) {
          return;
        }

        setLoadError(
          t("promptStore.loadError", {
            defaultValue:
              "Could not load the store. Check your connection and try again.",
          }),
        );
      } finally {
        if (listRequestIdRef.current === requestId) {
          setIsLoading(false);
        }
      }
    };

    void runFetch();
  }, [debouncedQuery, promptTypeFilter, refreshTrigger, selectedTag, t, trustFilter]);

  useEffect(() => {
    let active = true;

    const loadPreferences = async (): Promise<void> => {
      if (!window.api?.market?.getPreferences) {
        return;
      }

      try {
        const prefs = await window.api.market.getPreferences();
        if (active) {
          setMirrorPreferences(prefs);
        }
      } catch {
        // 偏好加载失败时保留默认 auto 显示，不阻断商店主浏览链路。
      }
    };

    void loadPreferences();

    return () => {
      active = false;
    };
  }, []);

  const setTrustFilter = useCallback((value: PromptStoreTrustFilter) => {
    setTrustFilterState(value);
    setShowUnreviewed(value === "unreviewed");
  }, []);

  const toggleShowUnreviewed = useCallback(() => {
    setShowUnreviewed((previous) => !previous);
  }, []);

  const submitSearchImmediately = useCallback(() => {
    setDebouncedQuery(searchDraft.trim());
  }, [searchDraft]);

  const clearFilters = useCallback(() => {
    setPromptTypeFilter(DEFAULT_FILTER_ALL);
    setTrustFilterState(DEFAULT_FILTER_ALL);
    setSelectedTag("");
    setSearchDraft("");
    setDebouncedQuery("");
    setShowUnreviewed(false);
  }, []);

  const refreshCatalog = useCallback(() => {
    if (trustFilter !== "unreviewed") {
      setShowUnreviewed(false);
    }
    forceRefreshRef.current = true;
    setRefreshTrigger((previous) => previous + 1);
  }, [trustFilter]);

  const cycleMirrorMode = useCallback(async (): Promise<void> => {
    if (isUpdatingMirror || !window.api?.market?.setPreferences) {
      return;
    }

    const currentMode: MarketMirrorMode = mirrorPreferences?.mirrorMode ?? "auto";
    const nextMode = getNextMirrorMode(currentMode);
    setIsUpdatingMirror(true);

    try {
      const updated = await window.api.market.setPreferences({
        mirrorMode: nextMode,
      });
      setMirrorPreferences(updated);
      // 通过 refreshTrigger 驱动最新筛选条件强制刷新，避免在途切换筛选被旧闭包覆盖。
      forceRefreshRef.current = true;
      setRefreshTrigger((previous) => previous + 1);
    } catch {
      showToast(
        t("promptStore.mirrorUpdateError", {
          defaultValue: "Could not switch route mode. Please try again.",
        }),
        "error",
      );
    } finally {
      setIsUpdatingMirror(false);
    }
  }, [isUpdatingMirror, mirrorPreferences, showToast, t]);

  let mirrorMode: MarketMirrorMode = "auto";
  if (mirrorPreferences?.mirrorMode) {
    mirrorMode = mirrorPreferences.mirrorMode;
  }

  const hasActiveFilters =
    promptTypeFilter !== DEFAULT_FILTER_ALL ||
    trustFilter !== DEFAULT_FILTER_ALL ||
    selectedTag.length > 0 ||
    searchDraft.trim().length > 0;

  return {
    ...detailController,
    items,
    installedIds,
    availableTags,
    fetchStatus,
    mirrorMode,
    isUpdatingMirror,
    isLoading,
    loadError,
    promptTypeFilter,
    trustFilter,
    selectedTag,
    searchDraft,
    hasActiveFilters,
    showUnreviewed,
    setPromptTypeFilter,
    setTrustFilter,
    setSelectedTag,
    setSearchDraft,
    toggleShowUnreviewed,
    submitSearchImmediately,
    clearFilters,
    refreshCatalog,
    cycleMirrorMode,
  };
}
