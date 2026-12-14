import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircleIcon,
  FilePlus2Icon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  RULE_ROLLBACK_INCOMPLETE_ERROR_CODE,
  type ManagedAgentSummary,
  type RuleFileDescriptor,
  type RuleFileId,
} from "@prompthub/shared/types";
import { KNOWN_RULE_FILE_TEMPLATES } from "@prompthub/shared/constants/rules";
import { useRulesStore } from "../../stores/rules.store";
import { useSettingsStore } from "../../stores/settings.store";
import { RuleOverrideNoticeBanner } from "../rules/RuleOverrideNoticeBanner";
import { RulesManager } from "../rules/RulesManager";

import {
  normalizeAgentRulePath as normalizeRulePath,
  findAgentGlobalRule as findAgentRule,
} from "@prompthub/shared/utils/agent-rule-target";

const PROJECT_RULE_ID_PREFIX = "project:";
const CURSOR_AGENT_ID = "cursor";
const CURSOR_GLOBAL_RULE_ID: RuleFileId = "cursor-global";
const SELECTION_KEY_SEPARATOR = "\u0000";

/**
 * 为已检测到安装但尚未落盘 `prompthub.mdc` 的 Cursor 构造只读待建全局规则描述符，
 * 以便用户可直接一键创建全局规则而不必被阻断在“仅重试”状态。
 *
 * @param agent - 当前 Agent 摘要
 * @param rulePath - 规范化后的全局规则声明路径
 * @returns 待建的 `cursor-global` 描述符；不适用时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function buildPendingCursorGlobalDescriptor(
  agent: ManagedAgentSummary,
  rulePath: string,
): RuleFileDescriptor | null {
  if (agent.id !== CURSOR_AGENT_ID || !agent.isDetected || !rulePath) {
    return null;
  }
  const template = KNOWN_RULE_FILE_TEMPLATES[CURSOR_GLOBAL_RULE_ID];
  return {
    id: template.id,
    platformId: template.platformId,
    platformName: template.platformName,
    platformIcon: template.platformIcon,
    platformDescription: template.platformDescription,
    name: template.name,
    description: template.description,
    path: rulePath,
    targetPath: rulePath,
    projectRootPath: null,
    exists: false,
    group: template.group,
    syncStatus: "target-missing",
  };
}

/**
 * 判断规则 ID 是否归属当前选中的双作用域标签页（全局规则 vs 项目规则）。
 *
 * @param ruleId - 规则唯一标识符
 * @param scope - 当前选中的作用域标签
 * @returns 是否匹配当前作用域
 * @throws {Error} 本函数不主动抛出异常
 */
function doesRuleBelongToScope(
  ruleId: string,
  scope: AgentRuleScopeTab,
): boolean {
  const isProjectRule = ruleId.startsWith(PROJECT_RULE_ID_PREFIX);
  if (scope === "project") {
    return isProjectRule;
  }
  return !isProjectRule;
}

/**
 * 生成双作用域工作区内的规则草稿缓存键，隔离同一 Agent 的全局规则与各项目规则未保存草稿。
 *
 * @param scope - 规则所属作用域
 * @param ruleId - 规则唯一标识符
 * @returns 稳定的草稿映射键
 * @throws {Error} 本函数不主动抛出异常
 */
function buildScopeDraftKey(scope: AgentRuleScopeTab, ruleId: string): string {
  return `${scope}${SELECTION_KEY_SEPARATOR}${ruleId}`;
}

function joinRulePath(rootPath: string, relativePath: string): string {
  const root = rootPath.trim().replace(/[\\/]+$/, "");
  const separator = root.includes("\\") ? "\\" : "/";
  const relative = relativePath
    .split(/[\\/]+/)
    .filter(Boolean)
    .join(separator);
  return `${root}${separator}${relative}`;
}

