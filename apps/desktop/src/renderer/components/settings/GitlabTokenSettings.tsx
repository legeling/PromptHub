import { useEffect, useRef, useState } from "react";
import { ExternalLinkIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  DEFAULT_GITLAB_HOST,
  DEFAULT_GITLAB_USERNAME,
  normalizeGitLabHost,
  resolveGitLabAuthConfig,
  sanitizeGitLabCredentialField,
  sanitizeGitLabUsernameField,
} from "@prompthub/shared/utils/gitlab-auth";

import { useSettingsStore } from "../../stores/settings.store";
import { Button } from "../ui/Button";
import { SettingSection } from "./shared";

const GITLAB_PAT_DOCS_URL =
  "https://gitlab.com/-/user_settings/personal_access_tokens";
const GITLAB_HOST_INPUT_ID = "gitlab-host-input";
const GITLAB_USERNAME_INPUT_ID = "gitlab-username-input";
const GITLAB_TOKEN_INPUT_ID = "gitlab-token-input";
const CONTROL_CHAR_PATTERN = /[\r\n\x00-\x1f\x7f]/;
const HORIZONTAL_WHITESPACE_ONLY_PATTERN = /^[ \t]+$/;

interface GitLabFormValidationResult {
  isValid: boolean;
  normalizedHost: string;
  normalizedUsername: string;
  sanitizedToken: string;
  hostError: string | null;
  usernameError: string | null;
  tokenError: string | null;
}

interface GitLabFeedbackState {
  tone: "success" | "error";
  message: string;
}

/**
 * 判断用户输入是否为空或仅包含水平空白字符（不含控制字符）。
 *
 * @param value - 原始表单输入
 * @returns 空白输入返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isBlankInput(value: string): boolean {
  if (value.length === 0) {
    return true;
  }
  return HORIZONTAL_WHITESPACE_ONLY_PATTERN.test(value);
}

/**
 * 在提交 store 之前统一校验 GitLab 实例地址、用户名与访问令牌，确保非法输入不会破坏已保存配置，
 * 且全部错误信息均为本地化人话文案，不裸露底层异常。
 *
 * @param hostDraft - 实例地址草稿
 * @param usernameDraft - 用户名草稿
 * @param tokenDraft - 访问令牌/密码草稿
 * @param isTokenDirty - 用户是否主动编辑过令牌输入框
 * @param t - i18next 翻译函数
 * @returns 校验结果与规范化字段值
 * @throws {never} 本函数不主动抛出异常
 */
function validateGitLabFormDraft(
  hostDraft: string,
  usernameDraft: string,
  tokenDraft: string,
  isTokenDirty: boolean,
  t: TFunction,
): GitLabFormValidationResult {
  let normalizedHost = "";
  let hostError: string | null = null;
  if (!isBlankInput(hostDraft)) {
    if (CONTROL_CHAR_PATTERN.test(hostDraft)) {
      hostError = t(
        "settings.gitlabHostInvalid",
        "Enter a valid GitLab hostname or origin without paths, query parameters, credentials, or control characters.",
      );
    } else {
      const candidateHost = normalizeGitLabHost(hostDraft);
      if (candidateHost.length === 0) {
        hostError = t(
          "settings.gitlabHostInvalid",
          "Enter a valid GitLab hostname or origin without paths, query parameters, credentials, or control characters.",
        );
      } else {
        normalizedHost = candidateHost;
      }
    }
  }

  let normalizedUsername = "";
  let usernameError: string | null = null;
  if (!isBlankInput(usernameDraft)) {
    const candidateUsername = sanitizeGitLabUsernameField(usernameDraft);
    if (candidateUsername === null) {
      usernameError = t(
        "settings.gitlabUsernameInvalid",
        "GitLab username cannot contain a colon (:) or control characters.",
      );
    } else {
      normalizedUsername = candidateUsername;
    }
  }

  let sanitizedToken = "";
  let tokenError: string | null = null;
  if (isTokenDirty && !isBlankInput(tokenDraft)) {
    if (CONTROL_CHAR_PATTERN.test(tokenDraft)) {
      tokenError = t(
        "settings.gitlabTokenInvalid",
        "GitLab access token or password cannot contain line breaks or control characters.",
      );
    } else {
      sanitizedToken = sanitizeGitLabCredentialField(tokenDraft);
    }
  }

  const isValid =
    hostError === null && usernameError === null && tokenError === null;

  return {
    isValid,
    normalizedHost,
    normalizedUsername,
    sanitizedToken,
    hostError,
    usernameError,
    tokenError,
  };
}

