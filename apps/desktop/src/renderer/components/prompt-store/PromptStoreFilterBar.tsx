import type { FormEvent, ReactNode } from "react";
import {
  GlobeIcon,
  ImageIcon,
  LayoutGridIcon,
  MessageSquareTextIcon,
  RefreshCwIcon,
  SearchIcon,
  UploadCloudIcon,
  VideoIcon,
  WifiOffIcon,
  XIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  MarketFetchStatus,
  MarketMirrorMode,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import {
  TRUST_FILTER_OPTIONS,
  TYPE_FILTER_OPTIONS,
} from "./prompt-store-constants";
import {
  getMirrorModeCopy,
  getSourceLayerCopy,
  type PromptStoreTrustFilter,
  type PromptStoreTypeFilter,
} from "./prompt-store-utils";
import styles from "./PromptStoreFilterBar.module.css";

export interface PromptStoreFilterBarProps {
  totalCount: number;
  isLoading: boolean;
  fetchStatus: MarketFetchStatus | null;
  mirrorMode: MarketMirrorMode;
  isUpdatingMirror: boolean;
  promptTypeFilter: PromptStoreTypeFilter;
  trustFilter: PromptStoreTrustFilter;
  searchDraft: string;
  onPromptTypeChange: (value: PromptStoreTypeFilter) => void;
  onTrustFilterChange: (value: PromptStoreTrustFilter) => void;
  onSearchDraftChange: (value: string) => void;
  onSearchSubmit: () => void;
  onRefresh: () => void;
  onCycleMirrorMode: () => void;
  onSharePrompt?: () => void;
}

/**
 * 按 Prompt 类型筛选值返回对应 Lucide 图标。
 *
 * @param {PromptStoreTypeFilter} filter 类型筛选值
 * @returns {ReactNode} 图标节点
 * @throws {Error} 本函数不主动抛出异常
 */
function renderTypeFilterIcon(filter: PromptStoreTypeFilter): ReactNode {
  if (filter === "text") {
    return <MessageSquareTextIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  }

  if (filter === "image") {
    return <ImageIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  }

  if (filter === "video") {
    return <VideoIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  }

  return <LayoutGridIcon aria-hidden="true" className="h-3.5 w-3.5" />;
}

/**
 * 组合胶囊按钮类名，避免在 JSX 中使用三元表达式。
 *
 * @param {boolean} active 是否选中
 * @returns {string} 按钮类名
 * @throws {Error} 本函数不主动抛出异常
 */
function resolvePillClass(active: boolean): string {
  if (active) {
    return `${styles.pill} ${styles.pillActive}`;
  }

  return styles.pill;
}

/**
 * Prompt 商店顶栏：承载标题、镜像/来源状态、刷新按钮、多模态类型与信任源筛选、关键词搜索及离线快照提示。
 *
 * @param {PromptStoreFilterBarProps} props 筛选栏属性
 * @returns {JSX.Element} 顶栏与筛选区组件
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreFilterBar({
  totalCount,
  isLoading,
  fetchStatus,
  mirrorMode,
  isUpdatingMirror,
  promptTypeFilter,
  trustFilter,
  searchDraft,
  onPromptTypeChange,
  onTrustFilterChange,
  onSearchDraftChange,
  onSearchSubmit,
  onRefresh,
  onCycleMirrorMode,
  onSharePrompt,
}: PromptStoreFilterBarProps): JSX.Element {
  const { t } = useTranslation();

  const mirrorCopy = getMirrorModeCopy(mirrorMode);
  const sourceLayerCopy = getSourceLayerCopy(fetchStatus);
  const mirrorLabel = t(mirrorCopy.key, { defaultValue: mirrorCopy.fallback });

  let routeStatusText = mirrorLabel;
  if (sourceLayerCopy) {
    const layerLabel = t(sourceLayerCopy.key, { defaultValue: sourceLayerCopy.fallback });
    routeStatusText = `${mirrorLabel} · ${layerLabel}`;
  }

  let refreshIconClass = "h-3.5 w-3.5";
  if (isLoading) {
    refreshIconClass = "h-3.5 w-3.5 animate-spin";
  }

  const showOfflineBanner =
    fetchStatus !== null && (fetchStatus.sourceLayer === "l0" || fetchStatus.stale);

  let offlineMessage = t("promptStore.offlineBanner", {
    defaultValue:
      "Showing offline curated picks. Online examples and community prompts are temporarily unavailable.",
  });
  if (totalCount === 0) {
    offlineMessage = t("promptStore.offlineEmptyBanner", {
      defaultValue:
        "You are offline. Refresh once connected to load curated prompts.",
    });
  } else if (fetchStatus?.warning && fetchStatus.warning.trim().length > 0) {
    offlineMessage = fetchStatus.warning;
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    onSearchSubmit();
  };

  return (
    <header className={styles.header} data-testid="prompt-store-filter-bar">
      <div className={styles.topRow}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>
              {t("promptStore.title", { defaultValue: "PromptHub Community Store" })}
            </h2>
            <span className={styles.countPill}>{totalCount}</span>
          </div>
          <p className={styles.subtitle}>
            {t("promptStore.subtitle", {
              defaultValue:
                "Browse text, image, and video prompts. Try them right away or save to your library.",
            })}
          </p>
        </div>

        <div className={styles.headerActions}>
          {onSharePrompt && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="prompt-store-share-trigger"
              onClick={onSharePrompt}
              className="rounded-lg font-medium"
            >
              <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.storeEntry.sharePrompt", {
                  defaultValue: "Share my Prompt",
                })}
              </span>
            </Button>
          )}

          <Button
            variant="secondary"
            size="sm"
            data-testid="prompt-store-mirror-toggle"
            disabled={isUpdatingMirror}
            onClick={onCycleMirrorMode}
            title={fetchStatus?.fetchedAt}
            className="rounded-lg font-medium"
          >
            <GlobeIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{routeStatusText}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            data-testid="prompt-store-refresh"
            disabled={isLoading}
            onClick={onRefresh}
            className="rounded-lg font-medium"
          >
            <RefreshCwIcon aria-hidden="true" className={refreshIconClass} />
            <span>{t("promptStore.refresh", { defaultValue: "Refresh" })}</span>
          </Button>
        </div>
      </div>

      <div className={styles.filterRow}>
        <div className={styles.pillGroups}>
          <div
            role="group"
            aria-label={t("promptStore.filterTypeGroup", { defaultValue: "Prompt type" })}
            className={styles.pillGroup}
          >
            {TYPE_FILTER_OPTIONS.map((option) => {
              const active = promptTypeFilter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  data-testid={`prompt-store-type-${option.value}`}
                  aria-pressed={active}
                  onClick={() => {
                    onPromptTypeChange(option.value);
                  }}
                  className={resolvePillClass(active)}
                >
                  {renderTypeFilterIcon(option.value)}
                  <span>{t(option.labelKey, { defaultValue: option.defaultLabel })}</span>
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label={t("promptStore.filterTrustGroup", { defaultValue: "Source trust" })}
            className={styles.pillGroup}
          >
            {TRUST_FILTER_OPTIONS.map((option) => {
              const active = trustFilter === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  data-testid={`prompt-store-trust-${option.value}`}
                  aria-pressed={active}
                  onClick={() => {
                    onTrustFilterChange(option.value);
                  }}
                  className={resolvePillClass(active)}
                >
                  <span>{t(option.labelKey, { defaultValue: option.defaultLabel })}</span>
                </button>
              );
            })}
          </div>
        </div>

        <form onSubmit={handleSubmit} className={styles.searchForm}>
          <SearchIcon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          />
          <input
            type="text"
            value={searchDraft}
            onChange={(event) => {
              onSearchDraftChange(event.target.value);
            }}
            placeholder={t("promptStore.searchPlaceholder", {
              defaultValue: "Search prompts or tags...",
            })}
            aria-label={t("promptStore.searchPlaceholder", {
              defaultValue: "Search prompts or tags...",
            })}
            className={styles.searchInput}
          />
          {searchDraft.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onSearchDraftChange("");
              }}
              aria-label={t("common.clearSearch", { defaultValue: "Clear search" })}
              className={styles.clearButton}
            >
              <XIcon aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          )}
        </form>
      </div>

      {showOfflineBanner && (
        <div
          role="status"
          data-testid="prompt-store-offline-banner"
          className={styles.offlineBanner}
        >
          <div className={styles.offlineLeft}>
            <WifiOffIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{offlineMessage}</span>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={isLoading}
            onClick={onRefresh}
            className="rounded-lg font-medium"
          >
            {t("promptStore.retryOnline", { defaultValue: "Retry online" })}
          </Button>
        </div>
      )}
    </header>
  );
}
