import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  McpAddressResolveResult,
  McpInstallResolvedResult,
} from "@prompthub/shared/types/mcp";
import {
  ADDRESS_RESOLVE_DEBOUNCE_MS,
  createInitialEnvValues,
  detectMcpAddressSourceKind,
  findMissingRequiredEnvNames,
  sanitizeMcpUiError,
} from "./mcp-address-utils";
import { McpAddressResolvedBody } from "./McpAddressResolvedBody";
import {
  McpAddressErrorState,
  McpAddressLoadingState,
} from "./McpAddressStatusStates";
import styles from "./McpAddressInstallCard.module.css";

export interface McpAddressInstallCompleteOptions {
  navigateToServer?: boolean;
}

interface McpAddressInstallCardProps {
  input: string;
  onInstalled: (
    result: McpInstallResolvedResult,
    options?: McpAddressInstallCompleteOptions,
  ) => void | Promise<void>;
  onOpenManualCreate?: () => void;
  onDismiss?: () => void;
}

type ResolveStatus = "idle" | "loading" | "success" | "error";

/**
 * MCP 搜索框贴址即装内联预览卡。
 * 支持防抖解析、必填环境变量拦截、异步安装竞态隔离与关闭/切换即刻清空敏感输入态。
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
  const [missingRequiredNames, setMissingRequiredNames] = useState<Set<string>>(
    () => new Set(),
  );
  const [probeAfterInstall, setProbeAfterInstall] = useState(true);
  const [isInstalling, setIsInstalling] = useState(false);
  const [installError, setInstallError] = useState<string>("");
  const [retryToken, setRetryToken] = useState(0);

  const requestSeqRef = useRef(0);
  const installSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const activeInputRef = useRef(trimmedInput);
  const isDismissed =
    dismissedInput !== null && dismissedInput === trimmedInput;
  const isDismissedRef = useRef(isDismissed);

  activeInputRef.current = trimmedInput;
  isDismissedRef.current = isDismissed;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestSeqRef.current += 1;
      installSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    installSeqRef.current += 1;
    const currentSeq = requestSeqRef.current;

    // 切换地址、清空输入或关闭预览时立即清空敏感环境变量与显隐态，并隔离旧安装竞态。
    setEnvValues({});
    setRevealedKeys({});
    setMissingRequiredNames(new Set());
    setInstallError("");
    setIsInstalling(false);

    if (!detectedKind || isDismissed) {
      setStatus("idle");
      setResolved(null);
      setErrorMessage("");
      return;
    }

    setStatus("loading");
    setResolved(null);
    setErrorMessage("");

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
          setMissingRequiredNames(new Set());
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
      window.clearTimeout(timer);
      requestSeqRef.current += 1;
    };
  }, [detectedKind, isDismissed, retryToken, t, trimmedInput]);

  if (!detectedKind || isDismissed || status === "idle") {
    return null;
  }

  const handleClose = () => {
    requestSeqRef.current += 1;
    installSeqRef.current += 1;
    setEnvValues({});
    setRevealedKeys({});
    setMissingRequiredNames(new Set());
    setInstallError("");
    setIsInstalling(false);
    setResolved(null);
    setDismissedInput(trimmedInput);
    onDismiss?.();
  };

  const handleInstall = async () => {
    if (!resolved || isInstalling) {
      return;
    }

    const missing = findMissingRequiredEnvNames(
      resolved.envVariables,
      envValues,
    );
    if (missing.length > 0) {
      setMissingRequiredNames(new Set(missing));
      setInstallError(
        t("mcp.addressInstall.missingRequiredEnv", {
          names: missing.join(", "),
        }),
      );
      return;
    }

    const currentInstallSeq = installSeqRef.current + 1;
    installSeqRef.current = currentInstallSeq;
    const targetAddress = trimmedInput;
    const isStillCurrent = () =>
      isMountedRef.current &&
      installSeqRef.current === currentInstallSeq &&
      activeInputRef.current === targetAddress &&
      !isDismissedRef.current;

    setIsInstalling(true);
    setInstallError("");
    setMissingRequiredNames(new Set());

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
      const currentAfterInstall = isStillCurrent();
      await onInstalled(result, { navigateToServer: currentAfterInstall });
      if (currentAfterInstall) {
        setEnvValues({});
        setRevealedKeys({});
        setDismissedInput(targetAddress);
      }
    } catch (error) {
      if (!isStillCurrent()) {
        return;
      }
      setInstallError(
        sanitizeMcpUiError(error) || t("mcp.addressInstall.installFailed"),
      );
    } finally {
      if (isStillCurrent()) {
        setIsInstalling(false);
      }
    }
  };

  return (
    <section
      data-testid="mcp-address-install-card"
      aria-live="polite"
      className={styles.card}
    >
      {status === "loading" && <McpAddressLoadingState onClose={handleClose} />}

      {status === "error" && (
        <McpAddressErrorState
          errorMessage={errorMessage}
          onClose={handleClose}
          onRetry={() => {
            setRetryToken((previous) => previous + 1);
          }}
          onOpenManualCreate={onOpenManualCreate}
        />
      )}

      {status === "success" && resolved && (
        <McpAddressResolvedBody
          resolved={resolved}
          envValues={envValues}
          revealedKeys={revealedKeys}
          missingRequiredNames={missingRequiredNames}
          probeAfterInstall={probeAfterInstall}
          isInstalling={isInstalling}
          installError={installError}
          onClose={handleClose}
          onChangeEnvValue={(name, nextValue) => {
            setEnvValues((previous) => ({
              ...previous,
              [name]: nextValue,
            }));
            setMissingRequiredNames((previous) => {
              if (!previous.has(name)) {
                return previous;
              }
              const next = new Set(previous);
              next.delete(name);
              return next;
            });
            setInstallError("");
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
