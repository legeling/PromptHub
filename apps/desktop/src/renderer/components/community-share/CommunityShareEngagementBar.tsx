import { useEffect, useState } from "react";
import { CheckIcon, FlagIcon, HeartIcon, Loader2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CommunityShareCatalogKind } from "@prompthub/shared/types";

import { useToast } from "../ui/Toast";

const MAX_REPORT_REASON_LENGTH = 200;
const MAX_REPORT_DETAILS_LENGTH = 1000;

export interface CommunityShareEngagementBarProps {
  kind: CommunityShareCatalogKind;
  shareId: string;
  initialLikes?: number;
  uses?: number;
  onLikesUpdated?: (likes: number) => void;
}

/**
 * 社区直传条目互动条（匿名点赞与违规举报），复用于 Prompt 商店与 MCP 商店详情弹窗。
 *
 * @param {CommunityShareEngagementBarProps} props 互动条参数
 * @returns {JSX.Element} 点赞与举报操作区
 * @throws {never} 网络异常均转为 Toast 提示
 */
export function CommunityShareEngagementBar({
  kind,
  shareId,
  initialLikes = 0,
  uses,
  onLikesUpdated,
}: CommunityShareEngagementBarProps): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [likes, setLikes] = useState(initialLikes);
  const [isLiked, setIsLiked] = useState(false);
  const [isLiking, setIsLiking] = useState(false);

  const [isReportOpen, setIsReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState("");
  const [reportDetails, setReportDetails] = useState("");
  const [isReporting, setIsReporting] = useState(false);
  const [isReported, setIsReported] = useState(false);

  useEffect(() => {
    setLikes(initialLikes);
    setIsLiked(false);
    setIsLiking(false);
    setIsReportOpen(false);
    setReportReason("");
    setReportDetails("");
    setIsReporting(false);
    setIsReported(false);
  }, [initialLikes, kind, shareId]);

  const handleToggleLike = async (): Promise<void> => {
    if (
      isLiking ||
      typeof window.api?.communityShare?.likeShare !== "function"
    ) {
      return;
    }

    const nextUnlike = isLiked;
    setIsLiking(true);
    try {
      const result = await window.api.communityShare.likeShare({
        kind,
        shareId,
        unlike: nextUnlike,
      });
      setIsLiked(result.liked);
      setLikes(result.likes);
      onLikesUpdated?.(result.likes);
    } catch {
      showToast(
        t("communityShare.engagement.likeFailed", {
          defaultValue: "Could not update like right now. Please try again.",
        }),
        "error",
      );
    } finally {
      setIsLiking(false);
    }
  };

  const handleSubmitReport = async (): Promise<void> => {
    if (
      isReporting ||
      typeof window.api?.communityShare?.reportShare !== "function"
    ) {
      return;
    }

    const trimmedReason = reportReason.trim();
    if (trimmedReason.length === 0) {
      return;
    }

    setIsReporting(true);
    try {
      const trimmedDetails = reportDetails.trim();
      let details: string | undefined;
      if (trimmedDetails.length > 0) {
        details = trimmedDetails;
      }

      await window.api.communityShare.reportShare({
        kind,
        shareId,
        reason: trimmedReason,
        details,
      });
      setIsReported(true);
      setIsReportOpen(false);
      setReportReason("");
      setReportDetails("");
      showToast(
        t("communityShare.engagement.reportSubmitted", {
          defaultValue: "Report submitted. Thank you for helping keep the store safe.",
        }),
        "success",
      );
    } catch {
      showToast(
        t("communityShare.engagement.reportFailed", {
          defaultValue: "Could not submit report right now. Please try again.",
        }),
        "error",
      );
    } finally {
      setIsReporting(false);
    }
  };

  let likeButtonClass =
    "inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition hover:border-primary/40 hover:text-foreground disabled:opacity-50";
  if (isLiked) {
    likeButtonClass =
      "inline-flex items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/10 px-2.5 py-1.5 text-xs font-medium text-primary transition disabled:opacity-50";
  }

  let heartIconClass = "h-3.5 w-3.5";
  if (isLiked) {
    heartIconClass = "h-3.5 w-3.5 fill-current";
  }

  return (
    <div
      data-testid="community-share-engagement-bar"
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="community-share-like-button"
          aria-pressed={isLiked}
          disabled={isLiking}
          onClick={() => {
            void handleToggleLike();
          }}
          className={likeButtonClass}
        >
          {isLiking && (
            <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          )}
          {!isLiking && (
            <HeartIcon aria-hidden="true" className={heartIconClass} />
          )}
          <span>
            {t("communityShare.engagement.like", {
              defaultValue: "Like",
            })}
          </span>
          <span data-testid="community-share-like-count">{likes}</span>
        </button>

        {typeof uses === "number" && (
          <span
            data-testid="community-share-uses-count"
            className="text-xs text-muted-foreground"
          >
            {t("communityShare.engagement.usesCount", {
              count: uses,
              defaultValue: "{{count}} uses",
            })}
          </span>
        )}

        <button
          type="button"
          data-testid="community-share-report-toggle"
          disabled={isReported}
          onClick={() => {
            setIsReportOpen((prev) => !prev);
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background/70 px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition hover:border-destructive/40 hover:text-destructive disabled:opacity-60"
        >
          {isReported && (
            <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 text-emerald-600" />
          )}
          {!isReported && (
            <FlagIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {isReported &&
              t("communityShare.engagement.reported", {
                defaultValue: "Reported",
              })}
            {!isReported &&
              t("communityShare.engagement.report", {
                defaultValue: "Report",
              })}
          </span>
        </button>
      </div>

      {isReportOpen && !isReported && (
        <div
          data-testid="community-share-report-form"
          className="flex flex-col gap-2 rounded-xl border border-border bg-muted/20 p-3"
        >
          <input
            type="text"
            value={reportReason}
            maxLength={MAX_REPORT_REASON_LENGTH}
            data-testid="community-share-report-reason"
            onChange={(event) => {
              setReportReason(event.target.value);
            }}
            placeholder={t("communityShare.engagement.reportReasonPlaceholder", {
              defaultValue: "Reason (e.g., spam, malicious command, leaked key)",
            })}
            className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
          />
          <input
            type="text"
            value={reportDetails}
            maxLength={MAX_REPORT_DETAILS_LENGTH}
            data-testid="community-share-report-details"
            onChange={(event) => {
              setReportDetails(event.target.value);
            }}
            placeholder={t("communityShare.engagement.reportDetailsPlaceholder", {
              defaultValue: "Optional details...",
            })}
            className="h-8 w-full rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setIsReportOpen(false);
              }}
              className="rounded-lg border border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted"
            >
              {t("common.cancel", { defaultValue: "Cancel" })}
            </button>
            <button
              type="button"
              data-testid="community-share-report-submit"
              disabled={isReporting || reportReason.trim().length === 0}
              onClick={() => {
                void handleSubmitReport();
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-destructive px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              {isReporting && (
                <Loader2Icon aria-hidden="true" className="h-3 w-3 animate-spin" />
              )}
              <span>
                {t("communityShare.engagement.submitReport", {
                  defaultValue: "Submit report",
                })}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
