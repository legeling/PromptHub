import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { WorkspaceSnapshotProgressEvent } from "@prompthub/shared/types/workspace-snapshot";
import { downloadSelectiveExport } from "../../../services/database-backup";
import {
  formatBackupExportError,
  isBackupExportCanceled,
} from "../../../services/backup-export-errors";
import {
  runFullExportBackup,
  type FullExportBackupOptions,
} from "../../../services/backup-orchestrator";
import { useToast } from "../../ui/Toast";
import type {
  ExportScope,
  ExportScopeKey,
} from "./data-settings-controller-utils";

/** 面向备份卡片内联展示的导出报错状态。 */
export interface BackupExportErrorNotice {
  source: "full" | "selective";
  title: string;
  detail: string;
}

const DEFAULT_EXPORT_SCOPE: ExportScope = {
  prompts: true,
  folders: true,
  images: true,
  videos: true,
  aiConfig: true,
  settings: true,
  versions: false,
  rules: true,
  skills: true,
  mcp: true,
  plugins: true,
  agents: true,
};

/**
 * 构建选择性导出勾选列表项。
 *
 * @param translate - i18next 翻译函数
 * @returns 导出项键值与展示标签列表
 * @throws {never} 本函数不主动抛出异常
 */
function createExportScopeItems(
  translate: ReturnType<typeof useTranslation>["t"],
): Array<{ key: ExportScopeKey; label: string }> {
  return [
    ["prompts", "settings.exportPrompts", "Prompts"],
    ["folders", "settings.exportFolders", "Folders"],
    ["images", "settings.exportImages", "Media"],
    ["aiConfig", "settings.exportAiConfig", "AI Config"],
    ["settings", "settings.exportSettings", "Settings"],
    ["versions", "settings.exportVersions", "Version History"],
    ["rules", "settings.exportRules", "Rules"],
    ["skills", "settings.exportSkills", "Skills"],
    ["mcp", "settings.exportMcp", "MCP"],
    ["plugins", "settings.exportPlugins", "Plugins"],
    ["agents", "settings.exportAgents", "Agents"],
  ].map(([key, translationKey, fallback]) => ({
    key: key as ExportScopeKey,
    label: translate(translationKey, fallback),
  }));
}

/**
 * 管理选择性导出的范围勾选状态。
 *
 * @returns 导出范围状态、更新函数与渲染标签项
 * @throws {never} 本函数不主动抛出异常
 */
function useExportScope() {
  const { t } = useTranslation();
  const [exportScope, setExportScope] = useState(DEFAULT_EXPORT_SCOPE);
  const exportScopeItems = useMemo(() => createExportScopeItems(t), [t]);
  return { exportScope, setExportScope, exportScopeItems };
}

/**
 * 订阅主进程工作区快照导出实时进度，并在组件卸载时可靠注销监听。
 * 兼容 Web 端或未注入 preload 事件监听器的运行环境。
 *
 * @returns 当前进度事件与手动重置方法
 * @throws {never} 本函数不主动抛出异常
 */
function useFullBackupProgressSubscription() {
  const [fullBackupProgress, setFullBackupProgress] =
    useState<WorkspaceSnapshotProgressEvent | null>(null);

  useEffect(() => {
    const subscribe = window.electron?.onWorkspaceSnapshotProgress;
    if (typeof subscribe !== "function") {
      return undefined;
    }

    const unsubscribe = subscribe((event) => {
      if (event.action !== "export") {
        return;
      }
      setFullBackupProgress(event);
    });

    return () => {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
    };
  }, []);

  const resetFullBackupProgress = useCallback(() => {
    setFullBackupProgress(null);
  }, []);

  return { fullBackupProgress, resetFullBackupProgress };
}

/**
 * 编排选择性导出与全量备份请求，提供并发防重入、实时进度状态、不含媒体保底开关与明确错误透出。
 *
 * @param currentVersion - 当前应用版本号
 * @returns 导出相关状态与事件处理函数
 * @throws {never} 导出异常均在内部捕获并转化为清晰的用户提示
 */
export function useBackupExportActions(currentVersion: string) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const scope = useExportScope();
  const { fullBackupProgress, resetFullBackupProgress } =
    useFullBackupProgressSubscription();

  const [includeFullBackupMedia, setIncludeFullBackupMedia] = useState(true);
  const [activeExportKind, setActiveExportKind] = useState<
    "full" | "selective" | null
  >(null);
  const [exportError, setExportError] =
    useState<BackupExportErrorNotice | null>(null);

  const activeExportRef = useRef<"full" | "selective" | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const isSelectiveExporting = activeExportKind === "selective";
  const isFullBackingUp = activeExportKind === "full";

  const clearExportError = useCallback(() => {
    setExportError(null);
  }, []);

  const handleSelectiveExport = useCallback(async () => {
    if (activeExportRef.current !== null) {
      return;
    }
    activeExportRef.current = "selective";
    setActiveExportKind("selective");
    setExportError(null);

    try {
      await downloadSelectiveExport(scope.exportScope);
      if (!isMountedRef.current) {
        return;
      }
      showToast(t("toast.exportSuccess"), "success");
    } catch (error) {
      if (!isMountedRef.current || isBackupExportCanceled(error)) {
        return;
      }
      console.error("Selective export failed:", error);
      const formatted = formatBackupExportError(error, t);
      setExportError({
        source: "selective",
        title: formatted.title,
        detail: formatted.detail,
      });
      showToast(formatted.toastMessage, "error");
    } finally {
      activeExportRef.current = null;
      if (isMountedRef.current) {
        setActiveExportKind(null);
      }
    }
  }, [scope.exportScope, showToast, t]);

  const handleFullBackup = useCallback(async () => {
    if (activeExportRef.current !== null) {
      return;
    }
    activeExportRef.current = "full";
    setActiveExportKind("full");
    setExportError(null);
    resetFullBackupProgress();

    const options: FullExportBackupOptions = {
      currentVersion,
      recordManualBackup: true,
    };
    if (!includeFullBackupMedia) {
      options.includeMedia = false;
    }

    try {
      await runFullExportBackup(options);
      if (!isMountedRef.current) {
        return;
      }
      showToast(t("toast.exportSuccess"), "success");
    } catch (error) {
      if (!isMountedRef.current) {
        return;
      }
      if (isBackupExportCanceled(error)) {
        resetFullBackupProgress();
        return;
      }
      console.error("Backup failed:", error);
      const formatted = formatBackupExportError(error, t);
      setExportError({
        source: "full",
        title: formatted.title,
        detail: formatted.detail,
      });
      showToast(formatted.toastMessage, "error");
    } finally {
      activeExportRef.current = null;
      if (isMountedRef.current) {
        setActiveExportKind(null);
      }
    }
  }, [
    currentVersion,
    includeFullBackupMedia,
    resetFullBackupProgress,
    showToast,
    t,
  ]);

  return {
    ...scope,
    includeFullBackupMedia,
    setIncludeFullBackupMedia,
    isSelectiveExporting,
    isFullBackingUp,
    fullBackupProgress,
    exportError,
    clearExportError,
    handleSelectiveExport,
    handleFullBackup,
  };
}
