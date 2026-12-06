import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  KeyRoundIcon,
  Loader2Icon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react";
import type {
  McpHandshakeProbeResult,
  McpHandshakeStatus,
} from "@prompthub/shared/types/mcp";
import { HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH } from "./mcp-address-utils";
import styles from "./McpHandshakeBadge.module.css";

interface McpHandshakeBadgeProps {
  serverId: string;
  status: McpHandshakeStatus;
  result?: McpHandshakeProbeResult | null;
  compact?: boolean;
  disabled?: boolean;
  onProbe?: (serverId: string) => void | Promise<void>;
}

/**
 * 截断过长的握手失败主因，确保卡片和详情头部保持整洁。
 *
 * @param {string | undefined} reason 后端返回的脱敏失败原因
 * @returns {string} 截断后的展示文本
 * @throws {Error} 本函数不主动抛出异常
 */
function truncateReason(reason?: string): string {
  const normalized = (reason ?? "").trim();
  if (normalized.length <= HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, HANDSHAKE_ERROR_PREVIEW_MAX_LENGTH - 1)}…`;
}

/**
 * 为紧凑态健康徽章拼接工具摘要与耗时 tooltip。
 *
 * @param {McpHandshakeProbeResult | null | undefined} result 握手结果
 * @returns {string | undefined} tooltip 文案
 * @throws {Error} 本函数不主动抛出异常
 */
function buildHealthyTooltip(
  result?: McpHandshakeProbeResult | null,
): string | undefined {
  if (!result) {
    return undefined;
  }
  const names = result.tools.map((tool) => tool.name).join(", ");
  if (names) {
    return `${result.durationMs}ms · ${names}`;
  }
  return `${result.durationMs}ms`;
}

/**
 * MCP 真实协议握手探活徽章（4 态 + OAuth 原生登录提示）。
 * 支持卡片紧凑态与详情完整态（可展开工具清单与耗时），按 serverId 隔离异步状态。
 *
 * @param {McpHandshakeBadgeProps} props 徽章入参
 * @returns {JSX.Element} 握手状态徽章节点
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpHandshakeBadge({
  serverId,
  status,
  result,
  compact = true,
  disabled = false,
  onProbe,
}: McpHandshakeBadgeProps): JSX.Element {
  const { t } = useTranslation();
  const [toolsExpanded, setToolsExpanded] = useState(false);

  const isOAuthRequired =
    status === "failed" && Boolean(result?.requiresOAuth);
  const shortReason = truncateReason(result?.errorReason);

  const handleProbeClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!onProbe || disabled || status === "probing") {
      return;
    }
    void onProbe(serverId);
  };

  let pillClassName = styles.unchecked;
  let badgeIcon: JSX.Element = (
    <span aria-hidden="true" className={styles.dot} />
  );
  let badgeLabel = t("mcp.handshake.unchecked");
  let tooltipText: string | undefined;

  if (status === "probing") {
    pillClassName = styles.probing;
    badgeIcon = (
      <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
    );
    badgeLabel = t("mcp.handshake.probing");
  } else if (status === "healthy") {
    pillClassName = styles.healthy;
    badgeIcon = <CheckCircle2Icon aria-hidden="true" className="h-3.5 w-3.5" />;
    badgeLabel = t("mcp.handshake.healthyWithTools", {
      count: result?.toolCount ?? 0,
    });
    tooltipText = buildHealthyTooltip(result);
  } else if (isOAuthRequired) {
    pillClassName = styles.oauth;
    badgeIcon = <KeyRoundIcon aria-hidden="true" className="h-3.5 w-3.5" />;
    badgeLabel = t("mcp.handshake.requiresOAuth");
    tooltipText = t("mcp.handshake.oauthHint");
  } else if (status === "failed") {
    pillClassName = styles.failed;
    badgeIcon = <XCircleIcon aria-hidden="true" className="h-3.5 w-3.5" />;
    badgeLabel = t("mcp.handshake.failed");
    tooltipText = shortReason || undefined;
  }

  const showToolsToggle =
    !compact && status === "healthy" && (result?.tools.length ?? 0) > 0;
  const showRetryButton =
    Boolean(onProbe) && (status === "failed" || (!compact && status !== "probing"));

  return (
    <div
      data-testid={`mcp-handshake-badge-${serverId}`}
      data-handshake-status={status}
      className={styles.wrapper}
    >
      <div className={styles.row}>
        <span
          className={`${styles.pill} ${pillClassName}`}
          title={tooltipText}
        >
          {badgeIcon}
          <span>{badgeLabel}</span>
        </span>

        {status === "healthy" && typeof result?.durationMs === "number" && (
          <span className={styles.duration}>{`${result.durationMs} ms`}</span>
        )}

        {showToolsToggle && (
          <button
            type="button"
            aria-expanded={toolsExpanded}
            onClick={(event) => {
              event.stopPropagation();
              setToolsExpanded((previous) => !previous);
            }}
            className={styles.actionButton}
          >
            {toolsExpanded && (
              <ChevronUpIcon aria-hidden="true" className="h-3 w-3" />
            )}
            {!toolsExpanded && (
              <ChevronDownIcon aria-hidden="true" className="h-3 w-3" />
            )}
            <span>{t("mcp.handshake.viewTools")}</span>
          </button>
        )}

        {showRetryButton && (
          <button
            type="button"
            disabled={disabled}
            onClick={handleProbeClick}
            className={styles.actionButton}
          >
            <RefreshCwIcon aria-hidden="true" className="h-3 w-3" />
            {status === "failed" && <span>{t("mcp.handshake.retry")}</span>}
            {status !== "failed" && <span>{t("mcp.handshake.probeNow")}</span>}
          </button>
        )}
      </div>

      {isOAuthRequired && !compact && (
        <p className={styles.oauthHint}>{t("mcp.handshake.oauthHint")}</p>
      )}

      {status === "failed" && !isOAuthRequired && shortReason && (
        <p className={styles.reasonText} title={result?.errorReason}>
          {shortReason}
        </p>
      )}

      {showToolsToggle && toolsExpanded && result && (
        <div
          data-testid={`mcp-handshake-tools-${serverId}`}
          className={styles.toolsList}
        >
          {result.tools.map((tool) => (
            <div key={tool.name} className={styles.toolItem}>
              <span className={styles.toolName}>{tool.name}</span>
              {tool.description && (
                <span className={styles.toolDesc}>{tool.description}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
