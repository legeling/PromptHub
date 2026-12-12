import { useState, useEffect } from "react";
import {
  GithubIcon,
  MailIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  RefreshCwIcon,
  CheckCircleIcon,
  ArrowUpCircleIcon,
  CopyIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "../../stores/settings.store";
import { SettingSection, SettingItem, ToggleSwitch } from "./shared";
import { DiscordBrandIcon, QQBrandIcon } from "../ui/CommunityBrandIcons";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import appIconUrl from "../../../assets/icon.png";
import { isWebRuntime } from "../../runtime";
import { copyTextToClipboard } from "../../utils/clipboard";
import {
  buildGitHubIssueUrl,
  detectFeedbackEnvironmentFromNavigator,
  loadFeedbackEnvironment,
  PROMPTHUB_DISCORD_URL,
  PROMPTHUB_GITHUB_REPO_URL,
  PROMPTHUB_QQ_GROUP_LINK,
  PROMPTHUB_QQ_GROUP_NUMBER,
  type FeedbackEnvironmentInput,
} from "../../utils/feedback-links";

type UpdateCheckState = "idle" | "checking" | "latest" | "available";

export function AboutSettings() {
  const { t } = useTranslation();
  const settings = useSettingsStore();
  const { showToast } = useToast();
  const webRuntime = isWebRuntime();
  const qqGroupNumber = PROMPTHUB_QQ_GROUP_NUMBER;
  const qqGroupLink = PROMPTHUB_QQ_GROUP_LINK;

  // Get application version
  // 获取应用版本号
  const [appVersion, setAppVersion] = useState<string>("");
  const [webVersion, setWebVersion] = useState<string>("");
  const [feedbackEnv, setFeedbackEnv] = useState<FeedbackEnvironmentInput>(() =>
    detectFeedbackEnvironmentFromNavigator(webRuntime),
  );
  const [updateState, setUpdateState] = useState<UpdateCheckState>("idle");
  const [latestVersion, setLatestVersion] = useState<string>("");
  const [isPreviewConfirmOpen, setIsPreviewConfirmOpen] =
    useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    void loadFeedbackEnvironment(webRuntime).then((resolved) => {
      if (cancelled) {
        return;
      }
      setFeedbackEnv(resolved);
      if (resolved.version) {
        setAppVersion(resolved.version);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [webRuntime]);

  useEffect(() => {
    if (!webRuntime) return;
    // Fetch current deployed version from server
    fetch("/health")
      .then((r) => r.json())
      .then((data: { version?: string }) => setWebVersion(data.version || ""))
      .catch(() => {});
  }, [webRuntime]);

  const checkWebUpdate = async () => {
    setUpdateState("checking");
    try {
      const res = await fetch(
        "https://api.github.com/repos/legeling/PromptHub/releases/latest",
        { headers: { Accept: "application/vnd.github+json" } },
      );
      if (!res.ok) throw new Error("fetch failed");
      const data = (await res.json()) as { tag_name?: string };
      const latest = (data.tag_name || "").replace(/^v/, "");
      if (!latest) throw new Error("missing latest release tag");
      if (!webVersion) throw new Error("missing current web version");
      setLatestVersion(latest);
      const isNewer =
        latest &&
        webVersion &&
        latest !== webVersion &&
        latest.localeCompare(webVersion, undefined, { numeric: true }) > 0;
      setUpdateState(isNewer ? "available" : "latest");
    } catch {
      setUpdateState("idle");
      showToast(t("settings.updateCheckFailed"), "error");
    }
  };

  const handlePreviewChannelChange = (enabled: boolean) => {
    if (!enabled) {
      settings.setUpdateChannel("stable");
      setIsPreviewConfirmOpen(false);
      return;
    }

    if (settings.updateChannel === "preview") {
      return;
    }

    setIsPreviewConfirmOpen(true);
  };

  const confirmPreviewChannel = () => {
    settings.setUpdateChannel("preview");
    setIsPreviewConfirmOpen(false);
  };

  const handleCopyQQGroup = async () => {
    try {
      await copyTextToClipboard(qqGroupNumber);
      showToast(
        t("settings.communityQQCopied", { group: qqGroupNumber }),
        "success",
      );
    } catch (error) {
      console.error("Failed to copy QQ group number:", error);
      showToast(t("common.error", "Error"), "error");
    }
  };

  let currentVersion = appVersion;
  if (webRuntime) {
    currentVersion = webVersion;
  }
  const reportIssueUrl = buildGitHubIssueUrl("bug", {
    ...feedbackEnv,
    version: currentVersion,
    isWeb: webRuntime,
  });

  return (
    <>
      <div className="space-y-6">
        {/* 应用信息卡片 */}
        <div className="text-center py-6">
          <div className="w-16 h-16 mx-auto mb-3 rounded-2xl overflow-hidden">
            <img
              src={appIconUrl}
              alt="PromptHub"
              className="w-full h-full object-cover"
            />
          </div>
          <h2 className="text-lg font-semibold">PromptHub</h2>
          <p className="text-sm text-muted-foreground mt-1">
            {t("settings.version")}{" "}
            {webRuntime ? webVersion || "..." : appVersion || "..."}
          </p>
        </div>

        <SettingSection title={t("settings.projectInfo")}>
          <div className="px-4 py-3 text-sm text-muted-foreground space-y-1">
            <p>
              {"\u2022"} {t("settings.projectInfoDesc1")}
            </p>
            <p>
              {"\u2022"} {t("settings.projectInfoDesc2")}
            </p>
            <p>
              {"\u2022"} {t("settings.projectInfoDesc3")}
            </p>
          </div>
        </SettingSection>

        {webRuntime ? (
          <SettingSection title={t("settings.checkUpdate")}>
            <SettingItem
              label={t("settings.checkUpdate")}
              status={
                updateState === "latest"
                  ? t("settings.noUpdateDesc", { version: webVersion })
                  : updateState === "available"
                    ? t("settings.updateAvailableDesc", {
                        version: latestVersion,
                      })
                    : t("settings.webUpdatesManagedDesc")
              }
            >
              {updateState === "available" ? (
                <a
                  href="https://github.com/legeling/PromptHub/releases/latest"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="h-8 px-4 rounded-lg bg-primary text-white text-sm hover:bg-primary/90 transition-colors inline-flex items-center gap-1.5"
                >
                  <ArrowUpCircleIcon aria-hidden="true" className="w-4 h-4" />
                  {t("settings.newVersion", { version: latestVersion })}
                </a>
              ) : updateState === "latest" ? (
                <span className="flex items-center gap-1.5 text-sm text-green-600 dark:text-green-400">
                  <CheckCircleIcon aria-hidden="true" className="w-4 h-4" />
                  {t("settings.noUpdateDesc", { version: webVersion })}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={checkWebUpdate}
                  disabled={updateState === "checking"}
                  className="h-8 px-4 rounded-lg bg-primary text-white text-sm hover:bg-primary/90 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
                >
                  <RefreshCwIcon
                    aria-hidden="true"
                    className={`w-4 h-4 ${updateState === "checking" ? "animate-spin" : ""}`}
                  />
                  {updateState === "checking"
                    ? t("settings.checking")
                    : t("settings.checkUpdate")}
                </button>
              )}
            </SettingItem>
          </SettingSection>
        ) : (
          <SettingSection title={t("settings.checkUpdate")}>
            <SettingItem label={t("settings.autoCheckUpdate")}>
              <ToggleSwitch
                ariaLabel={t("settings.autoCheckUpdate")}
                checked={settings.autoCheckUpdate}
                onChange={settings.setAutoCheckUpdate}
              />
            </SettingItem>
            <SettingItem label={t("settings.joinPreviewChannel")}>
              <ToggleSwitch
                ariaLabel={t("settings.joinPreviewChannel")}
                checked={settings.updateChannel === "preview"}
                onChange={handlePreviewChannelChange}
              />
            </SettingItem>
            <SettingItem
              label={t("settings.checkUpdate")}
              status={
                settings.updateChannel === "preview"
                  ? t("settings.previewChannelActiveDesc", {
                      version: appVersion || "...",
                    })
                  : `${t("settings.version")}: ${appVersion || "..."} · ${t(
                      "settings.stableChannel",
                    )}`
              }
            >
              <button
                type="button"
                onClick={() =>
                  window.dispatchEvent(new CustomEvent("open-update-dialog"))
                }
                className="h-8 px-4 rounded-lg bg-primary text-white text-sm hover:bg-primary/90 transition-colors"
              >
                {t("settings.checkUpdate")}
              </button>
            </SettingItem>
          </SettingSection>
        )}

        <div
          data-testid="about-support-grid"
          className="grid grid-cols-1 gap-6"
        >
          <SettingSection title={t("settings.openSource")}>
            <SettingItem label={t("settings.projectRepository")}>
              <a
                href={PROMPTHUB_GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline"
              >
                <GithubIcon aria-hidden="true" className="h-4 w-4" />
                github.com/legeling/PromptHub
              </a>
            </SettingItem>
            <SettingItem label={t("settings.reportIssue")}>
              <a
                href={reportIssueUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-8 px-4 rounded-lg bg-orange-500 text-white text-sm hover:bg-orange-600 transition-colors inline-flex items-center gap-1.5"
              >
                <MessageSquareIcon aria-hidden="true" className="w-4 h-4" />
                Issue
              </a>
            </SettingItem>
          </SettingSection>

          <SettingSection title={t("settings.communityTitle")}>
            <SettingItem label={t("settings.communityDiscord")}>
              <a
                href={PROMPTHUB_DISCORD_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-9 items-center gap-2 rounded-xl bg-[#5865F2] px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-[#4752C4]"
              >
                <DiscordBrandIcon className="h-4 w-4" />
                Discord
              </a>
            </SettingItem>
            <SettingItem
              label={t("settings.communityQQ")}
              status={t("settings.communityQQDesc", { group: qqGroupNumber })}
            >
              <div className="flex items-center gap-2">
                <a
                  href={qqGroupLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-9 items-center gap-2 rounded-xl bg-[#12B7F5] px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-[#0ea5e9]"
                >
                  <QQBrandIcon className="h-4 w-4" />
                  QQ
                </a>
                <button
                  type="button"
                  onClick={() => void handleCopyQQGroup()}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-border bg-background px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-muted/60"
                >
                  <CopyIcon aria-hidden="true" className="w-4 h-4" />
                  {t("settings.communityQQCopy")}
                </button>
              </div>
            </SettingItem>
          </SettingSection>

          <SettingSection title={t("settings.contactAuthor")}>
            <div className="px-4 py-3 space-y-3">
              <a
                href="https://github.com/legeling"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-3 p-2 rounded-lg hover:bg-muted/50 transition-colors group"
              >
                <div className="w-8 h-8 rounded-full bg-foreground/10 flex items-center justify-center">
                  <GithubIcon
                    aria-hidden="true"
                    className="w-4 h-4 text-foreground"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">@legeling</div>
                  <div className="text-xs text-muted-foreground">GitHub</div>
                </div>
                <ExternalLinkIcon
                  aria-hidden="true"
                  className="w-4 h-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity"
                />
              </a>
              <a
                href="mailto:legeling567@gmail.com"
                className="flex items-center gap-3 p-2 rounded-lg hover:bg-muted/50 transition-colors group"
              >
                <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center">
                  <MailIcon
                    aria-hidden="true"
                    className="w-4 h-4 text-primary"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">
                    legeling567@gmail.com
                  </div>
                  <div className="text-xs text-muted-foreground">Email</div>
                </div>
              </a>
            </div>
          </SettingSection>

          {!webRuntime ? (
            <SettingSection title={t("settings.developer")}>
              <SettingItem label={t("settings.debugMode")}>
                <ToggleSwitch
                  ariaLabel={t("settings.debugMode")}
                  checked={settings.debugMode}
                  onChange={settings.setDebugMode}
                />
              </SettingItem>
            </SettingSection>
          ) : null}
        </div>

        <div className="px-4 py-4 text-sm text-muted-foreground text-center">
          <div>AGPL-3.0 License &copy; 2026 PromptHub</div>
        </div>
      </div>

      <Modal
        isOpen={isPreviewConfirmOpen}
        onClose={() => setIsPreviewConfirmOpen(false)}
        title={t("settings.previewChannelConfirmTitle")}
        subtitle={t("settings.previewChannelConfirmSubtitle")}
        size="md"
      >
        <div className="space-y-4">
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
            {t("settings.previewChannelWarning")}
          </div>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>{t("settings.previewChannelConfirmRisk")}</p>
            <p>{t("settings.previewChannelConfirmBackup")}</p>
            <p>{t("settings.previewChannelConfirmConsent")}</p>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setIsPreviewConfirmOpen(false)}
              className="rounded-lg bg-muted px-4 py-2 text-sm font-medium hover:bg-muted/80 transition-colors"
            >
              {t("settings.previewChannelConfirmCancel")}
            </button>
            <button
              type="button"
              onClick={confirmPreviewChannel}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-white hover:bg-primary/90 transition-colors"
            >
              {t("settings.previewChannelConfirmEnable")}
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
