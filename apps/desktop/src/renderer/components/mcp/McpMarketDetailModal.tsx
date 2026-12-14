import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  XIcon,
} from "lucide-react";
import type {
  CommunityShareMcpInputSpec,
  CommunityShareRemotePreview,
} from "@prompthub/shared/types";
import type {
  McpMarketTemplate,
  McpMarketUpdateCheck,
  McpMarketUpdateResult,
  McpServerConfig,
  McpTransport,
} from "@prompthub/shared/types/mcp";
import { useMcpStore } from "../../stores/mcp.store";
import { copyTextToClipboard } from "../../utils/clipboard";
import { CommunityShareEngagementBar } from "../community-share/CommunityShareEngagementBar";
import {
  getShareErrorMessage,
  mapShareInputSpecsToEnvVariables,
  splitShareMcpInputValues,
} from "../community-share/community-share-utils";
import { McpAddressEnvFields } from "./McpAddressEnvFields";
import {
  MarketTrustBadge,
  normalizeMcpTrustLevel,
} from "../ui/MarketTrustBadge";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import {
  getMcpTemplateSourceLabel,
  OFFICIAL_MCP_SOURCE_ID,
} from "./mcp-market-labels";

interface McpMarketDetailModalProps {
  installedServer?: McpServerConfig;
  template: McpMarketTemplate;
  onClose: () => void;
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
}

function buildTemplateConfig(template: McpMarketTemplate): string {
  const config =
    template.transport === "stdio"
      ? {
          command: template.command ?? "",
          args: template.args ?? [],
          cwd: template.cwd || undefined,
          env: template.env,
        }
      : {
          type: template.transport,
          url: template.url ?? "",
          headers: template.headers,
        };

  return JSON.stringify(
    {
      mcpServers: {
        [template.name]: Object.fromEntries(
          Object.entries(config).filter(
            ([, value]) =>
              value !== undefined &&
              (!Array.isArray(value) || value.length > 0) &&
              (typeof value !== "object" ||
                value === null ||
                Object.keys(value).length > 0),
          ),
        ),
      },
    },
    null,
    2,
  );
}

function formatInstallCommand(template: McpMarketTemplate): string {
  if (template.transport !== "stdio") {
    return template.url ?? "";
  }

  return [template.command, ...(template.args ?? [])].filter(Boolean).join(" ");
}

function getInstallLabel(
  template: McpMarketTemplate,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (template.transport !== "stdio") {
    return t("mcp.remoteEndpoint", "Remote endpoint");
  }

  return t("mcp.installCommand", "Install command");
}

function getEnvDescription(
  name: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  const normalized = name.toUpperCase();
  const descriptions: Record<string, string> = {
    GITHUB_PERSONAL_ACCESS_TOKEN: t(
      "mcp.envDescriptions.githubPat",
      "GitHub Personal Access Token used to read repositories, issues, pull requests, and code search results.",
    ),
    SLACK_BOT_TOKEN: t(
      "mcp.envDescriptions.slackBotToken",
      "Slack bot token used to access workspace channels and messages.",
    ),
    SLACK_TEAM_ID: t(
      "mcp.envDescriptions.slackTeamId",
      "Slack workspace/team ID that scopes which workspace the MCP server connects to.",
    ),
    AMAP_MAPS_API_KEY: t(
      "mcp.envDescriptions.amapKey",
      "AMap/Gaode API key used for maps, routes, location, and geocoding tools.",
    ),
    BRAVE_API_KEY: t(
      "mcp.envDescriptions.braveKey",
      "Brave Search API key used for web and local search requests.",
    ),
    GOOGLE_MAPS_API_KEY: t(
      "mcp.envDescriptions.googleMapsKey",
      "Google Maps API key used for geocoding, place search, and directions.",
    ),
    FIRECRAWL_API_KEY: t(
      "mcp.envDescriptions.firecrawlKey",
      "Firecrawl API key used for web scraping and page extraction.",
    ),
    MYSQL_HOST: t(
      "mcp.envDescriptions.mysqlHost",
      "MySQL server host address.",
    ),
    MYSQL_PORT: t("mcp.envDescriptions.mysqlPort", "MySQL server port."),
    MYSQL_USER: t(
      "mcp.envDescriptions.mysqlUser",
      "MySQL username used by the MCP server.",
    ),
    MYSQL_PASSWORD: t(
      "mcp.envDescriptions.mysqlPassword",
      "MySQL password used by the MCP server.",
    ),
    MYSQL_DATABASE: t(
      "mcp.envDescriptions.mysqlDatabase",
      "Default MySQL database to query.",
    ),
  };

  return (
    descriptions[normalized] ??
    t(
      "mcp.envDescriptions.generic",
      "{{name}} value required by this MCP server.",
      { name },
    )
  );
}