interface AgentRuleSyncInput {
  currentFileId?: string;
  error: string | null;
  errorCode: typeof RULE_ROLLBACK_INCOMPLETE_ERROR_CODE | null;
  hasLoadedFiles: boolean;
  isLoading: boolean;
  loadFiles: ReturnType<typeof useRulesStore.getState>["loadFiles"];
  rulePath: string;
  selectedRuleId: string | null;
  selectionKey: string;
  selectRule: ReturnType<typeof useRulesStore.getState>["selectRule"];
  syncVerificationPendingRuleIds: RuleFileId[];
  targetRule: RuleFileDescriptor | null;
}

function useAgentRuleRetry(
  input: Pick<
    AgentRuleSyncInput,
    "loadFiles" | "selectRule" | "selectionKey" | "targetRule"
  >,
  forcedScanAttemptRef: MutableRefObject<string | null>,
): () => void {
  const { loadFiles, selectRule, selectionKey, targetRule } = input;
  return useCallback(() => {
    if (targetRule?.exists) {
      void selectRule(targetRule.id);
      return;
    }
    forcedScanAttemptRef.current = selectionKey;
    void loadFiles({ force: true, selectInitial: false });
  }, [forcedScanAttemptRef, loadFiles, selectRule, selectionKey, targetRule]);
}

function useAgentRuleSynchronization(input: AgentRuleSyncInput): {
  hasCompletedForcedScan: boolean;
  retry: () => void;
} {
  const {
    currentFileId,
    error,
    errorCode,
    hasLoadedFiles,
    isLoading,
    loadFiles,
    rulePath,
    selectedRuleId,
    selectionKey,
    selectRule,
    syncVerificationPendingRuleIds,
    targetRule,
  } = input;
  const initialLoadAttemptRef = useRef<string | null>(null);
  const forcedScanAttemptRef = useRef<string | null>(null);
  const [completedForcedScanKey, setCompletedForcedScanKey] = useState<
    string | null
  >(null);
  const retry = useAgentRuleRetry(input, forcedScanAttemptRef);

  useEffect(() => {
    if (!rulePath) return;
    if (!hasLoadedFiles) {
      if (initialLoadAttemptRef.current === selectionKey) return;
      initialLoadAttemptRef.current = selectionKey;
      void loadFiles({ selectInitial: false });
      return;
    }
    if (!targetRule) {
      if (forcedScanAttemptRef.current === selectionKey) return;
      forcedScanAttemptRef.current = selectionKey;
      void loadFiles({ force: true, selectInitial: false }).finally(() => {
        setCompletedForcedScanKey(selectionKey);
      });
      return;
    }
    if (!targetRule.exists) return;
    // 回滚未完成/待核对态严禁自动触发普通 read() 导入磁盘内容写入历史。
    if (
      syncVerificationPendingRuleIds.includes(targetRule.id) ||
      errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
    ) {
      return;
    }
    const selectionPending =
      selectedRuleId === targetRule.id && (isLoading || Boolean(error));
    if (currentFileId !== targetRule.id && !selectionPending) {
      void selectRule(targetRule.id);
    }
  }, [
    currentFileId,
    error,
    errorCode,
    hasLoadedFiles,
    isLoading,
    loadFiles,
    rulePath,
    selectedRuleId,
    selectionKey,
    selectRule,
    syncVerificationPendingRuleIds,
    targetRule,
  ]);

  return {
    hasCompletedForcedScan: completedForcedScanKey === selectionKey,
    retry,
  };
}

