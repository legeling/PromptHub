import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  AlertCircleIcon,
  Loader2Icon,
  RefreshCwIcon,
  StoreIcon,
  UploadCloudIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { usePromptStore } from "../../stores/prompt.store";
import { StoreShareLauncher } from "../community-share/StoreShareLauncher";
import { Button } from "../ui/Button";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { PromptStoreCard } from "./PromptStoreCard";
import { PromptStoreDetailModal } from "./PromptStoreDetailModal";
import { PromptStoreFilterBar } from "./PromptStoreFilterBar";
import { getPromptStoreEmptyCatalogCopy } from "./prompt-store-utils";
import { usePromptStoreController } from "./usePromptStoreController";
import styles from "./PromptStoreView.module.css";

/**
 * 多模态 Prompt 商店主视图：承载「全部 / 精选」筛选顶栏、社区内容风险提醒、统一平铺网格、真实空态与详情闭环。
 *
 * @returns {JSX.Element} 商店主页面
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreView(): JSX.Element {
  const { t } = useTranslation();
  const controller = usePromptStoreController();
  const localPrompts = usePromptStore((state) => state.prompts);
  const [isSharePickerOpen, setIsSharePickerOpen] = useState(false);

  const sharePickerItems = useMemo(
    () =>
      localPrompts.map((prompt) => ({
        id: prompt.id,
        title: prompt.title,
        description: prompt.description ?? undefined,
        meta: prompt.promptType ?? "text",
      })),
    [localPrompts],
  );

  let sectionTitle = t("promptStore.allSectionTitle", {
    defaultValue: "All Prompts",
  });
  if (controller.trustFilter === "curated") {
    sectionTitle = t("promptStore.curatedSectionTitle", {
      defaultValue: "Curated Prompts",
    });
  }

  let mainContent: ReactNode;
  if (controller.isLoading && controller.items.length === 0) {
    mainContent = (
      <div className={styles.stateBox} data-testid="prompt-store-loading">
        <Loader2Icon aria-hidden="true" className="h-8 w-8 animate-spin opacity-60" />
        <h3 className={styles.stateTitle}>
          {t("promptStore.loading", {
            defaultValue: "Loading Prompt Store...",
          })}
        </h3>
      </div>
    );
  } else if (controller.loadError && controller.items.length === 0) {
    mainContent = (
      <div className={styles.stateBox} data-testid="prompt-store-error">
        <AlertCircleIcon aria-hidden="true" className="h-9 w-9 text-destructive" />
        <h3 className={styles.stateTitle}>{controller.loadError}</h3>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            void controller.refreshCatalog();
          }}
          className="mt-2 rounded-lg font-medium"
        >
          <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>
            {t("promptStore.retry", {
              defaultValue: "Retry",
            })}
          </span>
        </Button>
      </div>
    );
  } else if (controller.items.length === 0) {
    const isBrowserOnline =
      typeof navigator === "undefined" || navigator.onLine !== false;
    const emptyCatalogCopy = getPromptStoreEmptyCatalogCopy(
      controller.fetchStatus,
      isBrowserOnline,
    );
    let emptyTitle = t(emptyCatalogCopy.title.key, {
      defaultValue: emptyCatalogCopy.title.fallback,
    });
    let emptyHint = t(emptyCatalogCopy.hint.key, {
      defaultValue: emptyCatalogCopy.hint.fallback,
    });

    if (controller.hasActiveFilters) {
      emptyTitle = t("promptStore.emptyTitle", {
        defaultValue: "No matching prompts",
      });
      emptyHint = t("promptStore.emptyHint", {
        defaultValue: "Try another keyword, clear filters, or refresh later.",
      });
    }

    mainContent = (
      <div className={styles.stateBox} data-testid="prompt-store-empty">
        <StoreIcon aria-hidden="true" className="h-10 w-10 opacity-35" />
        <h3 className={styles.stateTitle}>{emptyTitle}</h3>
        <p className={styles.stateHint}>{emptyHint}</p>
        {controller.hasActiveFilters && (
          <Button
            variant="secondary"
            size="sm"
            data-testid="prompt-store-clear-filters"
            onClick={controller.clearFilters}
            className="mt-2 rounded-lg font-medium"
          >
            {t("promptStore.clearFilters", {
              defaultValue: "Clear filters",
            })}
          </Button>
        )}
        {!controller.hasActiveFilters && (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void controller.refreshCatalog();
              }}
              className="rounded-lg font-medium"
            >
              <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("promptStore.refresh", {
                  defaultValue: "Refresh",
                })}
              </span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="prompt-store-empty-share-button"
              onClick={() => {
                setIsSharePickerOpen(true);
              }}
              className="rounded-lg font-medium"
            >
              <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.storeEntry.sharePrompt", {
                  defaultValue: "Share my Prompt",
                })}
              </span>
            </Button>
          </div>
        )}
      </div>
    );
  } else {
    mainContent = (
      <div className={styles.sections}>
        <section
          className={styles.section}
          data-testid="prompt-store-catalog-section"
        >
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>{sectionTitle}</h3>
            <span className={styles.sectionCount}>
              {controller.items.length}
            </span>
          </div>
          {controller.trustFilter !== "curated" && (
            <MarketUnreviewedBanner
              variant="prompt"
              compact
              testId="prompt-store-risk-banner"
            />
          )}
          <div className={styles.grid}>
            {controller.items.map((entry) => (
              <PromptStoreCard
                key={entry.id}
                entry={entry}
                isCollected={controller.installedIds.has(entry.id)}
                onOpenDetail={(id) => {
                  void controller.openEntryDetail(id);
                }}
              />
            ))}
          </div>
        </section>
      </div>
    );
  }

  let selectedEntryCollected = false;
  if (controller.selectedEntryId) {
    selectedEntryCollected = controller.installedIds.has(
      controller.selectedEntryId,
    );
  }

  return (
    <div className={styles.root} data-testid="prompt-store-view">
      <PromptStoreFilterBar
        totalCount={controller.items.length}
        isLoading={controller.isLoading}
        fetchStatus={controller.fetchStatus}
        mirrorMode={controller.mirrorMode}
        isUpdatingMirror={controller.isUpdatingMirror}
        promptTypeFilter={controller.promptTypeFilter}
        trustFilter={controller.trustFilter}
        searchDraft={controller.searchDraft}
        onPromptTypeChange={controller.setPromptTypeFilter}
        onTrustFilterChange={controller.setTrustFilter}
        onSearchDraftChange={controller.setSearchDraft}
        onSearchSubmit={controller.submitSearchImmediately}
        onRefresh={() => {
          void controller.refreshCatalog();
        }}
        onCycleMirrorMode={() => {
          void controller.cycleMirrorMode();
        }}
        onSharePrompt={() => {
          setIsSharePickerOpen(true);
        }}
      />

      <div className={styles.scrollArea}>{mainContent}</div>

      <PromptStoreDetailModal
        isOpen={controller.selectedEntryId !== null}
        detail={controller.selectedDetail}
        isLoading={controller.isDetailLoading}
        notFound={controller.detailNotFound}
        loadError={controller.detailError}
        isCollected={selectedEntryCollected}
        collectStatus={controller.collectStatus}
        collectErrorAsset={controller.collectErrorAsset}
        collectErrorMessage={controller.collectErrorMessage}
        canOpenInLibrary={controller.collectedLocalPromptId !== null}
        onClose={controller.closeEntryDetail}
        onCollect={controller.collectSelectedEntry}
        onOpenInLibrary={controller.openCollectedPromptInLibrary}
      />
      <StoreShareLauncher
        kind="prompt"
        isPickerOpen={isSharePickerOpen}
        pickerTitle={t("communityShare.picker.promptTitle", {
          defaultValue: "Select a Prompt to share",
        })}
        pickerEmptyText={t("communityShare.picker.promptEmpty", {
          defaultValue: "No local prompts found yet.",
        })}
        items={sharePickerItems}
        onClosePicker={() => {
          setIsSharePickerOpen(false);
        }}
      />
    </div>
  );
}
