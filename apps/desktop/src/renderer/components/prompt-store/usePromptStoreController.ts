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
  setPromptTypeFilter: (value: PromptStoreTypeFilter) => void;
  setTrustFilter: (value: PromptStoreTrustFilter) => void;
  setSelectedTag: (value: string) => void;
  setSearchDraft: (value: string) => void;
  submitSearchImmediately: () => void;
  clearFilters: () => void;
  refreshCatalog: () => Promise<void>;
  cycleMirrorMode: () => Promise<void>;
}

/**
 * 管理多模态 Prompt 商店列表查询、防抖检索、镜像切换及详情收藏状态编排。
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
  const [trustFilter, setTrustFilter] =
    useState<PromptStoreTrustFilter>(DEFAULT_FILTER_ALL);
  const [selectedTag, setSelectedTag] = useState("");
  const [searchDraft, setSearchDraft] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  // 使用递增请求序号隔离并发响应，防止慢响应覆盖较新的筛选结果。
  const listRequestIdRef = useRef(0);

  const detailController = usePromptStoreDetail(installedIds, setInstalledIds);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchDraft.trim());
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [searchDraft]);

  const loadCatalog = useCallback(
    async (forceRefresh: boolean): Promise<void> => {
      const requestId = listRequestIdRef.current + 1;
      listRequestIdRef.current = requestId;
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

        setItems(response.items);
        setInstalledIds(new Set(response.installedIds));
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
    },
    [debouncedQuery, promptTypeFilter, selectedTag, t, trustFilter],
  );

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog]);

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

  const submitSearchImmediately = useCallback(() => {
    setDebouncedQuery(searchDraft.trim());
  }, [searchDraft]);

  const clearFilters = useCallback(() => {
    setPromptTypeFilter(DEFAULT_FILTER_ALL);
    setTrustFilter(DEFAULT_FILTER_ALL);
    setSelectedTag("");
    setSearchDraft("");
    setDebouncedQuery("");
  }, []);

  const refreshCatalog = useCallback(async (): Promise<void> => {
    await loadCatalog(true);
  }, [loadCatalog]);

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
      await loadCatalog(true);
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
  }, [isUpdatingMirror, loadCatalog, mirrorPreferences, showToast, t]);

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
    setPromptTypeFilter,
    setTrustFilter,
    setSelectedTag,
    setSearchDraft,
    submitSearchImmediately,
    clearFilters,
    refreshCatalog,
    cycleMirrorMode,
  };
}
