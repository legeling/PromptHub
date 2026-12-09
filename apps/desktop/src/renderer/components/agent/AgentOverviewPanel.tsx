import { useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CpuIcon,
  CuboidIcon,
  FileCogIcon,
  FolderOpenIcon,
  HistoryIcon,
  PaletteIcon,
  PlugIcon,
  ServerIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  AgentCapabilityStatus,
  ManagedAgentSummary,
} from "@prompthub/shared/types";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { AgentUsageBanner } from "./AgentUsageBanner";
import { isAgentRootDirMissing } from "./agent-install-display";
import {
  getAgentCapabilityGuidance,
  isPluginHarnessAgent,
  isSkillsOnlyAgent,
  type AgentWorkspaceNavigate,
} from "./agent-workspace-tabs";
import {
  useAgentAssetInventoryMap,
  type AgentAssetDomain,
  type AgentAssetInventory,
} from "./use-agent-asset-domain";

const OVERVIEW_ASSET_INVENTORY_OPTIONS = {
  validate: false,
} as const;

function isEnabled(status: AgentCapabilityStatus): boolean {
  return status === "supported" || status === "partial";
}

function assetDomainStatus(
  agent: ManagedAgentSummary,
  domain: AgentAssetDomain,
): AgentCapabilityStatus {
  if (
    domain === "plugins" &&
    isPluginHarnessAgent(agent) &&
    Boolean(agent.paths.profiles)
  ) {
    return agent.capabilities.assets.status;
  }
  if (domain === "rules" && Boolean(agent.paths.projectRules)) {
    return agent.capabilities.assets.status;
  }
  if (!agent.paths[domain]) {
    return "unsupported";
  }
  return agent.capabilities.assets.status;
}

function NavCellShell({
  icon: Icon,
  label,
  primary,
  primaryClassName,
  secondary,
  secondaryClassName,
  isBusy,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  primary: string;
  primaryClassName?: string;
  secondary?: string;
  secondaryClassName?: string;
  isBusy?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-busy={isBusy || undefined}
      className="flex items-start gap-3 rounded-md border border-border/70 bg-muted/15 px-4 py-3.5 text-left transition-colors hover:border-primary/40 hover:bg-accent"
    >
      <Icon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-semibold text-muted-foreground">
          {label}
        </span>
        <span
          className={`mt-1 block truncate text-sm font-semibold ${primaryClassName || "text-foreground"}`}
        >
          {primary}
        </span>
        {secondary ? (
          <span
            className={`mt-0.5 block truncate text-xs ${secondaryClassName || "text-muted-foreground"}`}
          >
            {secondary}
          </span>
        ) : null}
      </span>
      <ChevronRightIcon
        aria-hidden="true"
        className="mt-1 h-4 w-4 shrink-0 text-muted-foreground/60"
      />
    </button>
  );
}

interface UnavailableCapabilityItem {
  key: string;
  icon: LucideIcon;
  label: string;
  status: AgentCapabilityStatus;
}

function UnavailableCapabilityRow({
  icon: Icon,
  label,
  status,
}: {
  icon: LucideIcon;
  label: string;
  status: AgentCapabilityStatus;
}) {
  const { t } = useTranslation();
  const guidance = getAgentCapabilityGuidance(status);
  let reason = t("agents.adapterPending", "Adapter planned");
  if (guidance) {
    reason = t(guidance.key, guidance.fallback);
  }
  return (
    <li
      aria-disabled="true"
      title={reason}
      className="flex items-center gap-3 px-3 py-2 text-xs text-muted-foreground"
    >
      <Icon
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70"
      />
      <span className="font-medium text-foreground/75">{label}</span>
      <span className="ml-auto truncate text-muted-foreground">{reason}</span>
    </li>
  );
}

