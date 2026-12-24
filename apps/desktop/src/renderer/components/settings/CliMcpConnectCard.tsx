import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
  AlertCircleIcon,
  CheckIcon,
  CopyIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { copyTextToClipboard } from "../../utils/clipboard";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { SettingSection } from "./shared";
import {
  buildCliMcpClientSnippets,
  CLI_MCP_CLIENT_CLAUDE_CODE,
  getCliMcpClientSnippet,
  getNextCliMcpClientId,
  type CliMcpClientId,
} from "./cli-mcp-snippets";

const COPIED_FEEDBACK_DURATION_MS = 2000;
const TAB_ID_PREFIX = "cli-mcp-tab-";
const PANEL_ID_PREFIX = "cli-mcp-panel-";
const TAB_INDEX_ACTIVE = 0;
const TAB_INDEX_INACTIVE = -1;

const TAB_BASE_CLASS =
  "inline-flex items-center justify-center rounded-lg px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40";
const TAB_ACTIVE_CLASS =
  "border border-border bg-background text-foreground shadow-sm";
const TAB_INACTIVE_CLASS =
  "border border-transparent text-muted-foreground hover:text-foreground";

const SNIPPET_CODE_TEST_ID = "cli-mcp-snippet-code";

const CLIENT_SNIPPETS = buildCliMcpClientSnippets();

export interface CliMcpConnectCardProps {
  isCliInstalled: boolean;
  isCliStatusPending?: boolean;
}

/**
 * 组装客户端标签按钮的类名，确保四边圆角柔和焦点环且不使用三元表达式。
 * @param isActive 当前标签是否处于激活状态
 * @returns 完整的 Tailwind 类名字符串
 * @throws {never} 仅拼接静态类名常量，不会抛出异常
 */
function buildTabButtonClassName(isActive: boolean): string {
  if (isActive) {
    return `${TAB_BASE_CLASS} ${TAB_ACTIVE_CLASS}`;
  }
  return `${TAB_BASE_CLASS} ${TAB_INACTIVE_CLASS}`;
}

/**
 * 仅为当前可见的代码面板挂载稳定测试标识，避免隐藏面板产生重复节点。
 * @param isSelected 面板是否处于当前激活态
 * @returns 激活态返回测试标识，非激活态返回 `undefined`
 * @throws {never} 仅做布尔分支返回，不会抛出异常
 */
function buildSnippetCodeTestId(isSelected: boolean): string | undefined {
  if (isSelected) {
    return SNIPPET_CODE_TEST_ID;
  }
  return undefined;
}

/**
 * 桌面端「设置 › CLI 工具」本地只读 MCP 一键复制接入卡片。
 * @param props 组件属性，包含 CLI 安装状态与初次探测中标志
 * @returns 渲染后的设置区块卡片
 * @throws {never} 所有异步剪贴板错误均在内部捕获并提示 Toast，不向外抛错
 */