function useAgentRuleWorkspaceState(agent: ManagedAgentSummary) {
  const availableFiles = useRulesStore((state) => state.availableFiles);
  const selectedRuleId = useRulesStore((state) => state.selectedRuleId);
  const currentFile = useRulesStore((state) => state.currentFile);
  const hasLoadedFiles = useRulesStore((state) => state.hasLoadedFiles);
  const isLoading = useRulesStore((state) => state.isLoading);
  const isSaving = useRulesStore((state) => state.isSaving);
  const error = useRulesStore((state) => state.error);
  const errorCode = useRulesStore((state) => state.errorCode);
  const syncVerificationPendingRuleIds = useRulesStore(
    (state) => state.syncVerificationPendingRuleIds,
  );
  const loadFiles = useRulesStore((state) => state.loadFiles);
  const selectRule = useRulesStore((state) => state.selectRule);
  const createRule = useRulesStore((state) => state.createRule);
  const rulePath = normalizeRulePath(agent.paths.rules);
  const selectionKey = `${agent.id}${SELECTION_KEY_SEPARATOR}${rulePath}`;
  const targetRule = useMemo(
    () => findAgentRule(agent, availableFiles),
    [agent, availableFiles],
  );
  const { hasCompletedForcedScan, retry } = useAgentRuleSynchronization({
    currentFileId: currentFile?.id,
    error,
    errorCode,
    hasLoadedFiles,
    isLoading,
    loadFiles,
    rulePath,
    selectedRuleId,
    selectionKey,
    selectRule,
    syncVerificationPendingRuleIds,
    targetRule,
  });

  const isTargetVerificationView = Boolean(
    targetRule &&
      currentFile?.id === targetRule.id &&
      (syncVerificationPendingRuleIds.includes(targetRule.id) ||
        errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE ||
        currentFile.syncStatus === "out-of-sync" ||
        currentFile.syncStatus === "sync-error"),
  );

  let missingRule: RuleFileDescriptor | null = null;
  if (targetRule && !targetRule.exists && !isTargetVerificationView) {
    missingRule = targetRule;
  } else if (
    !targetRule &&
    hasLoadedFiles &&
    hasCompletedForcedScan &&
    !error
  ) {
    missingRule = buildPendingCursorGlobalDescriptor(agent, rulePath);
  }

  return {
    createRule,
    error,
    errorCode,
    isLoading: isLoading || (!hasLoadedFiles && !error),
    isSaving,
    isTargetReady:
      (Boolean(targetRule?.exists) && currentFile?.id === targetRule?.id) ||
      isTargetVerificationView,
    missingRule,
    retry,
    rulePath,
  };
}

function AgentRuleCreatePrompt({
  agentName,
  error,
  errorCode,
  isCreating,
  onCreate,
  rule,
}: {
  agentName: string;
  error: string | null;
  errorCode?: typeof RULE_ROLLBACK_INCOMPLETE_ERROR_CODE | null;
  isCreating: boolean;
  onCreate: () => void;
  rule: RuleFileDescriptor;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-96 flex-1 flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
        <FilePlus2Icon aria-hidden="true" className="h-5 w-5" />
      </div>
      <h2 className="text-base font-semibold text-foreground">
        {t("agents.createRuleFileTitle", "Create {{fileName}}?", {
          fileName: rule.name,
        })}
      </h2>
      <p className="mt-2 max-w-lg text-sm leading-6 text-muted-foreground">
        {t(
          "agents.createRuleFileDescription",
          "{{agentName}} does not have this rules file yet. Create it at the declared location?",
          { agentName },
        )}
      </p>
      <code className="mt-3 max-w-xl break-all rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground">
        {rule.path}
      </code>
      <RuleOverrideNoticeBanner
        className="mt-4 w-full max-w-xl"
        ruleFileName={rule.name}
        overriddenByFileName={rule.overriddenByFileName}
        overrideRulePath={rule.overrideRulePath}
      />
      {error ? (
        <p className="mt-3 text-sm text-destructive">
          {errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            ? t(
                "rules.saveRollbackIncomplete",
                "Save failed; the target file may have been updated. Please verify its contents first.",
              )
            : t(
                "agents.createRuleFileFailed",
                "The rules file could not be created. Try again.",
              )}
        </p>
      ) : null}
      <button
        type="button"
        onClick={onCreate}
        disabled={isCreating}
        className="mt-5 inline-flex h-9 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isCreating ? (
          <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
        ) : (
          <FilePlus2Icon aria-hidden="true" className="h-4 w-4" />
        )}
        {isCreating
          ? t("agents.creatingRuleFile", "Creating {{fileName}}...", {
              fileName: rule.name,
            })
          : t("agents.createRuleFile", "Create {{fileName}}", {
              fileName: rule.name,
            })}
      </button>
    </div>
  );
}

