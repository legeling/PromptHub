import { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcwIcon, SaveIcon, XIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  getPlatformById,
  getPlatformRootTemplate,
} from "@prompthub/shared/constants/platforms";
import type {
  CustomAgentConfig,
  ManagedAgentSummary,
} from "@prompthub/shared/types";
import {
  DEFAULT_CODEX_IDENTITY,
  normalizeAgentIdentityPreferences,
} from "../../services/agent-identity";
import { getEffectiveBuiltinAgentConfig } from "../../services/agent-root-paths";
import { buildBuiltinAgentPathOverride } from "../../services/agent-edit-adapter";
import { getRendererPlatform } from "../../services/runtime-platform";
import { useSettingsStore } from "../../stores/settings.store";
import {
  BuiltinAgentEditor,
  type BuiltinAgentEditDraft,
} from "../settings/BuiltinAgentEditor";
import { ToggleSwitch } from "../settings/shared";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";

const CODEX_PLATFORM_ID = "codex";
const INITIAL_DIALOG_SESSION_ID = 0;
const FALLBACK_AGENT_TITLE = "Agent";
const CUSTOM_DIALOG_KEY_KIND = "custom";
const BUILTIN_DIALOG_KEY_KIND = "builtin";
const CUSTOM_FOUND_SUFFIX = "found";
const CUSTOM_MISSING_SUFFIX = "missing";

interface AgentSettingsDialogProps {
  agent: ManagedAgentSummary | null;
  isOpen: boolean;
  onClose: () => void;
}

const EMPTY_DRAFT: BuiltinAgentEditDraft = {
  rootPath: "",
  skillsPath: "",
  mcpPath: "",
  pluginsPath: "",
  rulesPath: "",
  agentsPath: "",
  commandsPath: "",
  configPaths: "",
  identity: DEFAULT_CODEX_IDENTITY,
};

/**
 * 将生效的内置或自定义 Agent 路径配置转换为弹窗表单草稿结构。
 *
 * @param config 生效的路径配置对象
 * @param identity Codex 身份偏好（非 Codex 平台保持默认值）
 * @returns {BuiltinAgentEditDraft} 表单可编辑草稿对象
 * @throws {Error} 本函数不主动抛出异常
 */
function toDraft(
  config: {
    rootPath?: string;
    skillsRelativePath?: string;
    mcpRelativePath?: string;
    pluginsRelativePath?: string;
    rulesRelativePath?: string;
    agentsRelativePath?: string;
    commandsRelativePath?: string;
    configRelativePaths?: string[];
  },
  identity = DEFAULT_CODEX_IDENTITY,
): BuiltinAgentEditDraft {
  return {
    rootPath: config.rootPath || "",
    skillsPath: config.skillsRelativePath || "",
    mcpPath: config.mcpRelativePath || "",
    pluginsPath: config.pluginsRelativePath || "",
    rulesPath: config.rulesRelativePath || "",
    agentsPath: config.agentsRelativePath || "",
    commandsPath: config.commandsRelativePath || "",
    configPaths: (config.configRelativePaths || []).join(", "),
    identity,
  };
}

/**
 * 将逗号分隔的配置文件路径输入解析为去空白后的相对路径数组。
 *
 * @param {string} value 表单输入框字符串
 * @returns {string[]} 过滤空项后的相对路径数组
 * @throws {Error} 本函数不主动抛出异常
 */
