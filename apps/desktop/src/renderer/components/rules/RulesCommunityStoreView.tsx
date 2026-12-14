import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  DownloadIcon,
  HeartIcon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
  StoreIcon,
  UploadCloudIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareListItem,
  CommunityShareSort,
} from "@prompthub/shared/types";

import { useRulesStore } from "../../stores/rules.store";
import { StoreShareLauncher } from "../community-share/StoreShareLauncher";
import {
  getShareErrorMessage,
  isShareServiceUnavailableError,
} from "../community-share/community-share-utils";
import { useCommunityShareStore } from "../community-share/useCommunityShareState";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { RulesCommunityDetailModal } from "./RulesCommunityDetailModal";

const RULES_STORE_PAGE_SIZE = 24;

type RulesTrustFilter = "all" | "curated";
type RulesStoreSort = Extract<CommunityShareSort, "new" | "liked" | "top">;

const RULES_STORE_SORT_OPTIONS: ReadonlyArray<{
  value: RulesStoreSort;
  labelKey: string;
  defaultLabel: string;
}> = [
  {
    value: "new",
    labelKey: "rules.store.sortNewest",
    defaultLabel: "Newest",
  },
  {
    value: "liked",
    labelKey: "rules.store.sortLikes",
    defaultLabel: "Most liked",
  },
  {
    value: "top",
    labelKey: "rules.store.sortUses",
    defaultLabel: "Most used",
  },
];

function parseRulesStoreSort(raw: string): RulesStoreSort {
  if (raw === "liked" || raw === "top" || raw === "new") {
    return raw;
  }
  return "new";
}

/**
 * Rules 社区商店主视图：直连 `GET /v1/community/shares/rule`，提供「全部 / 精选」筛选、
 * 关键词搜索、排序、分页加载、社区风险提醒、「发布我的规则」入口与离线优雅降级；
 * 发布、更新或下架规则后通过 `catalogRevisionByKind.rule` 即时刷新目录。
 *
 * @returns {JSX.Element} Rules 社区商店视图
 * @throws {never} 网络与加载异常均内联降级，不影响本地规则编辑区
 */
