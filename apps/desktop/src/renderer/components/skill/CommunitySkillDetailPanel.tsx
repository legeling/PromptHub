import { useEffect, useState } from "react";
import {
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  XIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunitySharePackageRemoteDetail,
  RegistrySkill,
  Skill,
} from "@prompthub/shared/types";

import { useSkillStore } from "../../stores/skill.store";
import { buildCommunitySkillSourceId } from "../../services/skill-community-store";
import { CommunityShareEngagementBar } from "../community-share/CommunityShareEngagementBar";
import {
  formatShareByteSize,
  getShareErrorMessage,
  isSafeHttpUrl,
} from "../community-share/community-share-utils";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { MarketTrustBadge } from "../ui/MarketTrustBadge";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { useToast } from "../ui/Toast";
import { SkillIcon } from "./SkillIcon";

export interface CommunitySkillDetailPanelProps {
  skill: RegistrySkill;
  installedSkill: Skill | null;
  onClose: () => void;
}

/**
 * 社区公开发布 Skill 详情弹窗：展示来源模式（GitHub / R2 托管 ZIP）、作者、协议、文件数与大小、
 * 安全扫描摘要、点赞与举报，并在用户显式确认风险后执行受控安装/更新（严禁覆盖同名手动项）。
 *
 * @param {CommunitySkillDetailPanelProps} props 详情弹窗入参
 * @returns {JSX.Element} 社区 Skill 详情弹窗
 * @throws {never} 异步异常统一转为 Toast / 内联提示
 */
