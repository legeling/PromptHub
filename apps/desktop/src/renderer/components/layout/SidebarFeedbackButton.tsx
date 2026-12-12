import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  SparklesIcon,
} from "lucide-react";
import type { TFunction } from "i18next";
import {
  buildGitHubIssueUrl,
  detectFeedbackEnvironmentFromNavigator,
  formatFeedbackPrefillPreview,
  loadFeedbackEnvironment,
  PROMPTHUB_DISCORD_URL,
  PROMPTHUB_QQ_GROUP_NUMBER,
  type FeedbackEnvironmentInput,
} from "../../utils/feedback-links";
import { copyTextToClipboard } from "../../utils/clipboard";
import { DiscordBrandIcon, QQBrandIcon } from "../ui/CommunityBrandIcons";
import { useOptionalToast } from "../ui/Toast";

interface SidebarFeedbackButtonProps {
  t: TFunction;
  webRuntime: boolean;
}

interface PopoverCoords {
  left: number;
  bottom: number;
  maxHeight: number;
}

const POPOVER_WIDTH_PX = 288;
const VIEWPORT_MARGIN_PX = 12;
const MIN_POPOVER_HEIGHT_PX = 160;

/**
 * 左侧一级导航栏底部的常驻「反馈 / 提建议」轻量入口与极简气泡面板。
 * 使用 Portal 挂载避免被侧栏 `overflow-hidden` 裁剪，自动预填版本与系统环境（无私密数据）。
 */