function getPlaceholderDescriptions(
  values: string[],
  t: ReturnType<typeof useTranslation>["t"],
): Array<{ name: string; description: string }> {
  return values
    .filter((value) => /^<[^>]+>$/.test(value))
    .map((value) => ({
      name: value,
      description: t(
        "mcp.placeholderValueHint",
        "Replace {{name}} with a real value before installing or running this MCP server.",
        { name: value },
      ),
    }));
}

function DetailRow({ label, value }: { label: string; value?: string }) {
  if (!value) {
    return null;
  }

  return (
    <div className="min-w-0 rounded-xl border border-border bg-muted/20 px-3 py-2">
      <div className="text-[11px] font-medium text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 break-words font-mono text-xs text-foreground">
        {value}
      </div>
    </div>
  );
}

/**
 * MCP Store detail modal. Mirrors the Skill Store interaction: clicking a
 * store card opens details first, while install is an explicit action.
 */
export function McpMarketDetailModal({
  installedServer,
  template,
  onClose,
  onInstall,
  onCheckUpdate,
  onUpdate,
}: McpMarketDetailModalProps) {
  const { t } = useTranslation();
  const [isInstalling, setIsInstalling] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<McpMarketUpdateCheck | null>(
    null,
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState(false);
  const [communityPreview, setCommunityPreview] =
    useState<CommunityShareRemotePreview | null>(null);
  const [isLoadingCommunityPreview, setIsLoadingCommunityPreview] =
    useState(false);
  const [communityPreviewError, setCommunityPreviewError] = useState<
    string | null
  >(null);
  const [communityInstallError, setCommunityInstallError] = useState<
    string | null
  >(null);
  const [mcpFieldValues, setMcpFieldValues] = useState<Record<string, string>>(
    {},
  );
  const [revealedMcpKeys, setRevealedMcpKeys] = useState<
    Record<string, boolean>
  >({});
  const [missingMcpKeys, setMissingMcpKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const isCommunityShare = Boolean(template.communityShareId);
  const expectedCommunitySourceId = template.communityShareId
    ? `community-share:${template.communityShareId}`
    : null;
  const effectiveInstalledServer = isCommunityShare
    ? installedServer !== undefined &&
      installedServer.source.type === "market" &&
      installedServer.source.id === expectedCommunitySourceId
      ? installedServer
      : undefined
    : installedServer;
  const isInstalled = Boolean(effectiveInstalledServer);

  useEffect(() => {
    setCommunityPreview(null);
    setCommunityPreviewError(null);
    setCommunityInstallError(null);
    setMcpFieldValues({});
    setRevealedMcpKeys({});
    setMissingMcpKeys(new Set());

    const shareId = template.communityShareId;
    if (
      !shareId ||
      typeof window.api?.communityShare?.fetchSharePreview !== "function"
    ) {
      setIsLoadingCommunityPreview(false);
      return;
    }

    let active = true;
    setIsLoadingCommunityPreview(true);
    void window.api.communityShare
      .fetchSharePreview("mcp", shareId)
      .then((preview) => {
        if (active) {
          setCommunityPreview(preview);
        }
      })
      .catch((error) => {
        if (active) {
          setCommunityPreviewError(
            getShareErrorMessage(
              error,
              t(
                "communityShare.import.loadFailed",
                "Could not load community MCP details.",
              ),
            ),
          );
        }
      })
      .finally(() => {
        if (active) {
          setIsLoadingCommunityPreview(false);
        }
      });

    return () => {
      active = false;
    };
  }, [t, template.communityShareId]);

  const effectiveTemplate = useMemo((): McpMarketTemplate => {
    if (!communityPreview || communityPreview.payload.kind !== "mcp") {
      return template;
    }
    const payload = communityPreview.payload;
    let transport: McpTransport = "stdio";
    if (payload.transport === "http") {
      transport = "streamable-http";
    } else if (payload.transport === "sse") {
      transport = "sse";
    }

    let mergedTags = template.tags;
    if (payload.tags.length > 0) {
      mergedTags = payload.tags;
    }

    return {
      ...template,
      version: String(communityPreview.version),
      name: payload.name || template.name,
      displayName: communityPreview.title || template.displayName,
      description: communityPreview.description || template.description,
      transport,
      command: payload.command,
      args: payload.args,
      url: payload.url,
      env: payload.envPlaceholders,
      headers: payload.headerPlaceholders,
      tags: mergedTags,
      author: communityPreview.author || template.author,
      license: communityPreview.license || template.license,
      likeCount: communityPreview.likes,
      useCount: communityPreview.uses,
    };
  }, [communityPreview, template]);

  const communityInputSpecs = useMemo((): CommunityShareMcpInputSpec[] => {
    if (communityPreview && communityPreview.payload.kind === "mcp") {
      return communityPreview.payload.inputSpecs;
    }
    if (!isCommunityShare || !template.requiredEnv) {
      return [];
    }
    return template.requiredEnv.map((req) => {
      let target: "env" | "header" = "env";
      if (req.source === "headers") {
        target = "header";
      }
      return {
        key: req.name,
        target,
        placeholder: req.placeholder ?? `<${req.name}>`,
        description: req.description,
        required: req.required,
        sensitive: true,
      };
    });
  }, [communityPreview, isCommunityShare, template.requiredEnv]);

  const communityEnvVariables = useMemo(
    () => mapShareInputSpecsToEnvVariables(communityInputSpecs),
    [communityInputSpecs],
  );
  const isCommunityBlocked = Boolean(communityPreview?.blocked);
  const templateTrust = normalizeMcpTrustLevel(
    effectiveTemplate.source?.trustLevel,
    effectiveTemplate.source?.id === OFFICIAL_MCP_SOURCE_ID,
    effectiveTemplate.source?.id,
  );
  const configContent = useMemo(
    () => buildTemplateConfig(effectiveTemplate),
    [effectiveTemplate],
  );
  const installCommand = useMemo(
    () => formatInstallCommand(effectiveTemplate),
    [effectiveTemplate],
  );
  const installLabel = getInstallLabel(effectiveTemplate, t);
  const envKeys = Object.keys(effectiveTemplate.env ?? {}).join("\n");
  const headerKeys = Object.keys(effectiveTemplate.headers ?? {}).join("\n");
  const requiredEnvEntries = useMemo(
    () =>
      Object.keys(effectiveTemplate.env ?? {}).map((name) => ({
        name,
        description: getEnvDescription(name, t),
      })),
    [t, effectiveTemplate.env],
  );
  const placeholderEntries = useMemo(
    () =>
      getPlaceholderDescriptions(
        [
          ...(effectiveTemplate.args ?? []),
          effectiveTemplate.url ?? "",
          ...Object.values(effectiveTemplate.headers ?? {}),
        ],
        t,
      ),
    [t, effectiveTemplate.args, effectiveTemplate.headers, effectiveTemplate.url],
  );
  const hasConfigRequirements =
    communityInputSpecs.length > 0 ||
    requiredEnvEntries.length > 0 ||
    placeholderEntries.length > 0;

  const refreshUpdateCheck = useCallback(async () => {
    if (!effectiveInstalledServer) return;
    setIsCheckingUpdate(true);
    setUpdateError(null);
    try {
      const result = await onCheckUpdate(effectiveInstalledServer.id, template);
      setUpdateCheck(result);
    } catch (error) {
      console.error("Failed to check MCP market update", error);
      setUpdateError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsCheckingUpdate(false);
    }
  }, [effectiveInstalledServer, onCheckUpdate, template]);

  useEffect(() => {
    setUpdateCheck(null);
    setUpdateError(null);
    if (effectiveInstalledServer && !isCommunityShare) {
      void refreshUpdateCheck();
    }
  }, [effectiveInstalledServer, isCommunityShare, refreshUpdateCheck]);

  const verifiedCommunityUpdateTargetId =
    isCommunityShare &&
    effectiveInstalledServer !== undefined &&
    communityPreview?.existingImport?.hasUpdate === true &&
    communityPreview.existingImport.assetId === effectiveInstalledServer.id
      ? effectiveInstalledServer.id
      : undefined;

  const handleCommunityInstall = async (
    mode: "create" | "update",
  ): Promise<void> => {
    const shareId = template.communityShareId;
    if (
      !shareId ||
      isInstalling ||
      isCommunityBlocked ||
      typeof window.api?.communityShare?.importShare !== "function"
    ) {
      return;
    }
    if (mode === "update" && !verifiedCommunityUpdateTargetId) {
      return;
    }

    const split = splitShareMcpInputValues(communityInputSpecs, mcpFieldValues);
    if (split.missingKeys.size > 0) {
      setMissingMcpKeys(split.missingKeys);
      setCommunityInstallError(
        t(
          "communityShare.import.missingMcpRequired",
          "Please fill in all required local environment variables or headers before installing.",
        ),
      );
      return;
    }

    setMissingMcpKeys(new Set());
    setCommunityInstallError(null);
    setIsInstalling(true);
    try {
      await window.api.communityShare.importShare({
        kind: "mcp",
        shareId,
        mode,
        targetAssetId:
          mode === "update" ? verifiedCommunityUpdateTargetId : undefined,
        mcpEnvValues: split.envValues,
        mcpHeaderValues: split.headerValues,
      });
      await useMcpStore.getState().refreshLibrary();
      if (typeof window.api?.communityShare?.fetchSharePreview === "function") {
        const refreshedPreview = await window.api.communityShare
          .fetchSharePreview("mcp", shareId)
          .catch(() => null);
        if (refreshedPreview !== null) {
          setCommunityPreview(refreshedPreview);
        }
      }
    } catch (error) {
      setCommunityInstallError(
        getShareErrorMessage(
          error,
          t(
            "communityShare.import.importFailed",
            "Could not install community MCP server. Please try again.",
          ),
        ),
      );
    } finally {
      setIsInstalling(false);
    }
  };

  const handleInstall = async () => {
    if (isCommunityShare) {
      await handleCommunityInstall("create");
      return;
    }
    if (isInstalled || isInstalling) {
      return;
    }

    setIsInstalling(true);
    try {
      await onInstall(template);
    } finally {
      setIsInstalling(false);
    }
  };

  const handleUpdate = async (force: boolean) => {
    if (!effectiveInstalledServer || isUpdating) return;
    setIsUpdating(true);
    setUpdateError(null);
    try {
      await onUpdate(effectiveInstalledServer.id, template, force);
      await refreshUpdateCheck();
    } catch (error) {
      console.error("Failed to update MCP market server", error);
      setUpdateError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsUpdating(false);
    }
  };

  const updateStatusText = updateCheck
    ? {
        "up-to-date": t("mcp.marketUpToDate", "Up to date"),
        "update-available": t("mcp.marketUpdateAvailable", "Update available"),
        "local-modified": t(
          "mcp.marketLocalModified",
          "Local configuration differs; upstream has not changed",
        ),
        conflict: t(
          "mcp.marketUpdateConflict",
          "Local configuration and upstream both changed",
        ),
        "legacy-review": t(
          "mcp.marketLegacyReview",
          "Installed before update tracking; review before replacing",
        ),
        "source-mismatch": t(
          "mcp.marketSourceMismatch",
          "Installed item belongs to another source",
        ),
      }[updateCheck.status]
    : null;
  const canApplyCommunityUpdate = verifiedCommunityUpdateTargetId !== undefined;
  const canApplySafeUpdate =
    canApplyCommunityUpdate || updateCheck?.status === "update-available";
  const canForceUpdate =
    updateCheck?.status === "conflict" ||
    updateCheck?.status === "legacy-review";

  const handleCopy = async () => {
    await copyTextToClipboard(configContent);
    setCopyStatus(true);
    window.setTimeout(() => setCopyStatus(false), 1600);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4 py-8"
      role="dialog"
      aria-modal="true"
      aria-label={template.displayName}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[min(820px,calc(100vh-4rem))] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-border px-6 py-5">
          <div className="flex min-w-0 items-start gap-4">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <ServerIcon className="h-7 w-7" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-xl font-bold text-foreground">
                  {template.displayName}
                </h2>
                {isInstalled ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600">
                    <CheckIcon className="h-3 w-3" aria-hidden="true" />
                    {t("common.installed", "Installed")}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
                {template.description}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <span className="rounded-full bg-primary/10 px-2 py-1 text-xs font-medium text-primary">
                  {template.transport}
                </span>
                {template.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full bg-muted px-2 py-1 text-xs font-medium text-muted-foreground"
                  >
                    {tag}
                  </span>
                ))}
              </div>
              {isInstalled ? (
                <div
                  className="mt-3 text-xs text-muted-foreground"
                  role="status"
                >
                  {isCheckingUpdate
                    ? t("mcp.checkingMarketUpdate", "Checking for updates...")
                    : updateError
                      ? t("mcp.marketCheckFailed", "Update check failed")
                      : updateStatusText}
                </div>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label={t("common.close", "Close")}
            title={t("common.close", "Close")}
          >
            <XIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-6">
          <div data-testid="mcp-market-detail-content" className="space-y-5">
            <MarketUnreviewedBanner
              variant="executable"
              compact
              testId="mcp-detail-risk-banner"
            />
            <section className="space-y-3">
              <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                <BookOpenIcon className="h-4 w-4" aria-hidden="true" />
                {t("mcp.overview", "Overview")}
              </h3>
              <div className="rounded-2xl border border-border app-wallpaper-surface p-4">
                <div className="space-y-4">
                  <div>
                    <div className="text-[11px] font-medium text-muted-foreground">
                      {t("mcp.whatItDoes", "What it does")}
                    </div>
                    <p className="mt-1 text-sm leading-6 text-foreground/85">
                      {template.description}
                    </p>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium text-muted-foreground">
                      {t("mcp.useCases", "Use cases")}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {template.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded-full bg-muted px-2 py-1 text-xs font-medium text-muted-foreground"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  </div>
                  {installCommand ? (
                    <div>
                      <div className="text-[11px] font-medium text-muted-foreground">
                        {installLabel}
                      </div>
                      <div className="mt-1 break-words rounded-xl bg-muted/50 px-3 py-2 font-mono text-xs text-foreground">
                        {installCommand}
                      </div>
                      <p className="mt-2 text-xs leading-5 text-muted-foreground">
                        {t(
                          "mcp.installExplanation",
                          "PromptHub imports this template into My MCP, then distributes the generated MCP JSON/TOML to selected agent platforms.",
                        )}
                      </p>
                    </div>
                  ) : null}
                </div>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                <KeyRoundIcon className="h-4 w-4" aria-hidden="true" />
                {t("mcp.configuration", "Configuration")}
              </h3>
              <div className="rounded-2xl border border-border app-wallpaper-surface p-4">
                {isCommunityShare && isLoadingCommunityPreview && (
                  <div className="mb-3 inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                    <span>
                      {t(
                        "communityShare.import.loading",
                        "Loading sanitized community configuration...",
                      )}
                    </span>
                  </div>
                )}
                {communityPreviewError && (
                  <div
                    role="alert"
                    className="mb-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
                  >
                    {communityPreviewError}
                  </div>
                )}
                {communityPreview && communityPreview.safetyIssues.length > 0 && (
                  <div className="mb-3 space-y-2">
                    {communityPreview.safetyIssues.map((issue) => (
                      <div
                        key={`${issue.code}-${issue.message}`}
                        className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                      >
                        <AlertTriangleIcon
                          aria-hidden="true"
                          className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        />
                        <span>{issue.message}</span>
                      </div>
                    ))}
                  </div>
                )}
                {isCommunityShare && communityEnvVariables.length > 0 ? (
                  <div data-testid="mcp-community-input-fields" className="space-y-3">
                    <McpAddressEnvFields
                      variables={communityEnvVariables}
                      values={mcpFieldValues}
                      revealedKeys={revealedMcpKeys}
                      missingRequiredNames={missingMcpKeys}
                      disabled={isInstalling}
                      onChangeValue={(key, value) => {
                        setMcpFieldValues((prev) => ({ ...prev, [key]: value }));
                        setMissingMcpKeys((prev) => {
                          if (!prev.has(key)) {
                            return prev;
                          }
                          const next = new Set(prev);
                          next.delete(key);
                          return next;
                        });
                        setCommunityInstallError(null);
                      }}
                      onToggleReveal={(key) => {
                        setRevealedMcpKeys((prev) => ({
                          ...prev,
                          [key]: !prev[key],
                        }));
                      }}
                    />
                  </div>
                ) : hasConfigRequirements ? (
                  <div className="space-y-4">
                    {requiredEnvEntries.length > 0 ? (
                      <div className="space-y-2">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          {t(
                            "mcp.requiredVariables",
                            "Required environment variables",
                          )}
                        </div>
                        {requiredEnvEntries.map((entry) => (
                          <div
                            key={entry.name}
                            className="rounded-xl border border-border bg-background px-3 py-2"
                          >
                            <div className="font-mono text-xs font-semibold text-foreground">
                              {entry.name}
                            </div>
                            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                              {entry.description}
                            </p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {placeholderEntries.length > 0 ? (
                      <div className="space-y-2">
                        <div className="text-[11px] font-medium text-muted-foreground">
                          {t("mcp.requiredValues", "Required values")}
                        </div>
                        {placeholderEntries.map((entry) => (
                          <div
                            key={entry.name}
                            className="rounded-xl border border-border bg-background px-3 py-2"
                          >
                            <div className="font-mono text-xs font-semibold text-foreground">
                              {entry.name}
                            </div>
                            <p className="mt-1 text-xs leading-5 text-muted-foreground">
                              {entry.description}
                            </p>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-sm leading-6 text-muted-foreground">
                    {t(
                      "mcp.noExtraConfigRequired",
                      "No API key or extra value is required for this template. Install it, then adjust paths or permissions if the target platform asks for them.",
                    )}
                  </p>
                )}
              </div>
            </section>

            <section
              data-testid="mcp-market-source-section"
              className="space-y-3"
            >
              <h3 className="text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                {t("mcp.sourceMarket", "Imported from MCP Store")}
              </h3>
              <div className="rounded-2xl border border-border app-wallpaper-surface p-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  {template.homepage ? (
                    <a
                      href={template.homepage}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-border text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <ExternalLinkIcon
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                      {t("mcp.officialLink", "Official link")}
                    </a>
                  ) : null}

                  {template.documentationUrl &&
                  template.documentationUrl !== template.homepage ? (
                    <a
                      href={template.documentationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-border text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <ExternalLinkIcon
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                      {t("mcp.documentation", "Documentation")}
                    </a>
                  ) : null}

                  {template.repository &&
                  template.repository !== template.homepage ? (
                    <a
                      href={template.repository}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-border text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <ExternalLinkIcon
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                      {t("mcp.repository", "Repository")}
                    </a>
                  ) : null}
                </div>
                <div className="mt-3 rounded-xl border border-border bg-background px-3 py-2">
                  <div className="break-words font-mono text-xs text-foreground/80">
                    {template.source?.url || template.homepage || template.id}
                  </div>
                  {templateTrust === "curated" && (
                    <div className="mt-2">
                      <MarketTrustBadge
                        trust={templateTrust}
                        sourceLabel={getMcpTemplateSourceLabel(template, null, t)}
                        size="md"
                        testId="mcp-detail-trust-badge"
                      />
                    </div>
                  )}
                </div>
              </div>
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                {t("skill.metadata", "Metadata")}
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <DetailRow
                  label={t("mcp.name", "Name")}
                  value={effectiveTemplate.name}
                />
                <DetailRow
                  label={t("mcp.transport", "Transport")}
                  value={effectiveTemplate.transport}
                />
                <DetailRow
                  label={t("mcp.source", "Source")}
                  value={getMcpTemplateSourceLabel(effectiveTemplate, null, t)}
                />
                <DetailRow
                  label={t("promptStore.detailAuthor", "Author")}
                  value={effectiveTemplate.author}
                />
                <DetailRow
                  label={t("promptStore.detailLicense", "License")}
                  value={effectiveTemplate.license}
                />
                <DetailRow
                  label={t("mcp.runtime", "Runtime")}
                  value={effectiveTemplate.runtime}
                />
                <DetailRow
                  label={t("common.version", "Version")}
                  value={effectiveTemplate.version}
                />
                <DetailRow
                  label={t("mcp.packageOrScript", "Package / Script")}
                  value={effectiveTemplate.packageName}
                />
                <DetailRow
                  label={t("mcp.command", "Command")}
                  value={installCommand}
                />
                <DetailRow
                  label={t("mcp.env", "Environment")}
                  value={envKeys}
                />
                <DetailRow
                  label={t("mcp.headers", "Headers")}
                  value={headerKeys}
                />
              </div>
            </section>

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                  {t("common.content", "Source")}
                </h3>
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent/50 px-3 py-1.5 text-xs transition-colors hover:bg-accent"
                >
                  {copyStatus ? (
                    <CheckIcon
                      className="h-3.5 w-3.5 text-green-500"
                      aria-hidden="true"
                    />
                  ) : (
                    <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copyStatus
                    ? t("skill.copied", "Copied")
                    : t("mcp.copyConfig", "Copy config")}
                </button>
              </div>
              <div className="overflow-hidden rounded-2xl border border-border app-wallpaper-panel">
                <pre className="max-h-[44vh] overflow-auto whitespace-pre-wrap break-words p-5 font-mono text-xs leading-5 text-foreground/80">
                  {configContent}
                </pre>
              </div>
            </section>
          </div>
        </div>

        <div
          data-testid="mcp-market-install-footer"
          className="shrink-0 space-y-3 border-t border-border p-5"
        >
          {template.communityShareId && (
            <CommunityShareEngagementBar
              kind="mcp"
              shareId={template.communityShareId}
              initialLikes={effectiveTemplate.likeCount}
              uses={effectiveTemplate.useCount}
            />
          )}
          {communityInstallError && (
            <div
              role="alert"
              data-testid="mcp-community-install-error"
              className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {communityInstallError}
            </div>
          )}
          <button
            type="button"
            data-testid="mcp-market-install-button"
            onClick={() => {
              if (!isInstalled) {
                void handleInstall();
              } else if (canApplyCommunityUpdate) {
                void handleCommunityInstall("update");
              } else if (canApplySafeUpdate) {
                void handleUpdate(false);
              } else if (canForceUpdate) {
                void handleUpdate(true);
              } else if (updateError) {
                void refreshUpdateCheck();
              }
            }}
            disabled={
              isInstalling ||
              isCheckingUpdate ||
              isUpdating ||
              (isCommunityShare && isCommunityBlocked) ||
              (isInstalled &&
                !canApplyCommunityUpdate &&
                !canApplySafeUpdate &&
                !canForceUpdate &&
                !updateError)
            }
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-white shadow-lg shadow-primary/20 transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isInstalling || isCheckingUpdate || isUpdating ? (
              <Loader2Icon
                className="h-4 w-4 animate-spin"
                aria-hidden="true"
              />
            ) : updateError ? (
              <RefreshCwIcon className="h-4 w-4" aria-hidden="true" />
            ) : isInstalled && !canApplySafeUpdate && !canForceUpdate ? (
              <CheckIcon className="h-4 w-4" aria-hidden="true" />
            ) : isInstalled ? (
              <RefreshCwIcon className="h-4 w-4" aria-hidden="true" />
            ) : (
              <PlusIcon className="h-4 w-4" aria-hidden="true" />
            )}
            {!isInstalled
              ? isInstalling
                ? t("skill.installing", "Installing...")
                : t("common.install", "Install")
              : isCheckingUpdate
                ? t("mcp.checkingMarketUpdate", "Checking for updates...")
                : isUpdating
                  ? t("mcp.updatingMarketMcp", "Updating...")
                  : updateError
                    ? t("mcp.retryMarketUpdateCheck", "Retry update check")
                    : canApplySafeUpdate
                      ? t("mcp.updateMarketMcp", "Update")
                      : canForceUpdate
                        ? t("mcp.updateMarketMcpAnyway", "Update anyway")
                        : updateStatusText ||
                          t("common.installed", "Installed")}
          </button>
        </div>
      </div>
    </div>
  );
}