/**
 * GitLab 私有 Skill 仓库认证配置面板：管理可选自托管实例地址、可选用户名与加密保存的访问令牌/密码。
 *
 * @returns GitLab 认证设置区块
 * @throws {never} 组件内部捕获校验与保存异常并转化为本地化提示
 */
export function GitlabTokenSettings() {
  const { t } = useTranslation();
  const gitlabHost = useSettingsStore((state) => state.gitlabHost);
  const gitlabUsername = useSettingsStore((state) => state.gitlabUsername);
  const gitlabToken = useSettingsStore((state) => state.gitlabToken);
  const saveGitlabAuthSettings = useSettingsStore(
    (state) => state.saveGitlabAuthSettings,
  );

  const [hostDraft, setHostDraft] = useState(gitlabHost);
  const [usernameDraft, setUsernameDraft] = useState(gitlabUsername);
  const [isHostDirty, setIsHostDirty] = useState(false);
  const [isUsernameDirty, setIsUsernameDirty] = useState(false);
  // 已保存的令牌不会回填进 DOM value，仅在用户主动输入非空新凭据时才覆盖提交。
  const [tokenDraft, setTokenDraft] = useState("");
  const [isTokenDirty, setIsTokenDirty] = useState(false);
  const [tokenVisible, setTokenVisible] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<GitLabFeedbackState | null>(null);

  const isMountedRef = useRef(true);
  const isSavingRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isHostDirty) {
      setHostDraft(gitlabHost);
    }
  }, [gitlabHost, isHostDirty]);

  useEffect(() => {
    if (!isUsernameDirty) {
      setUsernameDraft(gitlabUsername);
    }
  }, [gitlabUsername, isUsernameDirty]);

  const storedConfig = resolveGitLabAuthConfig({
    gitlabHost,
    gitlabUsername,
    gitlabToken,
  });
  const hasStoredToken = gitlabToken.trim().length > 0;
  const hasAnyStoredValue =
    hasStoredToken ||
    gitlabHost.trim().length > 0 ||
    gitlabUsername.trim().length > 0;

  let statusBadgeText = t(
    "settings.gitlabAuthStatusNotConfigured",
    "Not configured",
  );
  let statusBadgeClassName =
    "inline-flex items-center rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground";
  if (storedConfig !== null) {
    statusBadgeText = t("settings.gitlabAuthStatusConfigured", {
      host: storedConfig.host,
      defaultValue: "Configured · {{host}}",
    });
    statusBadgeClassName =
      "inline-flex items-center rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300";
  }

  let tokenInputType = "password";
  if (tokenVisible) {
    tokenInputType = "text";
  }

  let tokenToggleLabel = t("settings.gitlabTokenShow", "Show token");
  if (tokenVisible) {
    tokenToggleLabel = t("settings.gitlabTokenHide", "Hide token");
  }

  let tokenPlaceholder = t("settings.gitlabTokenPlaceholder", "glpat-…");
  if (hasStoredToken && !isTokenDirty) {
    tokenPlaceholder = t(
      "settings.gitlabTokenSavedPlaceholder",
      "Saved securely (leave blank to keep current, or enter a new token)",
    );
  }

  let hostInputClassName =
    "h-9 w-full rounded-lg border border-transparent bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:ring-2 focus:ring-primary/20 focus:outline-none";
  if (hostError !== null) {
    hostInputClassName =
      "h-9 w-full rounded-lg border border-destructive/60 bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-destructive focus:outline-none";
  }

  let usernameInputClassName =
    "h-9 w-full rounded-lg border border-transparent bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:ring-2 focus:ring-primary/20 focus:outline-none";
  if (usernameError !== null) {
    usernameInputClassName =
      "h-9 w-full rounded-lg border border-destructive/60 bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-destructive focus:outline-none";
  }

  let tokenInputClassName =
    "h-9 flex-1 rounded-lg border border-transparent bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-primary/50 focus:ring-2 focus:ring-primary/20 focus:outline-none";
  if (tokenError !== null) {
    tokenInputClassName =
      "h-9 flex-1 rounded-lg border border-destructive/60 bg-muted px-3 font-mono text-sm placeholder:text-muted-foreground/50 focus:border-destructive focus:outline-none";
  }

  const handleSave = async (): Promise<void> => {
    if (isSavingRef.current) {
      return;
    }

    const validation = validateGitLabFormDraft(
      hostDraft,
      usernameDraft,
      tokenDraft,
      isTokenDirty,
      t,
    );

    setHostError(validation.hostError);
    setUsernameError(validation.usernameError);
    setTokenError(validation.tokenError);

    if (!validation.isValid) {
      setFeedback(null);
      return;
    }

    const payload: {
      gitlabHost: string;
      gitlabUsername: string;
      gitlabToken?: string;
    } = {
      gitlabHost: validation.normalizedHost,
      gitlabUsername: validation.normalizedUsername,
    };

    // 仅当用户输入了非空替代令牌时才覆盖旧凭据；清空输入框视为保持原令牌不变。
    if (!isBlankInput(tokenDraft)) {
      payload.gitlabToken = validation.sanitizedToken;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setFeedback(null);
    try {
      await saveGitlabAuthSettings(payload);
      if (!isMountedRef.current) {
        return;
      }

      setHostDraft(validation.normalizedHost);
      setUsernameDraft(validation.normalizedUsername);
      setIsHostDirty(false);
      setIsUsernameDirty(false);
      setTokenDraft("");
      setIsTokenDirty(false);
      setTokenVisible(false);
      setFeedback({
        tone: "success",
        message: t(
          "settings.gitlabAuthSaved",
          "GitLab authentication settings saved.",
        ),
      });
    } catch {
      if (!isMountedRef.current) {
        return;
      }
      setFeedback({
        tone: "error",
        message: t(
          "settings.gitlabAuthSaveFailed",
          "Could not save GitLab authentication settings. Check your inputs and try again.",
        ),
      });
    } finally {
      isSavingRef.current = false;
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  };

  const handleClear = async (): Promise<void> => {
    if (isSavingRef.current) {
      return;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    setFeedback(null);
    try {
      await saveGitlabAuthSettings({
        gitlabHost: "",
        gitlabUsername: "",
        gitlabToken: "",
      });
      if (!isMountedRef.current) {
        return;
      }

      setHostDraft("");
      setUsernameDraft("");
      setIsHostDirty(false);
      setIsUsernameDirty(false);
      setTokenDraft("");
      setIsTokenDirty(false);
      setTokenVisible(false);
      setHostError(null);
      setUsernameError(null);
      setTokenError(null);
      setFeedback({
        tone: "success",
        message: t(
          "settings.gitlabAuthCleared",
          "GitLab authentication settings cleared.",
        ),
      });
    } catch {
      if (!isMountedRef.current) {
        return;
      }
      setFeedback({
        tone: "error",
        message: t(
          "settings.gitlabAuthSaveFailed",
          "Could not save GitLab authentication settings. Check your inputs and try again.",
        ),
      });
    } finally {
      isSavingRef.current = false;
      if (isMountedRef.current) {
        setIsSaving(false);
      }
    }
  };

  const hasPendingDraftChanges =
    hostDraft !== gitlabHost ||
    usernameDraft !== gitlabUsername ||
    !isBlankInput(tokenDraft);

  let feedbackClassName = "text-xs text-emerald-700 dark:text-emerald-300";
  if (feedback !== null && feedback.tone === "error") {
    feedbackClassName = "text-xs text-destructive";
  }

  let tokenToggleIcon = <EyeIcon aria-hidden="true" className="h-4 w-4" />;
  if (tokenVisible) {
    tokenToggleIcon = <EyeOffIcon aria-hidden="true" className="h-4 w-4" />;
  }

  return (
    <SettingSection
      title={t("settings.gitlabAuthTitle", "GitLab Private Repository Auth")}
    >
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
            {t(
              "settings.gitlabAuthDesc",
              "Used to scan and download Skills from private GitLab repositories (including nested groups and self-hosted instances). Requires read_repository permission.",
            )}
          </p>
          <span
            data-testid="gitlab-auth-status-badge"
            className={statusBadgeClassName}
          >
            {statusBadgeText}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label
              htmlFor={GITLAB_HOST_INPUT_ID}
              className="block text-xs font-medium text-foreground"
            >
              {t("settings.gitlabHostLabel", "GitLab Instance Host (Optional)")}
            </label>
            <input
              id={GITLAB_HOST_INPUT_ID}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={hostDraft}
              onChange={(event) => {
                setHostDraft(event.target.value);
                setIsHostDirty(true);
                setHostError(null);
                setFeedback(null);
              }}
              placeholder={DEFAULT_GITLAB_HOST}
              aria-invalid={hostError !== null}
              className={hostInputClassName}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t(
                "settings.gitlabHostHint",
                "Leave blank for gitlab.com. For self-hosted GitLab, enter a host or host:port such as git.company.com or git.company.com:8443.",
              )}
            </p>
            {hostError !== null && (
              <p
                role="alert"
                data-testid="gitlab-host-error"
                className="text-xs text-destructive"
              >
                {hostError}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor={GITLAB_USERNAME_INPUT_ID}
              className="block text-xs font-medium text-foreground"
            >
              {t("settings.gitlabUsernameLabel", "Username (Optional)")}
            </label>
            <input
              id={GITLAB_USERNAME_INPUT_ID}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={usernameDraft}
              onChange={(event) => {
                setUsernameDraft(event.target.value);
                setIsUsernameDirty(true);
                setUsernameError(null);
                setFeedback(null);
              }}
              placeholder={DEFAULT_GITLAB_USERNAME}
              aria-invalid={usernameError !== null}
              className={usernameInputClassName}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t(
                "settings.gitlabUsernameHint",
                "Leave blank for Access Token mode (oauth2). Fill in only for enterprise username/password auth; colons (:) are not allowed.",
              )}
            </p>
            {usernameError !== null && (
              <p
                role="alert"
                data-testid="gitlab-username-error"
                className="text-xs text-destructive"
              >
                {usernameError}
              </p>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor={GITLAB_TOKEN_INPUT_ID}
            className="block text-xs font-medium text-foreground"
          >
            {t(
              "settings.gitlabTokenLabel",
              "GitLab Access Token / Password",
            )}
          </label>
          <div className="flex items-center gap-2">
            <input
              id={GITLAB_TOKEN_INPUT_ID}
              type={tokenInputType}
              autoComplete="off"
              spellCheck={false}
              value={tokenDraft}
              onChange={(event) => {
                const nextToken = event.target.value;
                setTokenDraft(nextToken);
                setIsTokenDirty(!isBlankInput(nextToken));
                setTokenError(null);
                setFeedback(null);
              }}
              placeholder={tokenPlaceholder}
              aria-invalid={tokenError !== null}
              className={tokenInputClassName}
            />
            <button
              type="button"
              onClick={() => setTokenVisible((current) => !current)}
              className="h-9 rounded-lg border border-border px-3 text-sm text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground"
              aria-label={tokenToggleLabel}
              title={tokenToggleLabel}
            >
              {tokenToggleIcon}
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {t(
              "settings.gitlabTokenStorageHint",
              "Requires read_repository permission. Stored only in your device's encrypted vault and never exported in plain settings backups or unencrypted cloud sync.",
            )}
          </p>
          {tokenError !== null && (
            <p
              role="alert"
              data-testid="gitlab-token-error"
              className="text-xs text-destructive"
            >
              {tokenError}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <a
            href={GITLAB_PAT_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
          >
            <ExternalLinkIcon aria-hidden="true" className="h-3 w-3" />
            {t("settings.gitlabTokenLearnMore", "Create a GitLab access token")}
          </a>

          <div className="flex items-center gap-2">
            {hasAnyStoredValue && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={isSaving}
                onClick={() => {
                  void handleClear();
                }}
              >
                {t("settings.gitlabAuthClear", "Clear Auth")}
              </Button>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={isSaving || !hasPendingDraftChanges}
              onClick={() => {
                void handleSave();
              }}
            >
              {t("settings.gitlabAuthSave", "Save Auth")}
            </Button>
          </div>
        </div>

        {feedback !== null && (
          <p
            role="status"
            data-testid="gitlab-auth-feedback"
            className={feedbackClassName}
          >
            {feedback.message}
          </p>
        )}
      </div>
    </SettingSection>
  );
}
