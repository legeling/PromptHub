import { useTranslation } from "react-i18next";
import { Loader2Icon, PauseCircleIcon, PlayCircleIcon } from "lucide-react";
import styles from "./McpPauseToggle.module.css";

interface McpPauseToggleProps {
  serverId: string;
  serverName: string;
  paused: boolean;
  isUpdating?: boolean;
  compact?: boolean;
  onToggle: (serverId: string, nextPaused: boolean) => void | Promise<void>;
}

/**
 * MCP 全局暂停/恢复双态开关。
 * 切换暂停时保留全部已绑定 Agent 与环境变量，并在提交中禁用防止连点。
 *
 * @param {McpPauseToggleProps} props 开关入参
 * @returns {JSX.Element} 双态开关按钮
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpPauseToggle({
  serverId,
  serverName,
  paused,
  isUpdating = false,
  compact = false,
  onToggle,
}: McpPauseToggleProps): JSX.Element {
  const { t } = useTranslation();

  let stateLabel = t("mcp.pause.running");
  let toneClass = styles.running;
  let actionHint = t("mcp.pause.pauseAction", { name: serverName });
  if (paused) {
    stateLabel = t("mcp.pause.paused");
    toneClass = styles.paused;
    actionHint = t("mcp.pause.resumeAction", { name: serverName });
  }

  let sizeClass = "";
  if (compact) {
    sizeClass = styles.compact;
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={!paused}
      aria-label={actionHint}
      title={actionHint}
      disabled={isUpdating}
      data-testid={`mcp-pause-toggle-${serverId}`}
      onClick={(event) => {
        event.stopPropagation();
        if (isUpdating) {
          return;
        }
        void onToggle(serverId, !paused);
      }}
      className={`${styles.switchButton} ${toneClass} ${sizeClass}`.trim()}
    >
      {isUpdating && (
        <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
      )}
      {!isUpdating && paused && (
        <PauseCircleIcon aria-hidden="true" className="h-3.5 w-3.5" />
      )}
      {!isUpdating && !paused && (
        <PlayCircleIcon aria-hidden="true" className="h-3.5 w-3.5" />
      )}
      <span>{stateLabel}</span>
    </button>
  );
}