function AgentRuleLoading() {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-48 flex-1 items-center justify-center gap-2 px-6 text-sm text-muted-foreground">
      <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
      {t("common.loading", "Loading...")}
    </div>
  );
}

function AgentRuleStatus({
  error,
  errorCode,
  onRetry,
}: {
  error: string | null;
  errorCode?: typeof RULE_ROLLBACK_INCOMPLETE_ERROR_CODE | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role={error ? "alert" : undefined}
      className="flex min-h-48 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
    >
      {error ? (
        <AlertCircleIcon
          aria-hidden="true"
          className="h-6 w-6 text-destructive"
        />
      ) : null}
      <p
        className={`max-w-md text-sm leading-6 ${
          error ? "text-destructive" : "text-muted-foreground"
        }`}
      >
        {error
          ? errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
            ? t(
                "rules.saveRollbackIncomplete",
                "Save failed; the target file may have been updated. Please verify its contents first.",
              )
            : t(
                "agents.assetLoadFailed",
                "Asset inventory could not be loaded.",
              )
          : t(
              "agents.noRulesDetected",
              "No rules file was detected for this Agent.",
            )}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex min-h-11 items-center gap-2 rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
        {t("common.retry", "Retry")}
      </button>
    </div>
  );
}

function ProjectRulesWorkspace({ agent }: { agent: ManagedAgentSummary }) {
  const { t } = useTranslation();
  const projects = useSettingsStore((state) => state.skillProjects);
  const [selectedProjectId, setSelectedProjectId] = useState(
    () => projects[0]?.id ?? "",
  );
  const availableFiles = useRulesStore((state) => state.availableFiles);
  const currentFile = useRulesStore((state) => state.currentFile);
  const hasLoadedFiles = useRulesStore((state) => state.hasLoadedFiles);
  const isLoading = useRulesStore((state) => state.isLoading);
  const isSaving = useRulesStore((state) => state.isSaving);
  const error = useRulesStore((state) => state.error);
  const errorCode = useRulesStore((state) => state.errorCode);
  const syncVerificationPendingRuleIds = useRulesStore(
    (state) => state.syncVerificationPendingRuleIds,
  );
  const loadFiles = useRulesStore((state) => state.loadFiles);
  const selectRule = useRulesStore((state) => state.selectRule);
  const addProjectRule = useRulesStore((state) => state.addProjectRule);
  const createRule = useRulesStore((state) => state.createRule);
  const ruleKind = agent.paths.projectRuleKind ?? "cursor";
  const rulePlatformId = ruleKind === "cursor" ? "cursor" : "workspace";
  const ruleFileName =
    agent.paths.projectRules
      ?.split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? "AGENTS.md";
  const selectedProject =
    projects.find((project) => project.id === selectedProjectId) ?? projects[0];
  const targetPath = selectedProject
    ? joinRulePath(selectedProject.rootPath, agent.paths.projectRules ?? "")
    : "";
  const targetRule = availableFiles.find(
    (file) =>
      file.id.startsWith("project:") &&
      file.platformId === rulePlatformId &&
      normalizeRulePath(file.path) === normalizeRulePath(targetPath),
  );

  useEffect(() => {
    if (!hasLoadedFiles && !isLoading && !error) {
      void loadFiles({ selectInitial: false });
    }
  }, [error, hasLoadedFiles, isLoading, loadFiles]);

  useEffect(() => {
    if (!targetRule?.exists || currentFile?.id === targetRule.id || isLoading) {
      return;
    }
    if (
      syncVerificationPendingRuleIds.includes(targetRule.id) ||
      errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE
    ) {
      return;
    }
    void selectRule(targetRule.id);
  }, [
    currentFile?.id,
    errorCode,
    isLoading,
    selectRule,
    syncVerificationPendingRuleIds,
    targetRule,
  ]);

  if (projects.length === 0) {
    return (
      <div className="flex min-h-48 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
        {t("skill.noProjects", "No projects yet")}
      </div>
    );
  }

  let pendingRuleIdSuffix = "";
  let pendingPlatformName = selectedProject.name;
  if (ruleKind === "cursor") {
    pendingRuleIdSuffix = ".cursor";
    pendingPlatformName = `${selectedProject.name} / ${agent.name}`;
  }
  const pendingRule: RuleFileDescriptor = targetRule ?? {
    id: `project:${selectedProject.id}${pendingRuleIdSuffix}`,
    platformId: rulePlatformId,
    platformName: pendingPlatformName,
    platformIcon: agent.icon,
    platformDescription: `${agent.name} project rules`,
    name: ruleFileName,
    description: `${agent.name} project rules`,
    path: targetPath,
    targetPath,
    projectRootPath: selectedProject.rootPath,
    exists: false,
    group: "workspace",
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border px-5 py-3">
        <label className="flex max-w-md items-center gap-3 text-sm font-medium text-foreground">
          <span>{t("agents.selectRuleProject", "Select project")}</span>
          <select
            aria-label={t("agents.selectRuleProject", "Select project")}
            className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground"
            value={selectedProject.id}
            onChange={(event) => setSelectedProjectId(event.target.value)}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!hasLoadedFiles || (isLoading && !targetRule) ? (
        <AgentRuleLoading />
      ) : targetRule &&
        currentFile?.id === targetRule.id &&
        (targetRule.exists ||
          syncVerificationPendingRuleIds.includes(targetRule.id) ||
          errorCode === RULE_ROLLBACK_INCOMPLETE_ERROR_CODE) ? (
        <RulesManager embedded />
      ) : targetRule?.exists ? (
        <AgentRuleLoading />
      ) : (
        <AgentRuleCreatePrompt
          agentName={agent.name}
          error={error}
          errorCode={errorCode}
          isCreating={isLoading || isSaving}
          rule={pendingRule}
          onCreate={() => {
            void (async () => {
              if (!targetRule) {
                await addProjectRule({
                  id: `${selectedProject.id}${ruleKind === "cursor" ? ".cursor" : ""}`,
                  kind: ruleKind,
                  name: selectedProject.name,
                  rootPath: selectedProject.rootPath,
                });
              }
              const created = useRulesStore
                .getState()
                .availableFiles.find(
                  (file) =>
                    file.platformId === rulePlatformId &&
                    normalizeRulePath(file.path) ===
                      normalizeRulePath(targetPath),
                );
              if (created && !created.exists) await createRule(created.id);
            })().catch(() => undefined);
          }}
        />
      )}
    </div>
  );
}