export function CliMcpConnectCard({
  isCliInstalled,
  isCliStatusPending = false,
}: CliMcpConnectCardProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [activeClientId, setActiveClientId] = useState<CliMcpClientId>(CLI_MCP_CLIENT_CLAUDE_CODE);
  const [copiedClientId, setCopiedClientId] = useState<CliMcpClientId | null>(null);
  const isMountedRef = useRef(true);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabButtonRefs = useRef<Partial<Record<CliMcpClientId, HTMLButtonElement | null>>>({});

  const clearCopiedTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      // 卸载时清理已复制反馈定时器并标记卸载态，避免延迟回写引发状态泄漏
      isMountedRef.current = false;
      clearCopiedTimer();
    };
  }, [clearCopiedTimer]);

  const shouldShowInstallHint = !isCliStatusPending && !isCliInstalled;

  const handleSelectClient = useCallback(
    (nextClientId: CliMcpClientId) => {
      copyRequestSeqRef.current += 1;
      setActiveClientId(nextClientId);
      setCopiedClientId(null);
      clearCopiedTimer();
    },
    [clearCopiedTimer],
  );

  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, clientId: CliMcpClientId) => {
      const nextClientId = getNextCliMcpClientId(clientId, event.key);
      if (nextClientId === null) {
        return;
      }

      event.preventDefault();
      handleSelectClient(nextClientId);

      const nextTabButton = tabButtonRefs.current[nextClientId];
      if (nextTabButton) {
        nextTabButton.focus();
      }
    },
    [handleSelectClient],
  );

  const handleCopySnippet = useCallback(
    async (clientId: CliMcpClientId) => {
      const targetSnippet = getCliMcpClientSnippet(clientId);
      copyRequestSeqRef.current += 1;
      const requestSeq = copyRequestSeqRef.current;
      clearCopiedTimer();

      try {
        await copyTextToClipboard(targetSnippet.content);
        if (!isMountedRef.current || requestSeq !== copyRequestSeqRef.current) {
          return;
        }

        setCopiedClientId(targetSnippet.id);
        copyTimerRef.current = setTimeout(() => {
          if (isMountedRef.current && requestSeq === copyRequestSeqRef.current) {
            setCopiedClientId(null);
          }
          copyTimerRef.current = null;
        }, COPIED_FEEDBACK_DURATION_MS);

        showToast(t("settings.cliMcpCopiedToast", { client: targetSnippet.label }), "success");
      } catch (error) {
        console.error("Failed to copy local MCP configuration:", error);
        if (!isMountedRef.current || requestSeq !== copyRequestSeqRef.current) {
          return;
        }
        // 新复制请求失败时必须清除旧计时器并复位已复制态，避免按钮卡死在「已复制」
        clearCopiedTimer();
        setCopiedClientId(null);
        showToast(t("settings.cliMcpCopyFailedToast"), "error");
      }
    },
    [clearCopiedTimer, showToast, t],
  );

  return (
    <SettingSection title={t("settings.cliMcpTitle")}>
      <div className="space-y-4 px-4 py-4" data-testid="cli-mcp-connect-card">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("settings.cliMcpDesc")}
        </p>

        {shouldShowInstallHint && (
          <div
            role="status"
            data-testid="cli-mcp-install-hint"
            className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          >
            <AlertCircleIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t("settings.cliMcpNotInstalledHint")}</span>
          </div>
        )}

        <div
          role="tablist"
          aria-label={t("settings.cliMcpClientTabsAria")}
          className="flex flex-wrap items-center gap-1 rounded-xl bg-muted/40 p-1"
        >
          {CLIENT_SNIPPETS.map((snippet) => {
            const isSelected = snippet.id === activeClientId;
            const tabId = `${TAB_ID_PREFIX}${snippet.id}`;
            const panelId = `${PANEL_ID_PREFIX}${snippet.id}`;
            let tabIndex = TAB_INDEX_INACTIVE;
            if (isSelected) {
              tabIndex = TAB_INDEX_ACTIVE;
            }

            return (
              <button
                key={snippet.id}
                ref={(element) => {
                  tabButtonRefs.current[snippet.id] = element;
                }}
                type="button"
                role="tab"
                id={tabId}
                aria-selected={isSelected}
                aria-controls={panelId}
                tabIndex={tabIndex}
                onClick={() => handleSelectClient(snippet.id)}
                onKeyDown={(event) => handleTabKeyDown(event, snippet.id)}
                className={buildTabButtonClassName(isSelected)}
              >
                {snippet.label}
              </button>
            );
          })}
        </div>

        {CLIENT_SNIPPETS.map((snippet) => {
          const isSelected = snippet.id === activeClientId;
          const isCopied = copiedClientId === snippet.id;
          const tabId = `${TAB_ID_PREFIX}${snippet.id}`;
          const panelId = `${PANEL_ID_PREFIX}${snippet.id}`;
          let copyButtonLabel = t("settings.cliMcpCopyAction");
          let copyButtonIcon = (
            <CopyIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          );
          if (isCopied) {
            copyButtonLabel = t("settings.cliMcpCopiedAction");
            copyButtonIcon = (
              <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            );
          }

          return (
            <div
              key={snippet.id}
              role="tabpanel"
              id={panelId}
              aria-labelledby={tabId}
              hidden={!isSelected}
              className="overflow-hidden rounded-xl border border-border bg-muted/30"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
                <span className="text-xs text-muted-foreground">
                  {t(snippet.hintKey)}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void handleCopySnippet(snippet.id);
                  }}
                  aria-label={t("settings.cliMcpCopyAria", {
                    client: snippet.label,
                  })}
                >
                  {copyButtonIcon}
                  <span>{copyButtonLabel}</span>
                </Button>
              </div>
              <pre
                data-testid={buildSnippetCodeTestId(isSelected)}
                className="overflow-x-auto px-3 py-3 font-mono text-xs leading-relaxed text-foreground"
              >
                <code>{snippet.content}</code>
              </pre>
            </div>
          );
        })}

        <p
          data-testid="cli-mcp-security-note"
          className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"
        >
          <ShieldCheckIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span>{t("settings.cliMcpSecurityNote")}</span>
        </p>
      </div>
    </SettingSection>
  );
}
