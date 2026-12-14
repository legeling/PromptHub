import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  CheckIcon,
  HeartIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  ServerIcon,
  StoreIcon,
  UploadCloudIcon,
} from "lucide-react";
import type { FormEvent, MutableRefObject, UIEvent } from "react";
import type {
  McpInstallResolvedResult,
  McpMarketSource,
  McpMarketTemplate,
  McpMarketUpdateCheck,
  McpMarketUpdateResult,
  McpServerConfig,
} from "@prompthub/shared/types/mcp";
import {
  McpAddressInstallCard,
  type McpAddressInstallCompleteOptions,
} from "./McpAddressInstallCard";
import { McpMarketDetailModal } from "./McpMarketDetailModal";
import { Button } from "../ui/Button";
import { StoreShareLauncher } from "../community-share/StoreShareLauncher";
import {
  MarketTrustBadge,
  normalizeMcpTrustLevel,
} from "../ui/MarketTrustBadge";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import {
  getMcpMarketSourceDescription,
  getMcpMarketSourceLabel,
  getMcpTemplateSourceLabel,
  OFFICIAL_MCP_SOURCE_ID,
} from "./mcp-market-labels";

export interface McpMarketScrollPosition {
  sourceId: string;
  searchQuery: string;
  scrollTop: number;
}

interface McpMarketViewProps {
  error?: string | null;
  isLoading?: boolean;
  remoteTemplates?: McpMarketTemplate[];
  searchQuery?: string;
  scrollPosition?: MutableRefObject<McpMarketScrollPosition | null>;
  templates: McpMarketTemplate[];
  sources: McpMarketSource[];
  selectedSourceId: string;
  installedServers: McpServerConfig[];
  hasMore?: boolean;
  isLoadingMore?: boolean;
  totalCount?: number;
  totalCountIsLowerBound?: boolean;
  onInstall: (template: McpMarketTemplate | string) => Promise<void>;
  onCheckUpdate: (
    identifier: string,
    template: McpMarketTemplate,
  ) => Promise<McpMarketUpdateCheck>;
  onUpdate: (
    identifier: string,
    template: McpMarketTemplate,
    force?: boolean,
  ) => Promise<McpMarketUpdateResult>;
  onLoadMore?: () => void;
  onRefresh?: () => void;
  onSearchChange?: (query: string) => void;
  onAddressInstalled?: (
    result: McpInstallResolvedResult,
    options?: McpAddressInstallCompleteOptions,
  ) => void | Promise<void>;
  onOpenManualCreate?: () => void;
}

function matchesTemplateSearch(
  template: McpMarketTemplate,
  query: string,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return true;
  }

  const haystack = [
    template.displayName,
    template.name,
    template.description,
    template.packageName ?? "",
    template.runtime ?? "",
    template.repository ?? "",
    template.documentationUrl ?? "",
    ...template.tags,
  ]
    .join(" ")
    .toLowerCase();

  return normalized
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystack.includes(token));
}

/**
 * Curated MCP server gallery, styled after the Skill Store cards.
 * 内置 MCP 服务目录，样式对齐 Skill Store 卡片。
 */