export function CommunitySkillDetailPanel({
  skill,
  installedSkill,
  onClose,
}: CommunitySkillDetailPanelProps): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const loadSkills = useSkillStore((state) => state.loadSkills);

  const shareId = skill.community_share_id ?? "";
  const expectedSourceId = buildCommunitySkillSourceId(shareId);
  const isLinkedInstalled = Boolean(
    installedSkill &&
      installedSkill.source_id?.toLowerCase() === expectedSourceId.toLowerCase(),
  );

  const [detail, setDetail] = useState<CommunitySharePackageRemoteDetail | null>(
    null,
  );
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [justInstalled, setJustInstalled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (
      !shareId ||
      typeof window.api?.communityShare?.fetchPackageShareDetail !== "function"
    ) {
      return;
    }
    setIsLoadingDetail(true);
    window.api.communityShare
      .fetchPackageShareDetail("skill", shareId)
      .then((result) => {
        if (!cancelled) {
          setDetail(result);
        }
      })
      .catch(() => {
        // 详情接口异常时保留列表摘要信息展示
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingDetail(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [shareId]);

  const sourceMode =
    detail?.payload.sourceMode ?? skill.community_source_mode ?? "zip";
  const fileCount =
    detail?.payload.fileCount ?? skill.community_file_count ?? 0;
  const totalBytes =
    detail?.packageBytes ??
    detail?.payload.packageArchive?.byteSize ??
    detail?.payload.totalBytes ??
    skill.community_package_bytes ??
    0;
  const license = detail?.license ?? skill.community_license ?? "MIT";
  const author = detail?.author || skill.author || "Community";
  const safetySummary =
    detail?.payload.safetySummary ?? skill.community_safety_summary;
  const githubRepoUrl =
    detail?.payload.github?.repoUrl ??
    (sourceMode === "github" ? skill.source_url : undefined);
  const packageSha256 =
    detail?.packageSha256 ??
    detail?.payload.packageArchive?.sha256 ??
    skill.community_package_sha256;
  const readmeExcerpt = detail?.payload.readmeExcerpt;

  const canUpdate = Boolean(
    isLinkedInstalled &&
      installedSkill &&
      detail?.existingImport?.assetId === installedSkill.id &&
      detail.existingImport.hasUpdate,
  );
  const effectiveInstalled = (isLinkedInstalled || justInstalled) && !canUpdate;

  const handleConfirmInstall = async () => {
    if (
      isInstalling ||
      !shareId ||
      typeof window.api?.communityShare?.installCommunityPackage !== "function"
    ) {
      return;
    }
    setIsInstalling(true);
    try {
      const mode = canUpdate ? "update" : "create";
      const result = await window.api.communityShare.installCommunityPackage({
        kind: "skill",
        shareId,
        confirmedRisk: true,
        mode,
        targetAssetId: canUpdate ? installedSkill?.id : undefined,
      });
      await loadSkills();
      setConfirmOpen(false);
      setJustInstalled(true);
      showToast(
        mode === "update"
          ? t("communityShare.store.packageUpdated", {
              name: result.name,
              defaultValue: "Updated {{name}}",
            })
          : `${t("skill.addedToLibrary", "Added")}: ${result.name}`,
        "success",
      );
    } catch (error) {
      showToast(
        getShareErrorMessage(
          error,
          t("communityShare.store.packageInstallFailed", {
            defaultValue: "Failed to install community package.",
          }),
        ),
        "error",
      );
    } finally {
      setIsInstalling(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        data-testid="community-skill-detail-modal"
        className="relative w-full max-w-2xl max-h-[85vh] app-wallpaper-panel-strong border border-border rounded-2xl shadow-2xl flex flex-col animate-in fade-in zoom-in-95 duration-base"
      >
        <div className="flex items-start gap-3 p-5 border-b border-border shrink-0">
          <SkillIcon
            iconUrl={skill.icon_url}
            iconEmoji={skill.icon_emoji}
            backgroundColor={skill.icon_background}
            name={skill.name}
            size="lg"
          />
          <div className="flex-1 min-w-0 space-y-2">
            <h2 className="text-base font-bold text-foreground">
              {detail?.title || skill.name}
            </h2>
            <p className="text-xs text-muted-foreground line-clamp-2">
              {detail?.description || skill.description}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <MarketTrustBadge
                trust="unreviewed"
                testId="community-skill-detail-trust-badge"
              />
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {sourceMode === "github"
                  ? t("communityShare.wizard.sourceModeGithub", {
                      defaultValue: "GitHub public source",
                    })
                  : t("communityShare.wizard.sourceModeZip", {
                      defaultValue: "Community-hosted ZIP",
                    })}
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <GlobeIcon aria-hidden="true" className="w-3 h-3" />
                {author}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {license}
              </span>
            </div>
            <CommunityShareEngagementBar
              kind="skill"
              shareId={shareId}
              initialLikes={detail?.likes ?? skill.community_like_count ?? 0}
              uses={detail?.uses ?? skill.community_use_count}
            />
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close", "Close")}
            className="p-2 text-muted-foreground hover:text-foreground hover:bg-accent rounded-lg transition-colors shrink-0"
          >
            <XIcon aria-hidden="true" className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 scrollbar-hide">
          <MarketUnreviewedBanner
            variant="executable"
            compact
            testId="skill-detail-risk-banner"
          />

          <dl className="grid gap-3 text-xs md:grid-cols-2">
            <div className="rounded-xl border border-border bg-background/60 p-3">
              <dt className="font-medium text-muted-foreground">
                {t("communityShare.store.packageSourceLabel", {
                  defaultValue: "Package source",
                })}
              </dt>
              <dd className="mt-1 text-foreground">
                {sourceMode === "github" ? (
                  githubRepoUrl && isSafeHttpUrl(githubRepoUrl) ? (
                    <a
                      href={githubRepoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline break-all"
                    >
                      <span>{githubRepoUrl}</span>
                      <ExternalLinkIcon
                        aria-hidden="true"
                        className="h-3 w-3 shrink-0"
                      />
                    </a>
                  ) : (
                    t("communityShare.wizard.sourceModeGithub", {
                      defaultValue: "GitHub public source",
                    })
                  )
                ) : (
                  <span>
                    {t("communityShare.wizard.sourceModeZip", {
                      defaultValue: "Community-hosted ZIP",
                    })}
                    {packageSha256
                      ? ` · SHA-256 ${packageSha256.slice(0, 12)}...`
                      : ""}
                  </span>
                )}
              </dd>
            </div>

            <div className="rounded-xl border border-border bg-background/60 p-3">
              <dt className="font-medium text-muted-foreground">
                {t("communityShare.store.packageSizeLabel", {
                  defaultValue: "Files & size",
                })}
              </dt>
              <dd className="mt-1 text-foreground">
                {t("communityShare.wizard.packageSummary", {
                  files: fileCount,
                  size: formatShareByteSize(totalBytes),
                  defaultValue: "{{files}} files · {{size}}",
                })}
              </dd>
            </div>
          </dl>

          {safetySummary && (
            <div className="flex items-start gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-3.5 py-2.5 text-xs text-foreground">
              <ShieldCheckIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              />
              <span>{safetySummary}</span>
            </div>
          )}

          {isLoadingDetail && !readmeExcerpt && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2Icon
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin"
              />
              <span>
                {t("common.loading", { defaultValue: "Loading..." })}
              </span>
            </div>
          )}

          {readmeExcerpt && (
            <pre className="whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/30 p-3.5 font-mono text-xs leading-5 text-foreground">
              {readmeExcerpt}
            </pre>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3.5 shrink-0">
          {effectiveInstalled ? (
            <div
              data-testid="community-skill-installed-badge"
              className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-emerald-500/10 px-4 text-sm font-medium text-emerald-600 dark:text-emerald-300"
            >
              <CheckIcon aria-hidden="true" className="w-4 h-4" />
              {t("skill.addedToLibrary", "Added")}
            </div>
          ) : (
            <button
              type="button"
              data-testid="community-skill-install-button"
              onClick={() => setConfirmOpen(true)}
              disabled={isInstalling}
              className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {isInstalling ? (
                <>
                  <Loader2Icon
                    aria-hidden="true"
                    className="w-4 h-4 animate-spin"
                  />
                  {t("skill.adding", "Adding...")}
                </>
              ) : canUpdate ? (
                <>
                  <RefreshCwIcon aria-hidden="true" className="w-4 h-4" />
                  {t("communityShare.store.updatePackage", {
                    defaultValue: "Update",
                  })}
                </>
              ) : (
                <>
                  <DownloadIcon aria-hidden="true" className="w-4 h-4" />
                  {t("skill.addToLibrary", "Add to Library")}
                </>
              )}
            </button>
          )}
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmOpen}
        title={t("communityShare.store.installRiskTitle", {
          defaultValue: "Install community package?",
        })}
        message={
          sourceMode === "zip"
            ? t("communityShare.store.installZipRiskMessage", {
                name: detail?.title || skill.name,
                defaultValue:
                  'This package ("{{name}}") is published by a community member. PromptHub will verify its SHA-256 integrity and run a local static safety scan before installing, without overwriting your manual Skills.',
              })
            : t("communityShare.store.installGithubRiskMessage", {
                name: detail?.title || skill.name,
                defaultValue:
                  'This package ("{{name}}") will be fetched from its public GitHub repository and scanned locally before installing, without overwriting your manual Skills.',
              })
        }
        confirmText={
          canUpdate
            ? t("communityShare.store.confirmUpdate", {
                defaultValue: "Confirm update",
              })
            : t("communityShare.store.confirmInstall", {
                defaultValue: "Confirm & install",
              })
        }
        cancelText={t("common.cancel", "Cancel")}
        isLoading={isInstalling}
        onConfirm={() => {
          void handleConfirmInstall();
        }}
        onClose={() => {
          if (!isInstalling) {
            setConfirmOpen(false);
          }
        }}
      />
    </div>
  );
}