export function SidebarFeedbackButton({
  t,
  webRuntime,
}: SidebarFeedbackButtonProps) {
  const { showToast } = useOptionalToast();
  const [isOpen, setIsOpen] = useState(false);
  const [copiedQQ, setCopiedQQ] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords>({
    left: 72,
    bottom: 16,
    maxHeight: 560,
  });
  const [feedbackEnv, setFeedbackEnv] = useState<FeedbackEnvironmentInput>(() =>
    detectFeedbackEnvironmentFromNavigator(webRuntime),
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const popover = popoverRef.current;
    const popoverWidth = popover?.offsetWidth || POPOVER_WIDTH_PX;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      window.innerWidth - popoverWidth - VIEWPORT_MARGIN_PX,
    );
    const left = Math.min(rect.right + 10, maxLeft);
    let bottom = Math.max(
      VIEWPORT_MARGIN_PX,
      window.innerHeight - rect.bottom,
    );
    const maxHeight = Math.max(
      MIN_POPOVER_HEIGHT_PX,
      window.innerHeight - VIEWPORT_MARGIN_PX * 2,
    );
    const popoverHeight = popover?.offsetHeight || 0;
    if (
      popoverHeight > 0 &&
      bottom + popoverHeight > window.innerHeight - VIEWPORT_MARGIN_PX
    ) {
      bottom = Math.max(
        VIEWPORT_MARGIN_PX,
        window.innerHeight - VIEWPORT_MARGIN_PX - popoverHeight,
      );
    }
    setCoords({ left, bottom, maxHeight });
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    updatePopoverPosition();

    let cancelled = false;
    void loadFeedbackEnvironment(webRuntime).then((resolved) => {
      if (!cancelled) {
        setFeedbackEnv(resolved);
      }
    });

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        popoverRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setIsOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };

    const handleResize = () => {
      updatePopoverPosition();
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);
    return () => {
      cancelled = true;
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
    };
  }, [isOpen, updatePopoverPosition, webRuntime]);

  const handleCopyQQGroup = async () => {
    try {
      await copyTextToClipboard(PROMPTHUB_QQ_GROUP_NUMBER);
      setCopiedQQ(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setCopiedQQ(false);
        copyTimerRef.current = null;
      }, 2000);
      showToast(
        t("settings.communityQQCopied", { group: PROMPTHUB_QQ_GROUP_NUMBER }),
        "success",
      );
    } catch {
      showToast(t("common.error", "Error"), "error");
    }
  };

  const triggerLabel = t("feedback.triggerLabel");
  const bugIssueUrl = buildGitHubIssueUrl("bug", feedbackEnv);
  const featureIssueUrl = buildGitHubIssueUrl("feature", feedbackEnv);
  const prefillPreview = formatFeedbackPrefillPreview(feedbackEnv);

  useEffect(() => {
    if (isOpen) {
      updatePopoverPosition();
    }
  }, [isOpen, prefillPreview, updatePopoverPosition]);

  let triggerClass =
    "flex h-11 w-11 items-center justify-center rounded-2xl transition-colors text-sidebar-foreground/60 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground";
  if (isOpen) {
    triggerClass =
      "flex h-11 w-11 items-center justify-center rounded-2xl transition-colors bg-sidebar-accent text-sidebar-foreground";
  }

  let copyButtonLabel = t("settings.communityQQCopy");
  if (copiedQQ) {
    copyButtonLabel = t("feedback.copied");
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="sidebar-feedback-trigger"
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        title={triggerLabel}
        onClick={() => setIsOpen((previous) => !previous)}
        className={triggerClass}
      >
        <MessageSquareIcon className="h-5 w-5" aria-hidden="true" />
      </button>

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            data-testid="sidebar-feedback-popover"
            aria-label={t("feedback.popoverTitle")}
            style={{
              left: `${coords.left}px`,
              bottom: `${coords.bottom}px`,
              maxHeight: `${coords.maxHeight}px`,
            }}
            className="fixed z-50 w-72 overflow-y-auto rounded-2xl border border-border bg-card p-3 shadow-lg"
          >
            <div className="px-1.5 pb-2.5">
              <div className="text-sm font-semibold text-foreground">
                {t("feedback.popoverTitle")}
              </div>
              <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
                {t("feedback.popoverSubtitle")}
              </p>
            </div>

            <div className="space-y-1">
              <a
                data-testid="sidebar-feedback-bug-link"
                href={bugIssueUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setIsOpen(false)}
                className="flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/60"
              >
                <AlertCircleIcon
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-foreground">
                    {t("feedback.reportBug")}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                    {t("feedback.reportBugDesc")}
                  </span>
                </span>
                <ExternalLinkIcon
                  aria-hidden="true"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                />
              </a>

              <a
                data-testid="sidebar-feedback-feature-link"
                href={featureIssueUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => setIsOpen(false)}
                className="flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/60"
              >
                <SparklesIcon
                  aria-hidden="true"
                  className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium text-foreground">
                    {t("feedback.requestFeature")}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                    {t("feedback.requestFeatureDesc")}
                  </span>
                </span>
                <ExternalLinkIcon
                  aria-hidden="true"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground"
                />
              </a>
            </div>

            {prefillPreview.length > 0 && (
              <p
                data-testid="sidebar-feedback-env-hint"
                className="mt-2 break-words rounded-lg bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] leading-4 text-muted-foreground"
                title={t("feedback.prefillHint", { env: prefillPreview })}
              >
                {t("feedback.prefillHint", { env: prefillPreview })}
              </p>
            )}

            <div className="mt-2.5 border-t border-border pt-2.5">
              <div className="px-1.5 pb-1.5 text-[11px] font-medium text-muted-foreground">
                {t("feedback.communitySection")}
              </div>
              <div className="space-y-1">
                <a
                  data-testid="sidebar-feedback-discord-link"
                  href={PROMPTHUB_DISCORD_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setIsOpen(false)}
                  className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/60"
                >
                  <DiscordBrandIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">
                    {t("settings.communityDiscord")}
                  </span>
                  <ExternalLinkIcon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                  />
                </a>

                <div
                  title={t("feedback.qqGroupLabel", {
                    group: PROMPTHUB_QQ_GROUP_NUMBER,
                  })}
                  className="flex items-center gap-2 rounded-xl px-2.5 py-1.5"
                >
                  <QQBrandIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <span className="block break-words text-xs font-medium leading-4 text-foreground">
                      {t("settings.communityQQ")}
                    </span>
                    <span
                      data-testid="sidebar-feedback-qq-number"
                      className="mt-0.5 block font-mono text-[11px] leading-4 text-muted-foreground"
                    >
                      {PROMPTHUB_QQ_GROUP_NUMBER}
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="sidebar-feedback-copy-qq"
                    onClick={() => void handleCopyQQGroup()}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-muted/60"
                  >
                    {copiedQQ && (
                      <CheckIcon aria-hidden="true" className="h-3 w-3" />
                    )}
                    {!copiedQQ && (
                      <CopyIcon aria-hidden="true" className="h-3 w-3" />
                    )}
                    <span>{copyButtonLabel}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
