import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangleIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import type {
  McpAddressResolveResult,
  McpInstallResolvedResult,
  McpResolvedEnvVariable,
} from "@prompthub/shared/types/mcp";
import {
  ADDRESS_RESOLVE_DEBOUNCE_MS,
  detectMcpAddressSourceKind,
  sanitizeMcpUiError,
} from "./mcp-address-utils";
import { McpAddressResolvedBody } from "./McpAddressResolvedBody";
import styles from "./McpAddressInstallCard.module.css";

interface McpAddressInstallCardProps {
  input: string;
  onInstalled: (result: McpInstallResolvedResult) => void | Promise<void>;
  onOpenManualCreate?: () => void;
  onDismiss?: () => void;
}

type ResolveStatus = "idle" | "loading" | "success" | "error";

/**
 * 根据解析出的环境变量列表初始化表单值，优先填充声明的默认值。
 *
 * @param {McpResolvedEnvVariable[]} variables 解析得到的环境变量列表
 * @returns {Record<string, string>} 环境变量初始键值对
 * @throws {Error} 本函数不主动抛出异常
 */
function createInitialEnvValues(
  variables: McpResolvedEnvVariable[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const variable of variables) {
    values[variable.name] = variable.defaultValue ?? "";
  }
  return values;
}

/**
 * MCP 搜索框贴址即装内联预览卡。
 * 当用户在搜索框粘贴 GitHub / PyPI / npm 地址时防抖解析，展示命令与安全摘要及密文环境变量表单。
 *
 * @param {McpAddressInstallCardProps} props 组件入参
 * @returns {JSX.Element | null} 预览卡节点或空
 * @throws {Error} 本组件捕获并内联展示 IPC 异步错误，不向渲染树抛出异常
 */
export function McpAddressInstallCard({
  input,
  onInstalled,
  onOpenManualCreate,
  onDismiss,
}: McpAddressInstallCardProps): JSX.Element | null {
  const { t } = useTranslation();
  const trimmedInput = input.trim();
  const detectedKind = detectMcpAddressSourceKind(trimmedInput);

  const [dismissedInput, setDismissedInput] = useState<string | null>(null);
  const [status, setStatus] = useState<ResolveStatus>("idle");
  const [resolved, setResolved] = useState<McpAddressResolveResult | null>(
    null,
  );
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [envValues, setEnvValues] = useState<Record<string, string>>({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [probeAfterInstall, setProbeAfterInstall] = useState(true);
  const [isInstalling, setIsInstalling] = useState(false);
  const [installError, setInstallError] = useState<string>("");
  const [retryToken, setRetryToken] = useState(0);

  const requestSeqRef = useRef(0);
  const isDismissed =
    dismissedInput !== null && dismissedInput === trimmedInput;

  useEffect(() => {
    requestSeqRef.current += 1;
    const currentSeq = requestSeqRef.current;

    if (!detectedKind || isDismissed) {
      setStatus("idle");
      setResolved(null);
      setErrorMessage("");
      setInstallError("");
      return;
    }

    setStatus("loading");
    setResolved(null);
    setErrorMessage("");
    setInstallError("");

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await window.api.mcp.resolveAddress(trimmedInput);
          if (requestSeqRef.current !== currentSeq) {
            return;
          }
          setResolved(result);
          setEnvValues(createInitialEnvValues(result.envVariables));
          setRevealedKeys({});
          setStatus("success");
        } catch (error) {
          if (requestSeqRef.current !== currentSeq) {
            return;
          }
          setErrorMessage(
            sanitizeMcpUiError(error) ||
              t("mcp.addressInstall.resolveFailedFallback"),
          );
          setStatus("error");
        }
      })();
    }, ADDRESS_RESOLVE_DEBOUNCE_MS);

    return () => {
      // 取消防抖计时器并递增序号，防止旧地址请求晚到覆盖当前结果。
      window.clearTimeout(timer);
      requestSeqRef.current += 1;
    };
  }, [detectedKind, isDismissed, retryToken, t, trimmedInput]);

  if (!detectedKind || isDismissed || status === "idle") {
    return null;
  }

  const handleClose = () => {
    requestSeqRef.current += 1;
    setDismissedInput(trimmedInput);
    onDismiss?.();
  };

  const handleInstall = async () => {
    if (!resolved || isInstalling) {
      return;
    }

    setIsInstalling(true);
    setInstallError("");
    try {
      const cleanedEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(envValues)) {
        if (value.trim().length > 0) {
          cleanedEnv[key] = value;
        }
      }
      const result = await window.api.mcp.installResolved({
        draft: resolved.draft,
        envValues: cleanedEnv,
        probeAfterInstall,
      });
      await onInstalled(result);
      setDismissedInput(trimmedInput);
    } catch (error) {
      setInstallError(
        sanitizeMcpUiError(error) || t("mcp.addressInstall.installFailed"),
      );
    } finally {
      setIsInstalling(false);
    }
  };

  return (
    <section
      data-testid="mcp-address-install-card"
      aria-live="polite"
      className={styles.card}
    >
      {status === "loading" && (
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
              onClick={handleClose}
              aria-label={t("common.close")}
              className={styles.closeButton}
            >
              <XIcon aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
          <div className={`${styles.skeletonLine} ${styles.skeletonLineWide}`} />
          <div
            className={`${styles.skeletonLine} ${styles.skeletonLineShort}`}
          />
        </div>
      )}

      {status === "error" && (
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
              onClick={handleClose}
              aria-label={t("common.close")}
              className={styles.closeButton}
            >
              <XIcon aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
          <div className={styles.actionRow}>
            <button
              type="button"
              onClick={() => {
                setRetryToken((previous) => previous + 1);
              }}
              className={styles.secondaryButton}
            >
              <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("common.retry")}
            </button>
            {onOpenManualCreate && (
              <button
                type="button"
                onClick={onOpenManualCreate}
                className={styles.primaryButton}
              >
                <PlusIcon aria-hidden="true" className="h-3.5 w-3.5" />
                {t("mcp.addressInstall.manualCreateFallback")}
              </button>
            )}
          </div>
        </div>
      )}

      {status === "success" && resolved && (
        <McpAddressResolvedBody
          resolved={resolved}
          envValues={envValues}
          revealedKeys={revealedKeys}
          probeAfterInstall={probeAfterInstall}
          isInstalling={isInstalling}
          installError={installError}
          onClose={handleClose}
          onChangeEnvValue={(name, nextValue) => {
            setEnvValues((previous) => ({
              ...previous,
              [name]: nextValue,
            }));
          }}
          onToggleReveal={(name) => {
            setRevealedKeys((previous) => ({
              ...previous,
              [name]: !previous[name],
            }));
          }}
          onChangeProbeAfterInstall={setProbeAfterInstall}
          onInstall={() => {
            void handleInstall();
          }}
        />
      )}
    </section>
  );
}
