import { WorkspaceRefreshButton } from "./WorkspaceRefreshButton";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderPlusIcon,
  PlusIcon,
  SearchIcon,
  StoreIcon,
  Trash2Icon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  getOrderedGlobalRuleFiles,
  matchesRuleSearchQuery,
} from "../../services/rule-platform-order";
import { isWebRuntime } from "../../runtime";
import { useSettingsStore } from "../../stores/settings.store";
import { useRulesStore } from "../../stores/rules.store";
import { PlatformIcon } from "../ui/PlatformIcon";
import { useToast } from "../ui/Toast";
import { ConfirmDialog } from "../ui/ConfirmDialog";

const WORKSPACE_PLATFORM_ID = "workspace";

const LazyRuleProjectScanDialog = lazy(() =>
  import("../rules/RuleProjectScanDialog").then((module) => ({
    default: module.RuleProjectScanDialog,
  })),
);

/**
 * 解析侧栏规则卡片的图标节点：通用工作区项目规则显示目录图标，其余全局与多平台项目规则统一展示对应平台图标。
 *
 * @param itemType - 规则分组类型（全局或项目）
 * @param platformId - 规则所属平台标识
 * @returns 隐藏于辅助技术树的装饰性图标节点
 * @throws {never} 本函数不主动抛出异常
 */
function renderRuleSidebarItemIcon(
  itemType: "global" | "project",
  platformId: string,
) {
  if (itemType === "project" && platformId === WORKSPACE_PLATFORM_ID) {
    return <FolderPlusIcon aria-hidden="true" className="h-5 w-5" />;
  }

  return (
    <PlatformIcon
      aria-hidden="true"
      platformId={platformId}
      size={20}
      className="h-5 w-5"
    />
  );
}

/**
 * 解析侧栏规则卡片副标题与完整悬停提示，确保多文件用户级规则与深层项目路径在窄侧栏中均可辨识。
 *
 * @param itemType - 规则分组类型
 * @param fileName - 规则文件名或相对路径
 * @param fullPath - 规则完整磁盘路径
 * @returns 展示副标题与完整悬停提示
 * @throws {never} 本函数不主动抛出异常
 */
function getRuleSidebarSubtitle(
  itemType: "global" | "project",
  fileName: string,
  fullPath: string,
): { text: string; tooltip: string } {
  if (itemType === "project") {
    return {
      text: fullPath,
      tooltip: fullPath,
    };
  }

  let tooltip = fileName;
  if (fullPath.length > 0) {
    tooltip = fullPath;
  }

  return {
    text: fileName,
    tooltip,
  };
}

interface RulesSidebarPanelProps {
  currentPage: "home" | "settings";
  onNavigate: (page: "home" | "settings") => void;
}