function AssetNavCell({
  agent,
  domain,
  icon,
  inventory,
  label,
  onSelect,
}: {
  agent: ManagedAgentSummary;
  domain: AgentAssetDomain;
  icon: LucideIcon;
  inventory: AgentAssetInventory;
  label: string;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const { items, loadState } = inventory;
  const managedCount =
    domain === "skills"
      ? items.filter((item) => item.state === "managed").length
      : 0;
  let secondary: string;
  if (loadState === "failed" || inventory.status === "failed") {
    secondary = t(
      "agents.assetLoadFailed",
      "Asset inventory could not be loaded.",
    );
  } else if (loadState === "idle" || loadState === "loading") {
    secondary = t("agents.assetLoading", "Loading asset inventory…");
  } else if (loadState === "refreshing") {
    secondary = t("agents.assetRefreshing", "Refreshing asset inventory…");
  } else if (loadState === "stale") {
    secondary = t(
      "agents.assetRefreshFailedCached",
      "Refresh failed; showing cached data.",
    );
  } else if (domain === "skills") {
    secondary = t("agents.overviewNav.managedExternal", {
      managed: managedCount,
      external: items.length - managedCount,
    });
  } else {
    secondary = t(
      `agents.capabilityStatus.${assetDomainStatus(agent, domain)}`,
    );
  }
  const hasObservedInventory =
    loadState === "ready" ||
    loadState === "refreshing" ||
    loadState === "stale";
  return (
    <NavCellShell
      icon={icon}
      label={label}
      primary={hasObservedInventory ? String(items.length) : "—"}
      secondary={secondary}
      isBusy={
        loadState === "idle" ||
        loadState === "loading" ||
        loadState === "refreshing"
      }
      onSelect={onSelect}
    />
  );
}

function SessionsNavCell({
  agent,
  onSelect,
}: {
  agent: ManagedAgentSummary;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const [total, setTotal] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setTotal(null);
    setFailed(false);
    window.api.agent
      .listSessions(agent.id, 1)
      .then((result) => {
        if (active) setTotal(result.total);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [agent.id]);
  return (
    <NavCellShell
      icon={HistoryIcon}
      label={t("agents.sessions")}
      primary={
        failed
          ? t("agents.notAvailable", "Not available")
          : total === null
            ? "—"
            : String(total)
      }
      secondary={t(
        `agents.capabilityStatus.${agent.capabilities.sessions.status}`,
      )}
      onSelect={onSelect}
    />
  );
}

function ConfigFilesNavCell({
  agent,
  status,
  onSelect,
}: {
  agent: ManagedAgentSummary;
  status: AgentCapabilityStatus;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    void window.api.agent
      .listConfigFiles(agent.id)
      .then((files) => {
        if (active) setCount(files.filter((file) => !file.isDirectory).length);
      })
      .catch(() => {
        if (active) setCount(null);
      });
    return () => {
      active = false;
    };
  }, [agent.id]);

  return (
    <NavCellShell
      icon={FileCogIcon}
      label={t("agents.configFiles")}
      primary={count === null ? "—" : String(count)}
      secondary={t(`agents.capabilityStatus.${status}`)}
      onSelect={onSelect}
    />
  );
}

function ProviderNavCell({
  agent,
  onSelect,
}: {
  agent: ManagedAgentSummary;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<{
    model: string | null;
    provider: string | null;
    credentialStatus: string;
  } | null>(null);
  const [customProvider, setCustomProvider] = useState<{
    baseUrl: string;
    model: string | null;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setSummary(null);
    setCustomProvider(null);
    setFailed(false);
    window.api.agent
      .getModelConfig(agent.id)
      .then((config) => {
        if (!active) return;
        setSummary({
          model: config.model,
          provider: config.provider,
          credentialStatus: config.credentialStatus,
        });
        // A custom gateway (e.g. Claude's ANTHROPIC_BASE_URL) makes the
        // endpoint the meaningful identity of the active provider.
        if (
          config.provider &&
          config.provider !== "anthropic" &&
          config.endpoint
        ) {
          setCustomProvider({
            baseUrl: config.endpoint,
            model: config.model,
          });
        }
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [agent.id]);
  return (
    <NavCellShell
      icon={CpuIcon}
      label={t("agents.providerAndModel")}
      primary={
        failed
          ? t("agents.notAvailable", "Not available")
          : customProvider
            ? customProvider.baseUrl
            : summary === null
              ? "—"
              : summary.model || summary.provider || "—"
      }
      secondary={
        customProvider
          ? customProvider.model || undefined
          : summary && !failed
            ? t(`agents.credentialStatus.${summary.credentialStatus}`)
            : undefined
      }
      onSelect={onSelect}
    />
  );
}

function AppearanceNavCell({
  agent,
  onSelect,
}: {
  agent: ManagedAgentSummary;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<{
    activeThemeId: string | null;
    themeCount: number;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setSummary(null);
    setFailed(false);
    window.api.agent
      .getAppearance(agent.id)
      .then((overview) => {
        if (!active) return;
        setSummary({
          activeThemeId: overview.activeThemeId,
          themeCount: overview.themes.length,
        });
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [agent.id]);
  return (
    <NavCellShell
      icon={PaletteIcon}
      label={t("agents.appearanceTab")}
      primary={
        failed
          ? t("agents.notAvailable", "Not available")
          : summary === null
            ? "—"
            : summary.activeThemeId || String(summary.themeCount)
      }
      secondary={
        summary && !failed
          ? summary.activeThemeId
            ? t("agents.appearance.activeSkin")
            : t("agents.overviewNav.themeCount", {
                count: summary.themeCount,
              })
          : undefined
      }
      onSelect={onSelect}
    />
  );
}

function OverviewNavGrid({
  agent,
  onNavigate,
}: {
  agent: ManagedAgentSummary;
  onNavigate: AgentWorkspaceNavigate;
}) {
  const { t } = useTranslation();
  const inventories = useAgentAssetInventoryMap(
    agent,
    OVERVIEW_ASSET_INVENTORY_OPTIONS,
  );
  const assetMeta: Array<{
    domain: AgentAssetDomain;
    icon: LucideIcon;
    label: string;
  }> = [
    { domain: "skills", icon: CuboidIcon, label: t("agents.skills") },
    { domain: "mcp", icon: ServerIcon, label: t("agents.mcp") },
    { domain: "rules", icon: BookOpenIcon, label: t("agents.rules") },
    { domain: "plugins", icon: PlugIcon, label: t("agents.plugins") },
  ];

  const enabledCells: ReactNode[] = [];
  const unavailableItems: UnavailableCapabilityItem[] = [];

  for (const { domain, icon, label } of assetMeta) {
    const status = assetDomainStatus(agent, domain);
    if (isEnabled(status)) {
      if (domain === "plugins" && isPluginHarnessAgent(agent)) {
        enabledCells.push(
          <NavCellShell
            key={domain}
            icon={icon}
            label={label}
            primary={t("agents.deepseekHarness.pluginList")}
            secondary={t("agents.deepseekHarness.selectPlugin")}
            onSelect={() => onNavigate("plugins")}
          />,
        );
      } else {
        enabledCells.push(
          <AssetNavCell
            key={domain}
            agent={agent}
            domain={domain}
            icon={icon}
            inventory={inventories[domain]}
            label={label}
            onSelect={() => onNavigate(domain)}
          />,
        );
      }
    } else {
      unavailableItems.push({ key: domain, icon, label, status });
    }
  }

  const sessionsStatus = agent.capabilities.sessions.status;
  if (isEnabled(sessionsStatus)) {
    enabledCells.push(
      <SessionsNavCell
        key="sessions"
        agent={agent}
        onSelect={() => onNavigate("sessions")}
      />,
    );
  } else {
    unavailableItems.push({
      key: "sessions",
      icon: HistoryIcon,
      label: t("agents.sessions"),
      status: sessionsStatus,
    });
  }

  const providerStatus = agent.capabilities.provider.status;
  if (isEnabled(providerStatus)) {
    enabledCells.push(
      <ProviderNavCell
        key="provider"
        agent={agent}
        onSelect={() => onNavigate("provider")}
      />,
    );
  } else {
    unavailableItems.push({
      key: "provider",
      icon: CpuIcon,
      label: t("agents.providerAndModel"),
      status: providerStatus,
    });
  }

  const appearanceStatus = agent.capabilities.appearance.status;
  if (isEnabled(appearanceStatus)) {
    enabledCells.push(
      <AppearanceNavCell
        key="appearance"
        agent={agent}
        onSelect={() => onNavigate("appearance")}
      />,
    );
  } else {
    unavailableItems.push({
      key: "appearance",
      icon: PaletteIcon,
      label: t("agents.appearanceTab"),
      status: appearanceStatus,
    });
  }

  const configFilesStatus = agent.capabilities.configFiles.status;
  if (isEnabled(configFilesStatus)) {
    enabledCells.push(
      <ConfigFilesNavCell
        key="configFiles"
        agent={agent}
        status={configFilesStatus}
        onSelect={() => onNavigate("configFiles")}
      />,
    );
  } else {
    unavailableItems.push({
      key: "configFiles",
      icon: FileCogIcon,
      label: t("agents.configFiles"),
      status: configFilesStatus,
    });
  }

  let unavailableSectionClassName = "";
  if (enabledCells.length > 0) {
    unavailableSectionClassName = "mt-4 border-t border-border/60 pt-3";
  }

  return (
    <section
      aria-label={t("agents.overview", "Overview")}
      className="rounded-md border border-border/80 bg-card p-4 shadow-sm"
    >
      {enabledCells.length > 0 && (
        <div
          data-testid="agent-overview-enabled-grid"
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          {enabledCells}
        </div>
      )}
      {unavailableItems.length > 0 && (
        <div
          data-testid="agent-overview-unavailable-section"
          className={unavailableSectionClassName}
        >
          <CollapsibleSection
            defaultOpen={false}
            title={t("agents.unavailableCapabilitiesToggle", {
              count: unavailableItems.length,
              defaultValue: "Unsupported capabilities ({{count}})",
            })}
          >
            <ul
              data-testid="agent-overview-unavailable-list"
              className="divide-y divide-border/50 rounded-md border border-border/60 bg-muted/20"
            >
              {unavailableItems.map((item) => (
                <UnavailableCapabilityRow
                  key={item.key}
                  icon={item.icon}
                  label={item.label}
                  status={item.status}
                />
              ))}
            </ul>
          </CollapsibleSection>
        </div>
      )}
    </section>
  );
}

function AttentionPanel({ agent }: { agent: ManagedAgentSummary }) {
  const { t } = useTranslation();
  if (agent.isDetected) return null;
  return (
    <section>
      <h2 className="text-lg font-semibold text-foreground">
        {t("agents.needsAttention", "Needs attention")}
      </h2>
      <div className="mt-3 flex items-start gap-3 rounded-md border border-amber-500/30 bg-amber-500/[0.08] px-4 py-3">
        <AlertTriangleIcon className="mt-0.5 h-5 w-5 shrink-0 text-amber-500" />
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            {t("agents.agentNotDetected", "Agent not detected")}
          </h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("agents.agentNotDetectedDesc")}
          </p>
        </div>
      </div>
    </section>
  );
}

function PathRow({
  label,
  value,
  canOpen = true,
}: {
  label: string;
  value?: string;
  canOpen?: boolean;
}) {
  const { t } = useTranslation();
  let openButtonTitle: string | undefined;
  if (!canOpen) {
    openButtonTitle = t(
      "agents.rootDirMissingActionHint",
      "Config directory has not been created yet",
    );
  }
  const handleOpenPath = () => {
    if (!value || !canOpen) {
      return;
    }
    void window.electron?.openPath?.(value);
  };
  return (
    <div className="grid min-h-12 gap-1 border-b border-border/60 px-5 py-3.5 last:border-0 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center sm:gap-4">
      <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground/90">
          {value || t("agents.notAvailable", "Not available")}
        </span>
        {Boolean(value) && (
          <button
            type="button"
            disabled={!canOpen}
            title={openButtonTitle}
            aria-label={t("agents.openPathFolder", { label })}
            onClick={handleOpenPath}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
          >
            <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        )}
      </dd>
    </div>
  );
}

function PathsPanel({ agent }: { agent: ManagedAgentSummary }) {
  const { t } = useTranslation();
  const rootDirMissing = isAgentRootDirMissing(agent);
  const canOpenPaths = !rootDirMissing;
  let pluginOrProfilesRow: ReactNode = (
    <PathRow
      label={t("agents.pluginsPath", "Plugins")}
      value={agent.paths.plugins}
      canOpen={canOpenPaths}
    />
  );
  if (isPluginHarnessAgent(agent)) {
    pluginOrProfilesRow = (
      <PathRow
        label={t("agents.deepseekHarness.profilesPath", "Profiles")}
        value={agent.paths.profiles}
        canOpen={canOpenPaths}
      />
    );
  }
  const detailRows: ReactNode = (
    <>
      <PathRow
        label={t("agents.skillsPath", "Skills")}
        value={agent.paths.skills}
        canOpen={canOpenPaths}
      />
      <PathRow
        label={t("agents.mcpPath", "MCP")}
        value={agent.paths.mcp}
        canOpen={canOpenPaths}
      />
      <PathRow
        label={t("agents.rulesPath", "Rules")}
        value={agent.paths.rules}
        canOpen={canOpenPaths}
      />
      {pluginOrProfilesRow}
    </>
  );
  return (
    <section>
      <h2 className="text-lg font-semibold text-foreground">
        {t("agents.pathConfiguration", "Paths")}
      </h2>
      <div className="mt-3 overflow-hidden rounded-md border border-border/80 bg-card shadow-sm">
        {rootDirMissing && (
          <p
            data-testid="agent-root-dir-missing-notice"
            className="border-b border-border/60 bg-muted/40 px-5 py-3 text-xs text-muted-foreground"
          >
            {t(
              "agents.rootDirMissingNotice",
              "Config directory has not been created yet (created automatically on first run or when you save a config here).",
            )}
          </p>
        )}
        <details open className="group">
          <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-3.5 text-xs font-semibold text-muted-foreground [&::-webkit-details-marker]:hidden">
            <ChevronDownIcon
              aria-hidden="true"
              className="h-4 w-4 transition-transform group-open:rotate-180"
            />
            {t("agents.pathDetailsToggle", "Path details")}
          </summary>
          <dl className="border-t border-border/60">
            <PathRow
              label={t("agents.rootPath", "Root")}
              value={agent.paths.root}
              canOpen={canOpenPaths}
            />
            {detailRows}
          </dl>
        </details>
      </div>
    </section>
  );
}

/**
 * 为仅启用 Skills 能力的轻量 Agent 展示克制的能力定位标签与通俗说明，消除“页面偏空”的误解。
 *
 * @param props - 包含当前托管 Agent 摘要的属性对象
 * @returns 纯 Skills 轻量提示条；非纯 Skills Agent 返回 `null`
 * @throws {never} 本组件不主动抛出异常
 */
function SkillsOnlyOverviewNotice({ agent }: { agent: ManagedAgentSummary }) {
  const { t } = useTranslation();
  if (!isSkillsOnlyAgent(agent)) {
    return null;
  }

  return (
    <section
      data-testid="agent-overview-skills-only-banner"
      className="flex flex-wrap items-center gap-2.5 rounded-md border border-border/80 bg-muted/40 px-4 py-3 text-xs"
    >
      <span
        data-testid="agent-overview-skills-only-badge"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 font-medium text-foreground"
      >
        <CuboidIcon
          aria-hidden="true"
          className="h-3.5 w-3.5 text-primary"
        />
        <span>{t("agents.skillsOnlyBadge", "Skills only")}</span>
      </span>
      <p className="min-w-0 flex-1 leading-5 text-slate-600 dark:text-slate-300">
        {t(
          "agents.skillsOnlyOverviewHint",
          "This client does not currently expose additional local config interfaces, so PromptHub focuses on managing and distributing its Skills.",
        )}
      </p>
    </section>
  );
}

export function AgentOverviewPanel({
  agent,
  onNavigate,
}: {
  agent: ManagedAgentSummary;
  onNavigate: AgentWorkspaceNavigate;
}) {
  if (!agent.isDetected) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto bg-card px-5 py-4">
          <AttentionPanel agent={agent} />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto bg-card">
        <AgentUsageBanner agent={agent} />
        <div className="space-y-6 px-5 py-4">
          <SkillsOnlyOverviewNotice agent={agent} />
          <OverviewNavGrid agent={agent} onNavigate={onNavigate} />
          <PathsPanel agent={agent} />
        </div>
      </div>
    </div>
  );
}