function GlobalAgentRulesWorkspace({ agent }: { agent: ManagedAgentSummary }) {
  const { t } = useTranslation();
  const state = useAgentRuleWorkspaceState(agent);
  if (!state.rulePath) {
    return (
      <div className="flex min-h-48 flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
        {t("agents.notAvailable", "Not available")}
      </div>
    );
  }
  if (state.isLoading) return <AgentRuleLoading />;
  if (state.missingRule) {
    return (
      <AgentRuleCreatePrompt
        agentName={agent.name}
        error={state.error}
        errorCode={state.errorCode}
        isCreating={state.isSaving}
        onCreate={() => {
          void state.createRule(state.missingRule.id).catch(() => undefined);
        }}
        rule={state.missingRule}
      />
    );
  }
  if (state.isTargetReady) return <RulesManager embedded />;
  return (
    <AgentRuleStatus
      error={state.error}
      errorCode={state.errorCode}
      onRetry={state.retry}
    />
  );
}

type AgentRuleScopeTab = "global" | "project";

/**
 * 渲染同时声明用户级全局规则与项目级规则的 Agent（如 Cursor）双作用域工作区，允许用户在全局与项目规则之间自由切换。
 *
 * @param props - 包含当前 Agent 摘要的属性对象
 * @returns 双作用域切换栏与对应 Rules 工作区视图
 * @throws {Error} 本组件不主动抛出异常
 */
