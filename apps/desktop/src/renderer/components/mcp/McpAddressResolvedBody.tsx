import { useTranslation } from "react-i18next";
import {
  AlertTriangleIcon,
  DownloadIcon,
  GlobeIcon,
  Loader2Icon,
  ShieldAlertIcon,
  XIcon,
} from "lucide-react";
import type {
  McpAddressResolveResult,
  McpAddressSourceKind,
} from "@prompthub/shared/types/mcp";
import { McpAddressEnvFields } from "./McpAddressEnvFields";
import styles from "./McpAddressInstallCard.module.css";

interface McpAddressResolvedBodyProps {
  resolved: McpAddressResolveResult;
  envValues: Record<string, string>;
  revealedKeys: Record<string, boolean>;
  missingRequiredNames?: ReadonlySet<string>;
  probeAfterInstall: boolean;
  isInstalling: boolean;
  installError: string;
  onClose: () => void;
  onChangeEnvValue: (name: string, value: string) => void;
  onToggleReveal: (name: string) => void;
  onChangeProbeAfterInstall: (checked: boolean) => void;
  onInstall: () => void;
}

/**
 * 将地址来源类型映射为用户可读标签。
 *
 * @param {McpAddressSourceKind} kind 地址来源类型
 * @returns {string} 展示标签
 * @throws {Error} 本函数不主动抛出异常
 */
function formatSourceKindLabel(kind: McpAddressSourceKind): string {
  if (kind === "github") {
    return "GitHub";
  }
  if (kind === "pypi") {
    return "PyPI";
  }
  return "npm";
}

/**
 * 贴址即装解析成功后的预览主体：展示来源信息、安全摘要、密文环境变量表单与一键安装动作栏。
 *
 * @param {McpAddressResolvedBodyProps} props 预览主体入参
 * @returns {JSX.Element} 预览主体节点
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpAddressResolvedBody({
  resolved,
  envValues,
  revealedKeys,
  missingRequiredNames,
  probeAfterInstall,
  isInstalling,
  installError,
  onClose,
  onChangeEnvValue,
  onToggleReveal,
  onChangeProbeAfterInstall,
  onInstall,
}: McpAddressResolvedBodyProps): JSX.Element {
  const { t } = useTranslation();

  return (
    <div>
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.badgeRow}>
            <span className={styles.sourceBadge}>
              {formatSourceKindLabel(resolved.sourceKind)}
            </span>
            {resolved.draft.transport && (
              <span className={styles.metaBadge}>
                {resolved.draft.transport}
              </span>
            )}
            {resolved.branch && (
              <span className={styles.metaBadge}>{resolved.branch}</span>
            )}
            {resolved.subdirectory && (
              <span className={styles.metaBadge}>{resolved.subdirectory}</span>
            )}
          </div>
          <h3 className={styles.title}>
            {resolved.draft.displayName ||
              resolved.draft.name ||
              resolved.normalizedPackage}
          </h3>
          {resolved.draft.description && (
            <p className={styles.description}>{resolved.draft.description}</p>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("common.close")}
          className={styles.closeButton}
        >
          <XIcon aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionLabel}>
          {t("mcp.addressInstall.safetySummaryTitle")}
        </div>
        <div className={styles.commandBox}>
          {resolved.safetySummary.commandSummary}
        </div>
        {resolved.safetySummary.externalDomains.length > 0 && (
          <div className={styles.domainList}>
            <span className="text-[11px] text-muted-foreground">
              {t("mcp.addressInstall.externalDomains")}
            </span>
            {resolved.safetySummary.externalDomains.map((domain) => (
              <span key={domain} className={styles.domainChip}>
                <GlobeIcon aria-hidden="true" className="h-3 w-3" />
                {domain}
              </span>
            ))}
          </div>
        )}
        {resolved.safetySummary.warnings.length > 0 && (
          <div className={styles.warningList}>
            {resolved.safetySummary.warnings.map((warning) => (
              <div key={warning} className={styles.warningItem}>
                <ShieldAlertIcon
                  aria-hidden="true"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                />
                <span>{warning}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <McpAddressEnvFields
        variables={resolved.envVariables}
        values={envValues}
        revealedKeys={revealedKeys}
        missingRequiredNames={missingRequiredNames}
        disabled={isInstalling}
        onChangeValue={onChangeEnvValue}
        onToggleReveal={onToggleReveal}
      />

      {installError && (
        <div role="alert" className={`${styles.errorBox} mt-3`}>
          <div className={styles.errorRow}>
            <AlertTriangleIcon
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0"
            />
            <span>{installError}</span>
          </div>
        </div>
      )}

      <div className={styles.footer}>
        <label className={styles.checkboxLabel}>
          <input
            type="checkbox"
            checked={probeAfterInstall}
            disabled={isInstalling}
            onChange={(event) => {
              onChangeProbeAfterInstall(event.target.checked);
            }}
          />
          <span>{t("mcp.addressInstall.probeAfterInstall")}</span>
        </label>
        <div className={styles.actionRow}>
          <button
            type="button"
            disabled={isInstalling}
            onClick={onInstall}
            className={styles.primaryButton}
          >
            {isInstalling && (
              <Loader2Icon
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin"
              />
            )}
            {!isInstalling && (
              <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {isInstalling && t("mcp.addressInstall.installing")}
            {!isInstalling && t("mcp.addressInstall.installButton")}
          </button>
        </div>
      </div>
    </div>
  );
}
