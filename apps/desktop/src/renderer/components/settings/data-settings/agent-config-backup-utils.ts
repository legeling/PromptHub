import { getPlatformById } from "@prompthub/shared/constants/platforms";
import type {
  AgentConfigBackupPublicEntry,
  AgentLegacyArtifactExecuteResponse,
  AgentLegacyArtifactPublicEntry,
} from "@prompthub/shared/types";
import type { TFunction } from "i18next";
import { isWebRuntime } from "../../../runtime";

export type LegacyArtifactUiGroup =
  | "migrate"
  | "cleanup"
  | "protected"
  | "readonly";

export type LegacyExecutionOutcome = "success" | "warning" | "error";

const MACOS_HOME_PREFIX_PATTERN = /^(\/private)?\/Users\/[^/]+(\/.*)?$/u;
const LINUX_HOME_PREFIX_PATTERN = /^\/home\/[^/]+(\/.*)?$/u;
const WINDOWS_HOME_PREFIX_PATTERN =
  /^[A-Za-z]:[/\\]Users[/\\][^/\\]+([/\\].*)?$/iu;

const ERROR_CODE_PATTERN =
  /(AGENT_CONFIG_BACKUP_[A-Z0-9_]+|LEGACY_ARTIFACT_[A-Z0-9_]+)/u;

const ERROR_CODE_TO_I18N_KEY: Record<string, string> = {
  AGENT_CONFIG_BACKUP_LATEST_PROTECTED:
    "settings.agentConfigBackup.errLatestProtected",
  AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE:
    "settings.agentConfigBackup.errEncryptionUnavailable",
  AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED:
    "settings.agentConfigBackup.errAgentUnsupported",
  AGENT_CONFIG_BACKUP_INVALID: "settings.agentConfigBackup.errBackupInvalid",
  AGENT_CONFIG_BACKUP_IN_PROGRESS:
    "settings.agentConfigBackup.errBackupInProgress",
  AGENT_CONFIG_BACKUP_SIZE_INVALID:
    "settings.agentConfigBackup.errBackupSizeInvalid",
  AGENT_CONFIG_BACKUP_ENCODING_INVALID:
    "settings.agentConfigBackup.errBackupEncodingInvalid",
  AGENT_CONFIG_BACKUP_PATH_INVALID:
    "settings.agentConfigBackup.errBackupPathInvalid",
  AGENT_CONFIG_BACKUP_TARGET_REQUIRED:
    "settings.agentConfigBackup.errBackupTargetRequired",
  AGENT_CONFIG_BACKUP_ENTRY_COLLISION:
    "settings.agentConfigBackup.errOperationFailed",
  AGENT_CONFIG_BACKUP_INPUT_INVALID:
    "settings.agentConfigBackup.errInputInvalid",
  AGENT_CONFIG_BACKUP_OPERATION_FAILED:
    "settings.agentConfigBackup.errOperationFailed",
  LEGACY_ARTIFACT_PATH_INVALID:
    "settings.agentConfigBackup.errLegacyPathInvalid",
  LEGACY_ARTIFACT_PREVIEW_EXPIRED:
    "settings.agentConfigBackup.errPreviewExpired",
  LEGACY_ARTIFACT_PREVIEW_NOT_FOUND:
    "settings.agentConfigBackup.errPreviewExpired",
  LEGACY_ARTIFACT_MODIFIED: "settings.agentConfigBackup.errLegacyModified",
  LEGACY_ARTIFACT_SIZE_INVALID:
    "settings.agentConfigBackup.errLegacySizeInvalid",
  LEGACY_ARTIFACT_PROTECTED: "settings.agentConfigBackup.errLegacyProtected",
  LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS:
    "settings.agentConfigBackup.errLegacyActive",
  LEGACY_ARTIFACT_MISSING: "settings.agentConfigBackup.errLegacyMissing",
  LEGACY_ARTIFACT_NOT_FOUND: "settings.agentConfigBackup.errLegacyMissing",
  LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED:
    "settings.agentConfigBackup.errLegacyVerifyFailed",
  LEGACY_ARTIFACT_DELETE_FAILED:
    "settings.agentConfigBackup.errLegacyDeleteFailed",
  LEGACY_ARTIFACT_CATEGORY_MISMATCH:
    "settings.agentConfigBackup.errOperationFailed",
  LEGACY_ARTIFACT_INPUT_INVALID: "settings.agentConfigBackup.errInputInvalid",
  LEGACY_ARTIFACT_OPERATION_FAILED:
    "settings.agentConfigBackup.errOperationFailed",
};

