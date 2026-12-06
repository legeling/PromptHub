import { useTranslation } from "react-i18next";
import {
  AlertTriangleIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { Button } from "../ui/Button";
import styles from "./McpAddressInstallCard.module.css";

/**
 * 贴址即装解析中的骨架占位状态。
 *
 * @param {object} props 组件属性
 * @returns {JSX.Element} 加载骨架节点
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpAddressLoadingState({
  onClose,
}: {
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation();

  return (
    <div className={styles.skeletonWrap}>
      <div className={styles.header}>
        <div className={styles.skeletonHeader}>
          <Loader2Icon
            aria-hidden="true"
            className="h-4 w-4 animate-spin text-primary"
          />
          <span>{t("mcp.addressInstall.resolving")}</span>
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
      <div className={`${styles.skeletonLine} ${styles.skeletonLineWide}`} />
      <div className={`${styles.skeletonLine} ${styles.skeletonLineShort}`} />
    </div>
  );
}

/**
 * 贴址即装解析失败状态，展示脱敏原因并提供重试与手动新建入口。
 *
 * @param {object} props 组件属性
 * @returns {JSX.Element} 错误提示节点
 * @throws {Error} 本组件不主动抛出异常
 */
export function McpAddressErrorState({
  errorMessage,
  onClose,
  onRetry,
  onOpenManualCreate,
}: {
  errorMessage: string;
  onClose: () => void;
  onRetry: () => void;
  onOpenManualCreate?: () => void;
}): JSX.Element {
  const { t } = useTranslation();

  return (
    <div role="alert" className={styles.errorBox}>
      <div className={styles.header}>
        <div className={styles.errorRow}>
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <div>
            <div className="font-semibold">
              {t("mcp.addressInstall.resolveFailedTitle")}
            </div>
            <div className="mt-0.5">{errorMessage}</div>
          </div>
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
      <div className={styles.actionRow}>
        <Button
          variant="secondary"
          size="sm"
          onClick={onRetry}
          className="rounded-lg font-medium"
        >
          <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
          {t("common.retry")}
        </Button>
        {onOpenManualCreate && (
          <Button
            variant="primary"
            size="sm"
            onClick={onOpenManualCreate}
            className="rounded-lg"
          >
            <PlusIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t("mcp.addressInstall.manualCreateFallback")}
          </Button>
        )}
      </div>
    </div>
  );
}