export function McpMarketView({
  error,
  isLoading = false,
  remoteTemplates = [],
  searchQuery = "",
  scrollPosition,
  templates,
  sources,
  selectedSourceId,
  installedServers,
  hasMore = false,
  isLoadingMore = false,
  totalCount,
  totalCountIsLowerBound = false,
  onInstall,
  onCheckUpdate,
  onUpdate,
  onLoadMore,
  onRefresh,
  onSearchChange,
  onAddressInstalled,
  onOpenManualCreate,
}: McpMarketViewProps) {
  const { t } = useTranslation();
  const [selectedTemplate, setSelectedTemplate] =
    useState<McpMarketTemplate | null>(null);
  const [searchDraft, setSearchDraft] = useState(searchQuery);
  const [trustFilter, setTrustFilter] = useState<"all" | "curated">("all");
  const [isSharePickerOpen, setIsSharePickerOpen] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldContinueLoadingRef = useRef(false);

  const sharePickerItems = useMemo(
    () =>
      installedServers.map((server) => ({
        id: server.id,
        title: server.displayName || server.name,
        description: server.description,
        meta: server.transport,
      })),
    [installedServers],
  );

  useEffect(() => {
    setSearchDraft(searchQuery);
    shouldContinueLoadingRef.current = false;
  }, [searchQuery]);

  useEffect(() => {
    shouldContinueLoadingRef.current = false;
  }, [selectedSourceId]);

  const selectedSource = useMemo(
    () =>
      sources.find((source) => source.id === selectedSourceId) ??
      sources[0] ??
      null,
    [selectedSourceId, sources],
  );
  const isOfficialSource = selectedSource?.id === OFFICIAL_MCP_SOURCE_ID;
  const fallbackTemplates = useMemo(() => {
    if (!selectedSource || !isOfficialSource) {
      return [];
    }
    return templates.filter(
      (template) => template.source?.id === selectedSource.id,
    );
  }, [isOfficialSource, selectedSource, templates]);
  const localVisibleTemplates = useMemo(
    () =>
      fallbackTemplates.filter((template) =>
        matchesTemplateSearch(template, searchQuery),
      ),
    [fallbackTemplates, searchQuery],
  );
  const officialMergedTemplates = useMemo(() => {
    if (trustFilter === "curated") {
      return localVisibleTemplates;
    }
    const merged: McpMarketTemplate[] = [...localVisibleTemplates];
    const seenIds = new Set(merged.map((item) => item.id));
    for (const remoteItem of remoteTemplates) {
      if (seenIds.has(remoteItem.id)) {
        continue;
      }
      if (!matchesTemplateSearch(remoteItem, searchQuery)) {
        continue;
      }
      seenIds.add(remoteItem.id);
      merged.push(remoteItem);
    }
    return merged;
  }, [localVisibleTemplates, remoteTemplates, searchQuery, trustFilter]);
  let visibleTemplates = remoteTemplates;
  if (isOfficialSource) {
    visibleTemplates = officialMergedTemplates;
  }
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || !scrollPosition) return;
    const saved = scrollPosition.current;
    const scrollTop =
      saved?.sourceId === selectedSourceId && saved.searchQuery === searchQuery
        ? saved.scrollTop
        : 0;
    scrollPosition.current = {
      sourceId: selectedSourceId,
      searchQuery,
      scrollTop,
    };
    container.scrollTop = scrollTop;
  }, [scrollPosition, searchQuery, selectedSourceId, visibleTemplates.length]);
  const storeTitle = getMcpMarketSourceLabel(selectedSource, t);
  const storeSubtitle = getMcpMarketSourceDescription(selectedSource, t);
  const totalCountLabel =
    typeof totalCount === "number"
      ? `${totalCount}${totalCountIsLowerBound ? "+" : ""}`
      : null;
  const countTitle = totalCountLabel
    ? t("mcp.remoteStoreTotalCount", "{{total}} MCP servers", {
        total: totalCountLabel,
      })
    : t("mcp.remoteStoreCount", "{{count}} MCP servers", {
        count: visibleTemplates.length,
      });
  const loadedProgressLabel = totalCountLabel
    ? t("mcp.remoteStoreLoadedCount", "Loaded {{loaded}} / {{total}}", {
        loaded: visibleTemplates.length,
        total: totalCountLabel,
      })
    : null;
  const emptyStoreHint = isOfficialSource
    ? t(
        "mcp.emptyOfficialStoreHint",
        "No MCP servers in the community store yet. Share your own MCP or browse other registries.",
      )
    : t(
        "mcp.emptyRemoteStoreHint",
        "No MCP servers are available from this source right now. Refresh or try a different search term.",
      );
  const shouldShowInitialLoading = isLoading && visibleTemplates.length === 0;
  const canLoadMore =
    hasMore && !isLoading && !isLoadingMore && Boolean(onLoadMore);
  const showRiskBanner = !isOfficialSource || trustFilter !== "curated";

  let allTrustButtonClass =
    "whitespace-nowrap shrink-0 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground";
  let curatedTrustButtonClass =
    "whitespace-nowrap shrink-0 rounded-md px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground";
  if (trustFilter === "all") {
    allTrustButtonClass =
      "whitespace-nowrap shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary";
  } else {
    curatedTrustButtonClass =
      "whitespace-nowrap shrink-0 rounded-md bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary";
  }
  const findInstalledServer = useCallback(
    (template: McpMarketTemplate) => {
      if (template.communityShareId) {
        const expectedSourceId = `community-share:${template.communityShareId}`;
        return installedServers.find(
          (server) =>
            server.source.type === "market" &&
            server.source.id === expectedSourceId,
        );
      }
      return (
        installedServers.find(
          (server) =>
            server.source.type === "market" && server.source.id === template.id,
        ) ?? installedServers.find((server) => server.name === template.name)
      );
    },
    [installedServers],
  );

  const submitSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSearchChange?.(searchDraft.trim());
  };
  const maybeLoadMore = useCallback(
    (
      target: HTMLDivElement | null = scrollContainerRef.current,
      markContinuation = false,
    ) => {
      if (!canLoadMore || !target || !onLoadMore) {
        return;
      }
      const remaining =
        target.scrollHeight - target.scrollTop - target.clientHeight;
      if (remaining <= 480) {
        if (markContinuation) {
          shouldContinueLoadingRef.current = true;
        }
        onLoadMore();
      }
    },
    [canLoadMore, onLoadMore],
  );
  const handleScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      // Keep this ephemeral: scrolling must not serialize the catalog cache to storage.
      if (scrollPosition?.current) {
        scrollPosition.current.scrollTop = event.currentTarget.scrollTop;
      }
      maybeLoadMore(event.currentTarget, true);
    },
    [maybeLoadMore, scrollPosition],
  );

  useEffect(() => {
    if (shouldContinueLoadingRef.current) {
      maybeLoadMore();
    }
  }, [maybeLoadMore, visibleTemplates.length]);

  const renderTemplateCard = (
    template: McpMarketTemplate,
    index: number,
  ): JSX.Element => {
    const installed = Boolean(findInstalledServer(template));
    const trust = normalizeMcpTrustLevel(
      template.source?.trustLevel ?? selectedSource?.trustLevel,
      isOfficialSource,
      template.source?.id ?? selectedSource?.id,
    );
    const sourceLabel = getMcpTemplateSourceLabel(template, selectedSource, t);

    let trailingControl: JSX.Element;
    if (installed) {
      trailingControl = (
        <div
          className="p-1.5 text-green-500"
          title={t("common.installed", "Installed")}
        >
          <CheckIcon aria-hidden="true" className="w-4 h-4" />
        </div>
      );
    } else {
      trailingControl = (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            setSelectedTemplate(template);
          }}
          aria-label={t("common.install", "Install")}
          className="p-1.5 text-muted-foreground hover:text-primary hover:bg-primary/10 rounded-lg transition-all active:scale-press-in disabled:opacity-50"
          title={t("common.install", "Install")}
        >
          <PlusIcon aria-hidden="true" className="w-4 h-4" />
        </button>
      );
    }

    return (
      <div
        key={template.id}
        style={{
          animationDelay: `${Math.min(index, 12) * 30}ms`,
          contentVisibility: "auto",
          containIntrinsicSize: "86px",
        }}
        className="group relative flex items-center gap-3 p-3.5 app-wallpaper-surface border border-border rounded-xl hover:border-primary/40 transition-all animate-in fade-in slide-in-from-bottom-2 hover:shadow-md"
      >
        <button
          type="button"
          aria-label={`${t("common.viewDetail", "View detail")}: ${template.displayName}`}
          onClick={() => {
            setSelectedTemplate(template);
          }}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <ServerIcon className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h4 className="font-semibold text-sm text-foreground truncate group-hover:text-primary transition-colors">
              {template.displayName}
            </h4>
            <p className="text-[11px] text-muted-foreground truncate mt-0.5">
              {template.description}
            </p>
            <p className="mt-1 text-[10px] text-muted-foreground/80 truncate">
              {sourceLabel}
            </p>
            {template.communityShareId && (
              <div
                data-testid={`mcp-store-community-meta-${template.id}`}
                className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground"
              >
                {template.author && (
                  <span className="truncate">{template.author}</span>
                )}
                {typeof template.likeCount === "number" && (
                  <span className="inline-flex items-center gap-0.5">
                    <HeartIcon aria-hidden="true" className="h-3 w-3" />
                    {template.likeCount}
                  </span>
                )}
                {typeof template.useCount === "number" && (
                  <span>
                    {t("communityShare.engagement.usesCount", {
                      count: template.useCount,
                      defaultValue: "{{count}} uses",
                    })}
                  </span>
                )}
              </div>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-1">
              <MarketTrustBadge
                trust={trust}
                sourceLabel={sourceLabel}
                testId={`mcp-store-card-trust-${template.id}`}
              />
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
                {template.transport}
              </span>
              {template.tags.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                >
                  {tag}
                </span>
              ))}
            </div>
          </div>
        </button>

        <div className="shrink-0">{trailingControl}</div>
      </div>
    );
  };

  return (
    <div className="flex-1 flex flex-col h-full app-wallpaper-section overflow-hidden">
      <div className="px-5 py-4 border-b border-border shrink-0 app-wallpaper-panel-strong z-10 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-52 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold leading-snug">
                {storeTitle}
              </h2>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              {storeSubtitle}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="mcp-store-share-trigger"
              onClick={() => {
                setIsSharePickerOpen(true);
              }}
              className="h-9 rounded-xl font-medium whitespace-nowrap shrink-0"
            >
              <UploadCloudIcon
                aria-hidden="true"
                className="h-4 w-4 shrink-0"
              />
              <span>
                {t("communityShare.storeEntry.shareMcp", {
                  defaultValue: "Share my MCP",
                })}
              </span>
            </Button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-xl border border-border bg-background/60 px-3 text-xs font-medium text-muted-foreground transition hover:border-primary/40 hover:text-primary disabled:opacity-50"
            >
              <RefreshCwIcon
                className={`h-4 w-4 shrink-0 ${isLoading ? "animate-spin" : ""}`}
              />
              {t("common.refresh", "Refresh")}
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isOfficialSource && (
            <div
              role="group"
              aria-label={t("mcp.source", "Source")}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-background/60 p-0.5"
            >
              <button
                type="button"
                data-testid="mcp-store-trust-all"
                aria-pressed={trustFilter === "all"}
                onClick={() => {
                  setTrustFilter("all");
                }}
                className={allTrustButtonClass}
              >
                {t("promptStore.filterAllTrust", "All")}
              </button>
              <button
                type="button"
                data-testid="mcp-store-trust-curated"
                aria-pressed={trustFilter === "curated"}
                onClick={() => {
                  setTrustFilter("curated");
                }}
                className={curatedTrustButtonClass}
              >
                {t("marketTrust.curated", "Curated")}
              </button>
            </div>
          )}
          <form onSubmit={submitSearch} className="relative min-w-48 flex-1">
            <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder={t(
                "mcp.addressInstall.searchPlaceholder",
                "Search MCP or paste GitHub / PyPI / npm URL",
              )}
              aria-label={t("mcp.searchStore", "Search MCP servers...")}
              className="h-9 w-full rounded-xl border border-border bg-background/60 pl-9 pr-9 text-xs outline-none transition focus:border-primary/50 focus:ring-2 focus:ring-primary/10"
            />
            {searchDraft ? (
              <button
                type="button"
                onClick={() => {
                  setSearchDraft("");
                  onSearchChange?.("");
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={t("common.clear", "Clear")}
              >
                ×
              </button>
            ) : null}
          </form>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {isLoading ? (
              <span className="inline-flex items-center gap-1 whitespace-nowrap">
                <Loader2Icon className="h-3 w-3 animate-spin" />
                {t("mcp.loadingRemoteStore", "Loading remote MCP catalog...")}
              </span>
            ) : (
              <span className="whitespace-nowrap">{countTitle}</span>
            )}
            {!isLoading && loadedProgressLabel ? (
              <span className="whitespace-nowrap rounded-full border border-border bg-muted px-2 py-0.5">
                {loadedProgressLabel}
              </span>
            ) : null}
            {error && !isOfficialSource ? (
              <span className="text-destructive">
                {t(
                  "mcp.remoteStoreLoadFailed",
                  "Remote MCP catalog failed to load",
                )}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <McpAddressInstallCard
        input={searchDraft}
        onInstalled={async (result, options) => {
          await onAddressInstalled?.(result, options);
        }}
        onOpenManualCreate={onOpenManualCreate}
      />

      <div
        ref={scrollContainerRef}
        data-testid="mcp-store-scroll"
        className="flex-1 overflow-y-auto p-6 space-y-8"
        onScroll={handleScroll}
      >
        {shouldShowInitialLoading ? (
          <div className="flex min-h-80 flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-muted/20 px-6 py-20 text-center text-muted-foreground">
            <Loader2Icon className="mb-4 h-10 w-10 animate-spin opacity-60" />
            <h3 className="mb-2 text-lg font-semibold text-foreground">
              {t("mcp.loadingRemoteStore", "Loading remote MCP catalog...")}
            </h3>
          </div>
        ) : visibleTemplates.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-border bg-card px-6 py-20 text-center text-muted-foreground">
            <StoreIcon className="mb-4 h-12 w-12 opacity-25" />
            <h3 className="mb-2 text-lg font-semibold text-foreground">
              {t("mcp.emptyStore", "No MCP servers")}
            </h3>
            <p className="max-w-md text-sm">{emptyStoreHint}</p>
            <Button
              variant="primary"
              size="sm"
              data-testid="mcp-store-empty-share-button"
              onClick={() => {
                setIsSharePickerOpen(true);
              }}
              className="mt-4 rounded-lg font-medium"
            >
              <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.storeEntry.shareMcp", {
                  defaultValue: "Share my MCP",
                })}
              </span>
            </Button>
          </div>
        ) : (
          <div className="space-y-6">
            {showRiskBanner && (
              <MarketUnreviewedBanner
                variant="executable"
                testId="mcp-store-risk-banner"
              />
            )}
            <section data-testid="mcp-store-catalog-section">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {visibleTemplates.map((template, index) =>
                  renderTemplateCard(template, index),
                )}
              </div>
            </section>
          </div>
        )}
        {visibleTemplates.length > 0 && (hasMore || isLoadingMore) ? (
          <div className="flex flex-col items-center gap-2 pt-1">
            <button
              type="button"
              data-testid="mcp-store-load-more"
              onClick={onLoadMore}
              disabled={!hasMore || isLoading || isLoadingMore}
              className="inline-flex min-w-32 items-center justify-center gap-2 rounded-lg border border-border bg-background/70 px-4 py-2 text-xs font-medium text-muted-foreground transition hover:border-primary/40 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isLoadingMore ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : null}
              {isLoadingMore
                ? t("mcp.storeLoadingMore", "Loading more...")
                : t("mcp.loadMoreStoreServers", "Load more")}
            </button>
            <p className="text-[11px] text-muted-foreground">
              {t("mcp.storeScrollLoadHint", "Scroll down to load more")}
            </p>
          </div>
        ) : null}
      </div>

      {selectedTemplate ? (
        <McpMarketDetailModal
          template={selectedTemplate}
          installedServer={findInstalledServer(selectedTemplate)}
          onInstall={onInstall}
          onCheckUpdate={onCheckUpdate}
          onUpdate={onUpdate}
          onClose={() => setSelectedTemplate(null)}
        />
      ) : null}
      <StoreShareLauncher
        kind="mcp"
        isPickerOpen={isSharePickerOpen}
        pickerTitle={t("communityShare.picker.mcpTitle", {
          defaultValue: "Select an MCP server to share",
        })}
        pickerSubtitle={t("communityShare.picker.mcpSubtitle", {
          defaultValue: "Secrets and tokens are automatically stripped before upload.",
        })}
        pickerEmptyText={t("communityShare.picker.mcpEmpty", {
          defaultValue: "No local MCP servers found yet.",
        })}
        items={sharePickerItems}
        onClosePicker={() => {
          setIsSharePickerOpen(false);
        }}
      />
    </div>
  );
}