function parseConfigPaths(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * 将自定义 Agent 配置转换为弹窗表单草稿。
 *
 * @param {CustomAgentConfig} agent 自定义 Agent 配置对象
 * @returns {BuiltinAgentEditDraft} 表单可编辑草稿对象
 * @throws {Error} 本函数不主动抛出异常
 */
function getCustomDraft(agent: CustomAgentConfig): BuiltinAgentEditDraft {
  return toDraft(agent);
}

/**
 * 从未知异常对象中提取用户可读的错误描述。
 *
 * @param {unknown} error 捕获到的异常值
 * @returns {string} 可展示给用户的错误消息
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveSaveErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * 生成当前打开弹窗对应的唯一会话初始化键，避免保存失败回滚时冲掉用户草稿。
 *
 * @param {ManagedAgentSummary} agent 当前编辑的 Agent 摘要
 * @param {boolean} hasCustomRecord 是否已解析到对应的自定义 Agent 记录
 * @returns {string} 弹窗会话初始化键
 * @throws {Error} 本函数不主动抛出异常
 */
function buildDialogInitializationKey(
  agent: ManagedAgentSummary,
  hasCustomRecord: boolean,
): string {
  if (agent.isCustom) {
    let availabilitySuffix = CUSTOM_MISSING_SUFFIX;
    if (hasCustomRecord) {
      availabilitySuffix = CUSTOM_FOUND_SUFFIX;
    }

    return `${CUSTOM_DIALOG_KEY_KIND}:${agent.id}:${availabilitySuffix}`;
  }

  return `${BUILTIN_DIALOG_KEY_KIND}:${agent.id}`;
}

/**
 * Agent 根目录与资产路径设置弹窗。
 *
 * 保存时严格等待主进程校验并原子持久化成功后再关闭对话框；
 * 持久化失败时保持弹窗打开、展示错误横幅与 Toast，并保留草稿供用户修正重试。
 *
 * @param {AgentSettingsDialogProps} props 弹窗属性
 * @returns 渲染后的设置弹窗组件
 * @throws {Error} 持久化异常在组件内部捕获并展示，不向 React 渲染树抛出未捕获错误
 */
export function AgentSettingsDialog({
  agent,
  isOpen,
  onClose,
}: AgentSettingsDialogProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const builtinAgentOverrides = useSettingsStore(
    (state) => state.builtinAgentOverrides,
  );
  const agentIdentityPreferences = useSettingsStore(
    (state) => state.agentIdentityPreferences,
  );
  const customAgents = useSettingsStore((state) => state.customAgents);
  const updateBuiltinAgentOverride = useSettingsStore(
    (state) => state.updateBuiltinAgentOverride,
  );
  const updateCustomAgent = useSettingsStore(
    (state) => state.updateCustomAgent,
  );

  const [draft, setDraft] = useState<BuiltinAgentEditDraft>(EMPTY_DRAFT);
  const [customName, setCustomName] = useState("");
  const [customEnabled, setCustomEnabled] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const dialogSessionIdRef = useRef(INITIAL_DIALOG_SESSION_ID);
  const initializedDialogKeyRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      dialogSessionIdRef.current += 1;
    };
  }, []);

  const platform = useMemo(() => {
    if (agent?.isCustom) {
      return undefined;
    }

    return getPlatformById(agent?.id || "");
  }, [agent?.id, agent?.isCustom]);

  const customAgent = useMemo(() => {
    return customAgents.find((item) => item.id === agent?.id);
  }, [agent?.id, customAgents]);

  useEffect(() => {
    if (!isOpen || !agent) {
      if (initializedDialogKeyRef.current !== null) {
        // 弹窗关闭时推进会话号，确保任何未决的旧保存结果在重新打开后被安全忽略。
        dialogSessionIdRef.current += 1;
        initializedDialogKeyRef.current = null;
        setIsSaving(false);
        setSaveError(null);
      }

      return;
    }

    const nextDialogKey = buildDialogInitializationKey(
      agent,
      Boolean(customAgent),
    );
    if (initializedDialogKeyRef.current === nextDialogKey) {
      return;
    }

    initializedDialogKeyRef.current = nextDialogKey;
    dialogSessionIdRef.current += 1;
    setIsSaving(false);
    setSaveError(null);

    if (agent.isCustom && customAgent) {
      setDraft(getCustomDraft(customAgent));
      setCustomName(customAgent.name);
      setCustomEnabled(customAgent.enabled !== false);
      return;
    }

    if (!platform) {
      setDraft({
        ...EMPTY_DRAFT,
        rootPath: agent.paths.root,
      });
      return;
    }

    const effectiveConfig = getEffectiveBuiltinAgentConfig(
      platform,
      agent.paths.root,
      builtinAgentOverrides[platform.id],
    );
    let identity = DEFAULT_CODEX_IDENTITY;
    if (platform.id === CODEX_PLATFORM_ID) {
      identity = normalizeAgentIdentityPreferences(
        agentIdentityPreferences,
      ).codex!;
    }

    setDraft(toDraft(effectiveConfig, identity));
  }, [
    agent,
    agentIdentityPreferences,
    builtinAgentOverrides,
    customAgent,
    isOpen,
    platform,
  ]);

  const handleClose = () => {
    // 取消或关闭时立即作废当前会话，防止在途保存请求返回后误关闭后续打开的弹窗。
    dialogSessionIdRef.current += 1;
    setIsSaving(false);
    setSaveError(null);
    onClose();
  };

  const handleDraftChange = (nextDraft: BuiltinAgentEditDraft) => {
    setSaveError(null);
    setDraft(nextDraft);
  };

  const resetDraft = () => {
    if (!agent || isSaving) {
      return;
    }

    setSaveError(null);

    if (agent.isCustom && customAgent) {
      setDraft(getCustomDraft(customAgent));
      setCustomName(customAgent.name);
      setCustomEnabled(customAgent.enabled !== false);
      return;
    }

    if (!platform) {
      return;
    }

    const defaultRoot = getPlatformRootTemplate(
      platform,
      getRendererPlatform(),
    );
    setDraft(
      toDraft(
        getEffectiveBuiltinAgentConfig(platform, defaultRoot, undefined),
        DEFAULT_CODEX_IDENTITY,
      ),
    );
  };

  const save = async () => {
    if (!agent || isSaving) {
      return;
    }

    const activeSessionId = dialogSessionIdRef.current;
    setIsSaving(true);
    setSaveError(null);

    try {
      if (agent.isCustom) {
        await updateCustomAgent(agent.id, {
          name: customName,
          rootPath: draft.rootPath,
          enabled: customEnabled,
          skillsRelativePath: draft.skillsPath,
          mcpRelativePath: draft.mcpPath,
          pluginsRelativePath: draft.pluginsPath,
          rulesRelativePath: draft.rulesPath,
          agentsRelativePath: draft.agentsPath,
          commandsRelativePath: draft.commandsPath,
          configRelativePaths: parseConfigPaths(draft.configPaths),
        });
      } else if (platform) {
        const pathOverride = buildBuiltinAgentPathOverride(
          platform,
          draft.rootPath,
          draft,
        );
        if (agent.id === CODEX_PLATFORM_ID) {
          await updateBuiltinAgentOverride(agent.id, pathOverride, {
            codexIdentity: draft.identity,
          });
        } else {
          await updateBuiltinAgentOverride(agent.id, pathOverride);
        }
      }

      if (
        !isMountedRef.current ||
        dialogSessionIdRef.current !== activeSessionId
      ) {
        return;
      }

      onClose();
    } catch (error) {
      if (
        !isMountedRef.current ||
        dialogSessionIdRef.current !== activeSessionId
      ) {
        return;
      }

      const errorMessage = resolveSaveErrorMessage(error);
      setSaveError(errorMessage);
      showToast(errorMessage, "error");
    } finally {
      if (
        isMountedRef.current &&
        dialogSessionIdRef.current === activeSessionId
      ) {
        setIsSaving(false);
      }
    }
  };

  const browseRoot = async () => {
    if (isSaving) {
      return;
    }

    const activeSessionId = dialogSessionIdRef.current;
    const selectedPath = await window.electron?.selectFolder?.();

    // 目录选择器为异步系统对话框，返回前若已关闭、取消或切换 Agent，必须丢弃过期路径避免串台。
    if (
      !selectedPath ||
      !isMountedRef.current ||
      dialogSessionIdRef.current !== activeSessionId
    ) {
      return;
    }

    setSaveError(null);
    setDraft((current) => {
      return {
        ...current,
        rootPath: selectedPath,
      };
    });
  };

  const canEditAgent = Boolean(
    agent &&
      ((agent.isCustom && customAgent) || (!agent.isCustom && platform)),
  );
  const actionsDisabled = !agent || (!agent.isCustom && !platform) || isSaving;

  let customFieldsSection = null;
  if (agent?.isCustom) {
    customFieldsSection = (
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t("settings.customAgentNameLabel", "Agent name")}
          </span>
          <input
            type="text"
            value={customName}
            disabled={isSaving}
            onChange={(event) => {
              setSaveError(null);
              setCustomName(event.target.value);
            }}
            className="h-10 w-full rounded-md bg-muted px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
          />
        </label>
        <div className="flex h-10 items-center gap-3">
          <span className="text-sm font-medium text-foreground">
            {t("settings.platformEnabled", "Enabled")}
          </span>
          <ToggleSwitch
            checked={customEnabled}
            disabled={isSaving}
            onChange={(checked) => {
              setSaveError(null);
              setCustomEnabled(checked);
            }}
            ariaLabel={t("settings.platformEnabled", "Enabled")}
          />
        </div>
      </div>
    );
  }

  let editorSection = (
    <p className="text-sm text-muted-foreground">
      {t(
        "agents.agentSettingsUnavailable",
        "This Agent does not expose editable path settings.",
      )}
    </p>
  );
  if (agent && canEditAgent) {
    editorSection = (
      <BuiltinAgentEditor
        platform={platform}
        isCustom={agent.isCustom}
        value={draft}
        onChange={handleDraftChange}
        onBrowseRoot={() => void browseRoot()}
        disabled={isSaving}
      />
    );
  }

  let errorAlertSection = null;
  if (saveError !== null) {
    errorAlertSection = (
      <div
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
      >
        <span className="font-medium">
          {t("common.saveFailed", "Save failed")}:{" "}
        </span>
        <span>{saveError}</span>
      </div>
    );
  }

  let saveButtonLabel = t("common.save", "Save");
  if (isSaving) {
    saveButtonLabel = t("common.saving", "Saving...");
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={t("agents.editAgentTitle", {
        agent: agent?.name || FALLBACK_AGENT_TITLE,
      })}
      subtitle={t(
        "agents.editAgentDesc",
        "Update this Agent's root and asset paths without leaving the workspace.",
      )}
      size="xl"
    >
      <div className="space-y-5">
        {errorAlertSection}
        {customFieldsSection}
        {editorSection}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <button
            type="button"
            onClick={resetDraft}
            disabled={actionsDisabled}
            className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RotateCcwIcon aria-hidden="true" className="h-4 w-4" />
            {t("common.reset", "Reset")}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-accent"
            >
              <XIcon aria-hidden="true" className="h-4 w-4" />
              {t("common.cancel", "Cancel")}
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={actionsDisabled}
              className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <SaveIcon aria-hidden="true" className="h-4 w-4" />
              {saveButtonLabel}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