function DualScopeAgentRulesWorkspace({
  agent,
}: {
  agent: ManagedAgentSummary;
}) {
  const { t } = useTranslation();
  const [activeScope, setActiveScope] = useState<AgentRuleScopeTab>("global");
  const currentFile = useRulesStore((state) => state.currentFile);
  const draftContent = useRulesStore((state) => state.draftContent);
  const setDraftContent = useRulesStore((state) => state.setDraftContent);
  const draftByRuleKeyRef = useRef<Map<string, string>>(new Map());
  const restoredRuleKeyRef = useRef<string | null>(null);

  useEffect(() => {
    draftByRuleKeyRef.current.clear();
    restoredRuleKeyRef.current = null;
    setActiveScope("global");
  }, [agent.id]);

  // 按作用域 + 规则 ID 追踪并恢复未保存草稿，防止在全局与项目规则间来回切换时被重新读取的旧正文覆盖。
  useEffect(() => {
    if (!currentFile || !doesRuleBelongToScope(currentFile.id, activeScope)) {
      return;
    }

    const ruleKey = buildScopeDraftKey(activeScope, currentFile.id);
    if (restoredRuleKeyRef.current !== ruleKey) {
      restoredRuleKeyRef.current = ruleKey;
      const cachedDraft = draftByRuleKeyRef.current.get(ruleKey);
      if (cachedDraft !== undefined && cachedDraft !== currentFile.content) {
        setDraftContent(cachedDraft);
      }
      return;
    }

    if (draftContent !== currentFile.content) {
      draftByRuleKeyRef.current.set(ruleKey, draftContent);
    } else {
      draftByRuleKeyRef.current.delete(ruleKey);
    }
  }, [activeScope, currentFile, draftContent, setDraftContent]);

  const handleScopeChange = useCallback(
    (nextScope: AgentRuleScopeTab) => {
      if (nextScope === activeScope) {
        return;
      }
      const storeState = useRulesStore.getState();
      if (
        storeState.currentFile &&
        doesRuleBelongToScope(storeState.currentFile.id, activeScope)
      ) {
        const previousKey = buildScopeDraftKey(
          activeScope,
          storeState.currentFile.id,
        );
        if (storeState.draftContent !== storeState.currentFile.content) {
          draftByRuleKeyRef.current.set(previousKey, storeState.draftContent);
        } else {
          draftByRuleKeyRef.current.delete(previousKey);
        }
      }
      restoredRuleKeyRef.current = null;
      setActiveScope(nextScope);
    },
    [activeScope],
  );

  let globalButtonClass =
    "rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";
  let projectButtonClass =
    "rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";
  if (activeScope === "global") {
    globalButtonClass =
      "rounded-md bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm";
  } else {
    projectButtonClass =
      "rounded-md bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm";
  }

  let activeContent = <GlobalAgentRulesWorkspace agent={agent} />;
  if (activeScope === "project") {
    activeContent = <ProjectRulesWorkspace agent={agent} />;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border px-5 py-2.5">
        <div
          role="tablist"
          aria-label={t("rules.title", "Rules")}
          className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeScope === "global"}
            className={globalButtonClass}
            onClick={() => handleScopeChange("global")}
          >
            {t("rules.globalSection", "Global Rules")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeScope === "project"}
            className={projectButtonClass}
            onClick={() => handleScopeChange("project")}
          >
            {t("rules.projectSection", "Project Rules")}
          </button>
        </div>
      </div>
      {activeContent}
    </div>
  );
}

/**
 * 根据 Agent 声明的全局与项目级规则路径选择渲染对应的规则工作区。
 *
 * @param props - 包含当前 Agent 摘要的属性对象
 * @returns 全局规则、项目规则或双作用域规则工作区
 * @throws {Error} 本组件不主动抛出异常
 */
export function AgentRulesWorkspace({ agent }: { agent: ManagedAgentSummary }) {
  const hasGlobalRules = Boolean(agent.paths.rules?.trim());
  const hasProjectRules = Boolean(agent.paths.projectRules?.trim());
  if (hasGlobalRules && hasProjectRules) {
    return <DualScopeAgentRulesWorkspace agent={agent} />;
  }
  if (hasProjectRules) {
    return <ProjectRulesWorkspace agent={agent} />;
  }
  return <GlobalAgentRulesWorkspace agent={agent} />;
}