export function RulesCommunityStoreView(): JSX.Element {
  const { t } = useTranslation();
  const ruleFiles = useRulesStore((state) => state.files);
  const setActiveView = useRulesStore((state) => state.setActiveView);
  const ruleCatalogRevision = useCommunityShareStore(
    (state) => state.catalogRevisionByKind.rule,
  );

  const [trustFilter, setTrustFilter] = useState<RulesTrustFilter>("all");
  const [sort, setSort] = useState<RulesStoreSort>("new");
  const [searchDraft, setSearchDraft] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [items, setItems] = useState<CommunityShareListItem[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedItem, setSelectedItem] =
    useState<CommunityShareListItem | null>(null);
  const [isSharePickerOpen, setIsSharePickerOpen] = useState(false);

  const requestSeqRef = useRef(0);

  const fetchCatalog = useCallback(
    async (options: {
      nextPage: number;
      append: boolean;
      nextQuery: string;
      nextSort: CommunityShareSort;
    }): Promise<void> => {
      if (
        typeof window.api?.communityShare?.listCommunityShares !== "function"
      ) {
        setItems([]);
        setTotal(0);
        setHasMore(false);
        setLoadError(
          t("rules.store.offlineNotice", {
            defaultValue:
              "Community Rules Store is unavailable right now. Your local rules are unaffected.",
          }),
        );
        return;
      }

      const seq = ++requestSeqRef.current;
      if (options.append) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
        setLoadError(null);
      }

      try {
        const response = await window.api.communityShare.listCommunityShares({
          kind: "rule",
          sort: options.nextSort,
          query: options.nextQuery.trim() || undefined,
          page: options.nextPage,
          pageSize: RULES_STORE_PAGE_SIZE,
        });
        if (requestSeqRef.current !== seq) {
          return;
        }
        const nextItems = Array.isArray(response?.items) ? response.items : [];
        setItems((current) => {
          if (!options.append) {
            return nextItems;
          }
          const seen = new Set(current.map((entry) => entry.shareId));
          const merged = [...current];
          for (const entry of nextItems) {
            if (!seen.has(entry.shareId)) {
              seen.add(entry.shareId);
              merged.push(entry);
            }
          }
          return merged;
        });
        setPage(response?.page ?? options.nextPage);
        setTotal(response?.total ?? nextItems.length);
        setHasMore(Boolean(response?.hasMore));
        setLoadError(null);
      } catch (error) {
        if (requestSeqRef.current !== seq) {
          return;
        }
        if (!options.append) {
          setItems([]);
          setTotal(0);
          setHasMore(false);
        }
        const offlineFallback = t("rules.store.offlineNotice", {
          defaultValue:
            "Community Rules Store is unavailable right now. Your local rules are unaffected.",
        });
        setLoadError(
          isShareServiceUnavailableError(error)
            ? offlineFallback
            : getShareErrorMessage(error, offlineFallback),
        );
      } finally {
        if (requestSeqRef.current === seq) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    },
    [t],
  );

  useEffect(() => {
    void fetchCatalog({
      nextPage: 1,
      append: false,
      nextQuery: appliedQuery,
      nextSort: sort,
    });
  }, [appliedQuery, fetchCatalog, ruleCatalogRevision, sort]);

  const sharePickerItems = useMemo(
    () =>
      ruleFiles.map((file) => {
        const isMissing = file.syncStatus === "target-missing";
        const isEmpty = !file.exists;
        let disabledReason: string | undefined;
        if (isMissing) {
          disabledReason = t("rules.targetMissing", "Target missing");
        } else if (isEmpty) {
          disabledReason = t("rules.store.emptyRuleDisabled", {
            defaultValue: "Rule file has no saved content yet.",
          });
        }
        return {
          id: file.id,
          title: `${file.platformName} · ${file.name}`,
          description: file.path,
          meta:
            file.id.startsWith("project:")
              ? t("rules.projectSection", "Project Rules")
              : t("rules.globalSection", "Global Rules"),
          disabled: isMissing || isEmpty,
          disabledReason,
        };
      }),
    [ruleFiles, t],
  );

  const visibleItems = useMemo(() => {
    if (trustFilter === "curated") {
      return items.filter((entry) => entry.trust === "curated");
    }
    return items;
  }, [items, trustFilter]);

  const hasActiveFilters =
    appliedQuery.trim().length > 0 || trustFilter === "curated";

  const handleSubmitSearch = (): void => {
    setAppliedQuery(searchDraft.trim());
  };

  const handleClearFilters = (): void => {
    setSearchDraft("");
    setAppliedQuery("");
    setTrustFilter("all");
  };

  const handleLikesUpdated = (shareId: string, likes: number): void => {
    setItems((current) =>
      current.map((entry) =>
        entry.shareId === shareId ? { ...entry, likes } : entry,
      ),
    );
    setSelectedItem((current) =>
      current && current.shareId === shareId ? { ...current, likes } : current,
    );
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background animate-in fade-in duration-base ease-enter"
      data-testid="rules-community-store-view"
    >
      <div className="border-b border-border bg-card px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <StoreIcon aria-hidden="true" className="h-3.5 w-3.5 text-primary" />
              <span>
                {t("rules.title", "Rules")}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-2">
              <h2 className="truncate text-lg font-semibold text-foreground">
                {t("rules.store.title", {
                  defaultValue: "Rules Community Store",
                })}
              </h2>
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {trustFilter === "curated" ? visibleItems.length : total}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="rules-store-back-editor"
              onClick={() => {
                setActiveView("editor");
              }}
              className="rounded-lg font-medium"
            >
              <ArrowLeftIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("rules.store.backToEditor", {
                  defaultValue: "Back to Rules",
                })}
              </span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="rules-store-share-button"
              onClick={() => {
                setIsSharePickerOpen(true);
              }}
              className="rounded-lg font-medium"
            >
              <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.storeEntry.shareRule", {
                  defaultValue: "Share my Rule",
                })}
              </span>
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5">
            <button
              type="button"
              data-testid="rules-store-tab-all"
              onClick={() => setTrustFilter("all")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                trustFilter === "all"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("promptStore.filterAllTrust", { defaultValue: "All" })}
            </button>
            <button
              type="button"
              data-testid="rules-store-tab-curated"
              onClick={() => setTrustFilter("curated")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                trustFilter === "curated"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("marketTrust.curated", { defaultValue: "Curated" })}
            </button>
          </div>

          <form
            className="relative min-w-48 flex-1"
            onSubmit={(event) => {
              event.preventDefault();
              handleSubmitSearch();
            }}
          >
            <Input
              type="search"
              variant="outlined"
              data-testid="rules-store-search-input"
              value={searchDraft}
              onChange={(event) => {
                const next = event.target.value;
                setSearchDraft(next);
                if (next.trim().length === 0 && appliedQuery.length > 0) {
                  setAppliedQuery("");
                }
              }}
              placeholder={t("rules.store.searchPlaceholder", {
                defaultValue: "Search community rules...",
              })}
              aria-label={t("rules.store.searchPlaceholder", {
                defaultValue: "Search community rules...",
              })}
            />
          </form>

          <Button
            variant="secondary"
            size="sm"
            onClick={handleSubmitSearch}
            className="rounded-lg"
            aria-label={t("common.search", "Search")}
          >
            <SearchIcon aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>

          <select
            data-testid="rules-store-sort-select"
            value={sort}
            onChange={(event) => {
              setSort(parseRulesStoreSort(event.target.value));
            }}
            aria-label={t("rules.store.sortLabel", { defaultValue: "Sort by" })}
            className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground"
          >
            {RULES_STORE_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {t(option.labelKey, { defaultValue: option.defaultLabel })}
              </option>
            ))}
          </select>

          <Button
            variant="secondary"
            size="sm"
            data-testid="rules-store-refresh-button"
            disabled={isLoading}
            onClick={() => {
              void fetchCatalog({
                nextPage: 1,
                append: false,
                nextQuery: appliedQuery,
                nextSort: sort,
              });
            }}
            className="rounded-lg"
            title={t("promptStore.refresh", { defaultValue: "Refresh" })}
            aria-label={t("promptStore.refresh", { defaultValue: "Refresh" })}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
            />
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div className="space-y-4">
          {trustFilter !== "curated" && (
            <MarketUnreviewedBanner
              variant="rule"
              compact
              testId="rules-store-risk-banner"
            />
          )}

          {isLoading && visibleItems.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card px-6 py-16 text-center"
              data-testid="rules-store-loading"
            >
              <Loader2Icon
                aria-hidden="true"
                className="h-7 w-7 animate-spin text-muted-foreground"
              />
              <p className="text-sm text-muted-foreground">
                {t("rules.store.loading", {
                  defaultValue: "Loading community rules...",
                })}
              </p>
            </div>
          ) : loadError && visibleItems.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card px-6 py-16 text-center"
              data-testid="rules-store-error"
            >
              <AlertCircleIcon
                aria-hidden="true"
                className="h-8 w-8 text-destructive"
              />
              <p className="max-w-md text-sm font-medium text-foreground">
                {loadError}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void fetchCatalog({
                      nextPage: 1,
                      append: false,
                      nextQuery: appliedQuery,
                      nextSort: sort,
                    });
                  }}
                >
                  <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("promptStore.retry", { defaultValue: "Retry" })}
                  </span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setActiveView("editor")}
                >
                  {t("rules.store.backToEditor", {
                    defaultValue: "Back to Rules",
                  })}
                </Button>
              </div>
            </div>
          ) : visibleItems.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card px-6 py-16 text-center"
              data-testid="rules-store-empty"
            >
              <BookOpenIcon
                aria-hidden="true"
                className="h-9 w-9 text-muted-foreground/50"
              />
              <h3 className="text-sm font-semibold text-foreground">
                {trustFilter === "curated"
                  ? t("rules.store.curatedEmptyTitle", {
                      defaultValue: "No curated rules yet",
                    })
                  : appliedQuery.length > 0
                    ? t("rules.store.noMatchesTitle", {
                        defaultValue: "No matching community rules",
                      })
                    : t("rules.store.emptyTitle", {
                        defaultValue: "No community rules published yet",
                      })}
              </h3>
              <p className="max-w-md text-xs leading-5 text-muted-foreground">
                {trustFilter === "curated"
                  ? t("rules.store.curatedEmptyHint", {
                      defaultValue:
                        "Switch to All to browse community-published rules, or publish your own rule.",
                    })
                  : t("rules.store.emptyHint", {
                      defaultValue:
                        "Share your best CLAUDE.md or AGENTS.md rules to help the community.",
                    })}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="rules-store-clear-filters"
                    onClick={handleClearFilters}
                  >
                    {t("promptStore.clearFilters", {
                      defaultValue: "Clear filters",
                    })}
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => setIsSharePickerOpen(true)}
                >
                  <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("communityShare.storeEntry.shareRule", {
                      defaultValue: "Share my Rule",
                    })}
                  </span>
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div
                className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3"
                data-testid="rules-store-grid"
              >
                {visibleItems.map((entry) => (
                  <button
                    key={entry.shareId}
                    type="button"
                    data-testid={`rules-store-card-${entry.shareId}`}
                    onClick={() => setSelectedItem(entry)}
                    className="group flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 text-left transition-all hover:border-primary/40 hover:shadow-sm"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="line-clamp-1 text-sm font-semibold text-foreground transition-colors group-hover:text-primary">
                          {entry.title}
                        </h3>
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                          v{entry.version}
                        </span>
                      </div>

                      {entry.description ? (
                        <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">
                          {entry.description}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap gap-1.5">
                        <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                          {t("communityShare.store.communityBadge", {
                            defaultValue: "Community",
                          })}
                        </span>
                        {entry.ruleTargetFormat && (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {entry.ruleTargetFormat}
                          </span>
                        )}
                        {entry.ruleFileName && (
                          <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                            {entry.ruleFileName}
                          </span>
                        )}
                        {entry.tags.slice(0, 3).map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
                      <span className="truncate">
                        {entry.author || "Community"} · {entry.license}
                      </span>
                      <span className="flex shrink-0 items-center gap-2.5">
                        <span className="inline-flex items-center gap-1">
                          <DownloadIcon aria-hidden="true" className="h-3 w-3" />
                          {entry.uses}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <HeartIcon aria-hidden="true" className="h-3 w-3" />
                          {entry.likes}
                        </span>
                      </span>
                    </div>
                  </button>
                ))}
              </div>

              {trustFilter === "all" && hasMore && (
                <div className="flex justify-center pt-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="rules-store-load-more"
                    disabled={isLoadingMore}
                    onClick={() => {
                      void fetchCatalog({
                        nextPage: page + 1,
                        append: true,
                        nextQuery: appliedQuery,
                        nextSort: sort,
                      });
                    }}
                  >
                    {isLoadingMore && (
                      <Loader2Icon
                        aria-hidden="true"
                        className="h-3.5 w-3.5 animate-spin"
                      />
                    )}
                    <span>
                      {t("rules.store.loadMore", {
                        defaultValue: "Load more",
                      })}
                    </span>
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <RulesCommunityDetailModal
        item={selectedItem}
        onClose={() => setSelectedItem(null)}
        onLikesUpdated={handleLikesUpdated}
      />

      <StoreShareLauncher
        kind="rule"
        isPickerOpen={isSharePickerOpen}
        pickerTitle={t("communityShare.picker.ruleTitle", {
          defaultValue: "Select a Rule to publish",
        })}
        pickerSubtitle={t("communityShare.picker.ruleSubtitle", {
          defaultValue:
            "Secrets and local private paths are checked before publishing.",
        })}
        pickerEmptyText={t("communityShare.picker.ruleEmpty", {
          defaultValue: "No local rule files found yet.",
        })}
        items={sharePickerItems}
        onClosePicker={() => setIsSharePickerOpen(false)}
      />
    </div>
  );
}
