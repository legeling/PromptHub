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

import type { PromptStoreEntrySummary } from "@prompthub/shared/types";

import { usePromptStore } from "../../stores/prompt.store";
import { StoreShareLauncher } from "../community-share/StoreShareLauncher";
import { Button } from "../ui/Button";
import {
  MarketUnreviewedBanner,
  MarketUnreviewedDisclosure,
} from "../ui/MarketUnreviewedBanner";
import { PromptStoreCard } from "./PromptStoreCard";
import { PromptStoreDetailModal } from "./PromptStoreDetailModal";
import { PromptStoreFilterBar } from "./PromptStoreFilterBar";
import { usePromptStoreController } from "./usePromptStoreController";
import styles from "./PromptStoreView.module.css";

interface PartitionedStoreItems {
  trustedItems: PromptStoreEntrySummary[];
  unreviewedItems: PromptStoreEntrySummary[];
}

/**
 * 将官方精选/上游条目与社区未审条目强制分桶，确保 `unreviewed` 永不与官方精选混排。
 *
 * @param {PromptStoreEntrySummary[]} items 当前筛选结果列表
 * @returns {PartitionedStoreItems} 分桶后的受信条目与未审条目
 * @throws {Error} 本函数不主动抛出异常
 */
function partitionStoreItems(
  items: PromptStoreEntrySummary[],
): PartitionedStoreItems {
  const trustedItems: PromptStoreEntrySummary[] = [];
  const unreviewedItems: PromptStoreEntrySummary[] = [];

  for (const item of items) {
    if (item.trust === "unreviewed") {
      unreviewedItems.push(item);
    } else {
      trustedItems.push(item);
    }
  }

  return {
    trustedItems,
    unreviewedItems,
  };
}

/**
 * 多模态 Prompt 商店主视图：承载筛选顶栏、受信与未审隔离双分区、真实空态与详情闭环。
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

  const { trustedItems, unreviewedItems } = useMemo(
    () => partitionStoreItems(controller.items),
    [controller.items],
  );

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
    let emptyTitle = t("promptStore.emptyCatalogTitle", {
      defaultValue: "Community picks are syncing",
    });
    let emptyHint = t("promptStore.emptyCatalogHint", {
      defaultValue:
        "Refresh to check for updates, or share your own prompt with the community.",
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
        {trustedItems.length > 0 && (
          <section
            className={styles.section}
            data-testid="prompt-store-trusted-section"
          >
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>
                {t("promptStore.curatedSectionTitle", {
                  defaultValue: "Curated & Public Picks",
                })}
              </h3>
              <span className={styles.sectionCount}>{trustedItems.length}</span>
            </div>
            <div className={styles.grid}>
              {trustedItems.map((entry) => (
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
        )}

        {unreviewedItems.length > 0 && (
          <section
            className={styles.section}
            data-testid="prompt-store-unreviewed-section"
          >
            <div className={styles.sectionHeaderRow}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>
                  {t("marketTrust.unreviewedSectionTitle", {
                    defaultValue: "Community Unreviewed",
                  })}
                </h3>
                <span className={styles.sectionCountUnreviewed}>
                  {unreviewedItems.length}
                </span>
              </div>
              <MarketUnreviewedDisclosure
                count={unreviewedItems.length}
                expanded={controller.showUnreviewed}
                onToggle={controller.toggleShowUnreviewed}
                testId="prompt-store-unreviewed-toggle"
              />
            </div>
            {controller.showUnreviewed && (
              <>
                <MarketUnreviewedBanner testId="prompt-store-unreviewed-banner" />
                <div className={styles.grid}>
                  {unreviewedItems.map((entry) => (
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
              </>
            )}
          </section>
        )}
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