/**
 * 判断当前渲染环境是否具备桌面端集中配置备份与历史残留治理 Preload 接口。
 * Web 模式或缺少任一受控接口时返回 false，自动隐藏桌面入口避免报错。
 */
export function hasDesktopAgentConfigBackupApi(): boolean {
  if (isWebRuntime()) {
    return false;
  }
  if (typeof window === "undefined") {
    return false;
  }
  const agentApi = window.api?.agent;
  if (!agentApi) {
    return false;
  }
  return (
    typeof agentApi.listConfigBackups === "function" &&
    typeof agentApi.restoreConfigBackup === "function" &&
    typeof agentApi.deleteConfigBackup === "function" &&
    typeof agentApi.previewLegacyArtifacts === "function" &&
    typeof agentApi.executeLegacyArtifacts === "function"
  );
}

/**
 * 将 `agentId` 解析为面向用户的品牌名称（含 Grok Build / Devin Desktop 等新品牌名）。
 */
export function getAgentBackupDisplayName(
  agentId: string,
  t: TFunction,
): string {
  if (agentId === "project") {
    return t("settings.agentConfigBackup.projectScopeLabel");
  }
  const platform = getPlatformById(agentId);
  if (platform) {
    return platform.name;
  }
  return agentId;
}

/**
 * 为 `restorable === false` 的备份条目返回面向用户的通俗原因说明。
 */
export function getBackupUnrestorableReason(
  entry: AgentConfigBackupPublicEntry,
  t: TFunction,
): string {
  if (entry.agentId === "project") {
    return t("settings.agentConfigBackup.unrestorableProject");
  }
  if (entry.encrypted) {
    return t("settings.agentConfigBackup.unrestorableEncrypted");
  }
  if (entry.legacy && !entry.sha256) {
    return t("settings.agentConfigBackup.unrestorableLegacy");
  }
  return t("settings.agentConfigBackup.unrestorableGeneric");
}

/**
 * 将历史 `*.prompthub-*` 残留条目归入四个清晰交互分组：
 * 可迁入、可清理、受保护在用标记、进行中或超限只读。
 */
export function getLegacyArtifactUiGroup(
  entry: AgentLegacyArtifactPublicEntry,
): LegacyArtifactUiGroup {
  if (entry.category === "protected-marker") {
    return "protected";
  }
  if (entry.category === "active-in-progress" || !entry.actionable) {
    return "readonly";
  }
  if (entry.category === "migrate-to-central") {
    return "migrate";
  }
  if (entry.category === "cleanup-stale-temp") {
    return "cleanup";
  }
  return "readonly";
}

/**
 * 为历史残留条目返回通俗原因说明（含受保护标记与 > 2 MiB 无摘要超限只读说明）。
 */
export function getLegacyArtifactReasonText(
  entry: AgentLegacyArtifactPublicEntry,
  t: TFunction,
): string {
  if (entry.reason === "protected_ownership_marker") {
    return t("settings.agentConfigBackup.reasonProtectedMarker");
  }
  if (entry.reason === "legacy_config_backup") {
    return t("settings.agentConfigBackup.reasonLegacyBackup");
  }
  if (entry.reason === "stale_temp_artifact") {
    return t("settings.agentConfigBackup.reasonStaleTemp");
  }
  if (entry.reason === "active_temp_artifact") {
    return t("settings.agentConfigBackup.reasonActiveTemp");
  }
  if (entry.reason === "exceeds_size_limit") {
    return t("settings.agentConfigBackup.reasonExceedsSizeLimit");
  }
  return t("settings.agentConfigBackup.reasonActiveTemp");
}

/**
 * 从 IPC 异常对象中提取规范错误码（兼容 Electron 包装前缀）。
 */