export function RulesSidebarPanel({
  currentPage,
  onNavigate,
}: RulesSidebarPanelProps) {
  const { t } = useTranslation();
  const addRuleProject = useRulesStore((state) => state.addProjectRule);
  const removeRuleProject = useRulesStore((state) => state.removeProjectRule);
  const cleanupMissingProjectRules = useRulesStore(
    (state) => state.cleanupMissingProjectRules,
  );
  const ruleFiles = useRulesStore((state) => state.files);
  const activeRulesView = useRulesStore((state) => state.activeView);
  const setActiveRulesView = useRulesStore((state) => state.setActiveView);
  const rulesSearchQuery = useRulesStore((state) => state.searchQuery);
  const selectedRuleId = useRulesStore((state) => state.selectedRuleId);
  const selectRule = useRulesStore((state) => state.selectRule);
  const loadRuleFiles = useRulesStore((state) => state.loadFiles);
  const skillPlatformOrder = useSettingsStore(
    (state) => state.skillPlatformOrder,
  );
  const [collapsedRuleSections, setCollapsedRuleSections] = useState<
    Record<"global" | "project", boolean>
  >({
    global: false,
    project: false,
  });
  const { showToast } = useToast();
  const canAddRuleProject = !isWebRuntime();
  const canScanProjectRules =
    canAddRuleProject && typeof window.api?.rules?.scanProject === "function";
  const [selectedMissingRuleIds, setSelectedMissingRuleIds] = useState<
    Set<string>
  >(new Set());
  const [isCleanupConfirmOpen, setIsCleanupConfirmOpen] = useState(false);
  const [isCleaningMissingRules, setIsCleaningMissingRules] = useState(false);
  const [hasOpenedScanDialog, setHasOpenedScanDialog] = useState(false);
  const [isScanDialogOpen, setIsScanDialogOpen] = useState(false);

  useEffect(() => {
    if (ruleFiles.length > 0) {
      return;
    }
    void loadRuleFiles();
  }, [loadRuleFiles, ruleFiles.length]);


  const ruleSidebarSections = useMemo(() => {
    // Order follows Agent management's skillPlatformOrder (shared source of truth).
    const globalItems = getOrderedGlobalRuleFiles(ruleFiles, skillPlatformOrder)
      .filter((file) => matchesRuleSearchQuery(file, rulesSearchQuery))
      .map((file) => ({
        id: file.id,
        type: "global" as const,
        platformId: file.platformId,
        file,
        path: file.path,
        active: activeRulesView === "editor" && selectedRuleId === file.id,
        canRemove: false,
        projectId: null,
        name: file.platformName,
        isMissing: false,
      }));

    const projectItems = ruleFiles
      .filter(
        (file) =>
          file.id.startsWith("project:") &&
          matchesRuleSearchQuery(file, rulesSearchQuery),
      )
      .map((file) => ({
        id: file.id,
        type: "project" as const,
        platformId: file.platformId,
        file,
        path: file.path,
        active: activeRulesView === "editor" && selectedRuleId === file.id,
        canRemove: true,
        projectId: file.id.slice("project:".length),
        name: file.platformName,
        isMissing: file.syncStatus === "target-missing",
      }));

    return [
      {
        id: "global" as const,
        items: globalItems,
      },
      {
        id: "project" as const,
        items: projectItems,
      },
    ];
  }, [activeRulesView, ruleFiles, rulesSearchQuery, selectedRuleId, skillPlatformOrder]);

  useEffect(() => {
    const currentMissingIds = new Set<string>(
      ruleFiles
        .filter(
          (file) =>
            file.id.startsWith("project:") &&
            file.syncStatus === "target-missing",
        )
        .map((file) => file.id),
    );
    setSelectedMissingRuleIds(
      (selected) =>
        new Set([...selected].filter((id) => currentMissingIds.has(id))),
    );
  }, [ruleFiles]);

  const handleAddRuleProject = useCallback(async () => {
    const selectedPath = await window.electron?.selectFolder?.();
    if (!selectedPath) {
      return;
    }

    const segments = selectedPath.split(/[\\/]/).filter(Boolean);
    const fallbackName = segments.at(-1) || selectedPath;

    try {
      await addRuleProject({
        name: fallbackName,
        rootPath: selectedPath,
      });
    } catch (error) {
      console.warn("Failed to add rule project:", error);
    }
  }, [addRuleProject]);

  const handleRemoveRuleProject = useCallback(
    async (projectId: string) => {
      await removeRuleProject(projectId);
    },
    [removeRuleProject],
  );

  const toggleRuleSection = useCallback((sectionId: "global" | "project") => {
    setCollapsedRuleSections((current) => ({
      ...current,
      [sectionId]: !current[sectionId],
    }));
  }, []);

  const toggleMissingRuleSelection = useCallback((ruleId: string) => {
    setSelectedMissingRuleIds((selected) => {
      const next = new Set(selected);
      if (next.has(ruleId)) {
        next.delete(ruleId);
      } else {
        next.add(ruleId);
      }
      return next;
    });
  }, []);

  const handleOpenProjectScanDialog = useCallback(() => {
    setHasOpenedScanDialog(true);
    setIsScanDialogOpen(true);
  }, []);

  const handleCloseProjectScanDialog = useCallback(() => {
    setIsScanDialogOpen(false);
  }, []);

  const handleProjectScanImported = useCallback(() => {
    if (currentPage !== "home") {
      onNavigate("home");
    }
  }, [currentPage, onNavigate]);

  const handleCleanupMissingRules = useCallback(async () => {
    setIsCleaningMissingRules(true);
    try {
      const result = await cleanupMissingProjectRules([
        ...selectedMissingRuleIds,
      ]);
      setSelectedMissingRuleIds(new Set());
      setIsCleanupConfirmOpen(false);
      if (result.failed.length > 0 || result.skipped.length > 0) {
        showToast(
          t(
            "rules.missingCleanupPartial",
            "Cleanup finished with skipped or failed records.",
          ),
          "error",
        );
      } else {
        showToast(
          t("rules.missingCleanupDone", "Missing rules cleaned up"),
          "success",
        );
      }
    } catch {
      showToast(
        t("rules.missingCleanupFailed", "Failed to clean up missing rules"),
        "error",
      );
    } finally {
      setIsCleaningMissingRules(false);
    }
  }, [cleanupMissingProjectRules, selectedMissingRuleIds, showToast, t]);

  return (
    <>
      <div className="flex-shrink-0 flex flex-col px-3 py-4">
        <div className="px-2 pb-2">
          <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">
            {t("rules.title", "Rules")}
          </div>
          <div className="mt-2 flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-foreground">
              {t("rules.platformSidebarTitle", "Platforms")}
            </h3>
            <WorkspaceRefreshButton domain="rules" />
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-3 pb-4">
        <div className="space-y-5">
          {canAddRuleProject && (
            <div>
              <button
                type="button"
                data-testid="rules-sidebar-store-button"
                onClick={() => {
                  setActiveRulesView("store");
                  if (currentPage !== "home") onNavigate("home");
                }}
                className={`w-full rounded-2xl border px-3 py-3 text-left transition-colors ${
                  activeRulesView === "store"
                    ? "border-primary/40 bg-primary/10"
                    : "border-border bg-background/60 hover:bg-muted"
                }`}
              >
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                    <StoreIcon aria-hidden="true" className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {t("rules.store.title", {
                        defaultValue: "Rules Community Store",
                      })}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {t("rules.store.sidebarSubtitle", {
                        defaultValue: "Browse & import community rules",
                      })}
                    </div>
                  </div>
                </div>
              </button>
            </div>
          )}

          {ruleSidebarSections.map((section) => (
            <div key={section.id}>
              <div className="mb-2 px-2">
                <button
                  type="button"
                  aria-expanded={!collapsedRuleSections[section.id]}
                  onClick={() => toggleRuleSection(section.id)}
                  className="flex w-full items-center gap-1 rounded-md text-left text-xs font-medium uppercase tracking-[0.18em] text-muted-foreground transition-colors hover:text-foreground"
                >
                  {collapsedRuleSections[section.id] ? (
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                    />
                  ) : (
                    <ChevronDownIcon
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                    />
                  )}
                  <span>
                    {section.id === "global"
                      ? t("rules.globalSection", "Global Rules")
                      : t("rules.projectSection", "Project Rules")}
                  </span>
                </button>
              </div>

              {!collapsedRuleSections[section.id] ? (
                <div className="space-y-2">
                  {section.id === "project" &&
                  selectedMissingRuleIds.size > 0 ? (
                    <button
                      type="button"
                      onClick={() => setIsCleanupConfirmOpen(true)}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive transition-colors hover:bg-destructive/15"
                    >
                      <Trash2Icon aria-hidden="true" className="h-3.5 w-3.5" />
                      {t(
                        "rules.missingCleanupAction",
                        "Clean up missing rules",
                      )}
                    </button>
                  ) : null}
                  {section.items.map((item) => {
                    const subtitle = getRuleSidebarSubtitle(
                      item.type,
                      item.file.name,
                      item.path,
                    );

                    return (
                    <div
                      key={item.id}
                      className={`relative w-full rounded-2xl border px-3 py-3 text-left transition-colors ${
                        item.active
                          ? "border-primary/40 bg-primary/10"
                          : "border-border bg-background/60 hover:bg-muted"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          void selectRule(item.file.id);
                          if (currentPage !== "home") onNavigate("home");
                        }}
                        className="w-full rounded-xl text-left"
                      >
                        <div className="flex items-center gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                            {renderRuleSidebarItemIcon(
                              item.type,
                              item.platformId,
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <div
                                className="truncate text-sm font-medium text-foreground"
                                title={item.name}
                              >
                                {item.name}
                              </div>
                              {item.isMissing ? (
                                <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                                  <AlertTriangleIcon
                                    aria-hidden="true"
                                    className="h-3 w-3"
                                  />
                                  {t("rules.targetMissing", "Target missing")}
                                </span>
                              ) : null}
                            </div>
                            <div
                              className="mt-1 line-clamp-2 break-words text-xs leading-5 text-muted-foreground"
                              title={subtitle.tooltip}
                            >
                              {subtitle.text}
                            </div>
                          </div>
                        </div>
                      </button>

                      {item.isMissing ? (
                        <div className="mt-3 flex justify-end">
                          <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                            <input
                              type="checkbox"
                              checked={selectedMissingRuleIds.has(item.id)}
                              onChange={() =>
                                toggleMissingRuleSelection(item.id)
                              }
                              aria-label={t(
                                "rules.selectMissingForCleanup",
                                "Select {{name}} for cleanup",
                                { name: item.name },
                              )}
                              className="h-4 w-4 accent-primary"
                            />
                            {t("common.select", "Select")}
                          </label>
                        </div>
                      ) : item.canRemove && item.projectId ? (
                        <div className="mt-3 flex justify-end">
                          <button
                            type="button"
                            onClick={() =>
                              void handleRemoveRuleProject(item.projectId!)
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          >
                            <Trash2Icon
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                            />
                            {t("common.remove", "Remove")}
                          </button>
                        </div>
                      ) : null}
                    </div>
                    );
                  })}

                  {section.id === "project" && canScanProjectRules && (
                    <button
                      type="button"
                      onClick={handleOpenProjectScanDialog}
                      className="w-full rounded-2xl border border-border bg-card px-3 py-3 text-left transition-colors hover:bg-muted/40"
                    >
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                          <SearchIcon
                            aria-hidden="true"
                            className="h-5 w-5"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-foreground">
                            {t(
                              "rules.scanProjectRulesAction",
                              "Scan Project Rules",
                            )}
                          </div>
                          <div className="mt-1 text-xs leading-5 text-muted-foreground">
                            {t(
                              "rules.scanProjectRulesHint",
                              "Scan a project folder for supported AI rule files and import them.",
                            )}
                          </div>
                        </div>
                      </div>
                    </button>
                  )}

                  {section.id === "project" && canAddRuleProject ? (
                    <button
                      type="button"
                      onClick={() => void handleAddRuleProject()}
                      className="w-full rounded-2xl border border-dashed border-border px-3 py-4 text-left transition-colors hover:bg-muted/40"
                    >
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                          <FolderPlusIcon
                            aria-hidden="true"
                            className="h-5 w-5"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-foreground">
                            {t(
                              "rules.addProjectRuleDirectory",
                              "Add Project Directory",
                            )}
                          </div>
                          <div className="mt-1 text-xs leading-5 text-muted-foreground">
                            {t(
                              "rules.addProjectRuleDirectoryHint",
                              "Pick a folder and PromptHub will manage its canonical AGENTS.md rule file here.",
                            )}
                          </div>
                        </div>
                      </div>
                    </button>
                  ) : null}
                </div>
              ) : section.id === "project" && canAddRuleProject ? (
                <div className="space-y-2">
                  {canScanProjectRules && (
                    <button
                      type="button"
                      onClick={handleOpenProjectScanDialog}
                      className="w-full rounded-2xl border border-border bg-card px-3 py-3 text-left transition-colors hover:bg-muted/40"
                    >
                      <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                          <SearchIcon
                            aria-hidden="true"
                            className="h-4 w-4"
                          />
                        </div>
                        <div className="min-w-0 flex-1 text-sm font-medium text-foreground">
                          {t(
                            "rules.scanProjectRulesAction",
                            "Scan Project Rules",
                          )}
                        </div>
                      </div>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleAddRuleProject()}
                    className="w-full rounded-2xl border border-dashed border-border px-3 py-3 text-left transition-colors hover:bg-muted/40"
                  >
                    <div className="flex items-center gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground">
                        <PlusIcon aria-hidden="true" className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1 text-sm font-medium text-foreground">
                        {t(
                          "rules.addProjectRuleDirectory",
                          "Add Project Directory",
                        )}
                      </div>
                    </div>
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      <ConfirmDialog
        isOpen={isCleanupConfirmOpen}
        onClose={() => setIsCleanupConfirmOpen(false)}
        onConfirm={() => void handleCleanupMissingRules()}
        title={t("rules.missingCleanupTitle", "Clean up missing rules")}
        message={t(
          "rules.missingCleanupMessage",
          "Remove {{count}} managed rule and its history? External project folders are never deleted.",
          { count: selectedMissingRuleIds.size },
        )}
        confirmText={t("rules.missingCleanupConfirm", "Clean up")}
        cancelText={t("common.cancel", "Cancel")}
        variant="destructive"
        isLoading={isCleaningMissingRules}
      />
      {hasOpenedScanDialog && (
        <Suspense fallback={null}>
          <LazyRuleProjectScanDialog
            isOpen={isScanDialogOpen}
            onClose={handleCloseProjectScanDialog}
            onImported={handleProjectScanImported}
          />
        </Suspense>
      )}
    </>
  );
}