export function extractAgentConfigBackupErrorCode(
  error: unknown,
): string | null {
  let rawMessage = "";
  if (error instanceof Error) {
    rawMessage = error.message;
  } else if (typeof error === "string") {
    rawMessage = error;
  }
  const match = rawMessage.match(ERROR_CODE_PATTERN);
  if (!match) {
    return null;
  }
  return match[1];
}

/**
 * 将底层错误码转换为通俗多语言提示，避免向用户暴露内部错误码或路径。
 */
export function formatAgentConfigBackupError(
  error: unknown,
  t: TFunction,
): string {
  const code = extractAgentConfigBackupErrorCode(error);
  if (code) {
    const key = ERROR_CODE_TO_I18N_KEY[code];
    if (key) {
      return t(key);
    }
  }
  return t("settings.agentConfigBackup.errOperationFailed");
}

/**
 * 将执行结果条目中的错误码转换为通俗提示。
 */
export function formatLegacyItemErrorCode(
  errorCode: string | null,
  t: TFunction,
): string {
  if (errorCode) {
    const key = ERROR_CODE_TO_I18N_KEY[errorCode];
    if (key) {
      return t(key);
    }
  }
  return t("settings.agentConfigBackup.errOperationFailed");
}

/**
 * 格式化字节数，保持与数据设置面板一致的展示口径。
 */
export function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }
  let digits = 2;
  if (value >= 10) {
    digits = 1;
  }
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

/**
 * 脱敏本机用户 HOME 前缀（兼容 macOS、Linux 与 Windows 用户主目录绝对路径），
 * 统一格式化为 `~/`，同时保留可辨识的相对层级、项目目录名与文件名。
 */
export function maskUserHomePath(rawPath: string | null | undefined): string {
  if (!rawPath) {
    return "";
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const macMatch = trimmed.match(MACOS_HOME_PREFIX_PATTERN);
  if (macMatch) {
    const rest = macMatch[2];
    if (rest) {
      return `~${rest}`;
    }
    return "~";
  }
  const linuxMatch = trimmed.match(LINUX_HOME_PREFIX_PATTERN);
  if (linuxMatch) {
    const rest = linuxMatch[1];
    if (rest) {
      return `~${rest}`;
    }
    return "~";
  }
  const windowsMatch = trimmed.match(WINDOWS_HOME_PREFIX_PATTERN);
  if (windowsMatch) {
    const rest = windowsMatch[1];
    if (rest) {
      return `~${rest.replace(/\\/gu, "/")}`;
    }
    return "~";
  }
  return trimmed;
}

/**
 * 依据迁移/清理结果计数判定摘要视觉状态，确保存在失败或拒绝项时
 * 绝不展示绿色「已完成」。
 */
export function getLegacyExecutionOutcome(
  result: AgentLegacyArtifactExecuteResponse,
): LegacyExecutionOutcome {
  const hasFailures = result.failedCount > 0 || result.rejectedCount > 0;
  const hasSuccesses = result.migratedCount > 0 || result.deletedCount > 0;
  if (hasFailures) {
    if (!hasSuccesses) {
      return "error";
    }
    return "warning";
  }
  if (result.skippedCount > 0 && !hasSuccesses) {
    return "warning";
  }
  return "success";
}

/**
 * 将目标元素向上查找的弹窗滚动容器全部复位至顶部（`scrollTop = 0`），
 * 兼容真实浏览器计算样式与测试环境中的 `overflow-y-auto` 容器。
 */
export function scrollScrollableAncestorsToTop(
  element: HTMLElement | null,
): void {
  let current: HTMLElement | null = null;
  if (element) {
    current = element.parentElement;
  }
  while (
    current &&
    current !== document.body &&
    current !== document.documentElement
  ) {
    let isScrollable =
      current.scrollTop > 0 || current.classList.contains("overflow-y-auto");
    if (
      !isScrollable &&
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function"
    ) {
      const overflowY = window.getComputedStyle(current).overflowY;
      if (
        overflowY === "auto" ||
        overflowY === "scroll" ||
        overflowY === "overlay"
      ) {
        isScrollable = true;
      }
    }
    if (isScrollable) {
      current.scrollTop = 0;
    }
    current = current.parentElement;
  }
}
