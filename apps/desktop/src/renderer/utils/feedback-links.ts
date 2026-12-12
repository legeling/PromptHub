export const PROMPTHUB_GITHUB_REPO_URL =
  "https://github.com/legeling/PromptHub";
export const PROMPTHUB_ISSUES_NEW_URL =
  "https://github.com/legeling/PromptHub/issues/new";
export const PROMPTHUB_DISCORD_URL = "https://discord.gg/zmfWguWFB";
export const PROMPTHUB_QQ_GROUP_NUMBER = "704298939";
export const PROMPTHUB_QQ_GROUP_LINK =
  "mqqapi://card/show_pslcard?src_type=internal&version=1&uin=704298939&card_type=group&source=qrcode";

export type FeedbackIssueTemplate = "bug" | "feature";

export interface FeedbackEnvironmentInput {
  version?: string | null;
  platform?: string | null;
  arch?: string | null;
  isWeb?: boolean;
}

interface NavigatorUserAgentDataLike {
  architecture?: string;
  platform?: string;
  getHighEntropyValues?: (
    hints: string[],
  ) => Promise<{ architecture?: string; bitness?: string }>;
}

interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: NavigatorUserAgentDataLike;
}

const MAX_VERSION_LENGTH = 40;
const SEMVER_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/**
 * 校验并清洗应用版本号字符串，仅允许标准语义版本（如 `0.6.9` 或 `0.7.0-beta.1`），
 * 拒绝任何路径分隔符、空白字符、用户名或非语义版本文本。
 */
export function sanitizeFeedbackVersion(
  rawVersion?: string | null,
): string {
  if (typeof rawVersion !== "string") {
    return "";
  }
  const trimmed = rawVersion.trim().replace(/^v(?=[0-9])/iu, "");
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_VERSION_LENGTH ||
    !SEMVER_VERSION_PATTERN.test(trimmed)
  ) {
    return "";
  }
  return trimmed;
}

/**
 * 通过严格白名单将平台标识归一化为面向用户的操作系统名称，
 * 避免向外链泄露原始系统细节或任意文本。
 */
export function normalizeFeedbackPlatform(
  rawPlatform?: string | null,
): string {
  if (typeof rawPlatform !== "string") {
    return "";
  }
  const lower = rawPlatform.trim().toLowerCase();
  if (
    lower === "darwin" ||
    lower === "macos" ||
    lower === "mac" ||
    lower.includes("mac")
  ) {
    return "macOS";
  }
  if (
    lower === "win32" ||
    lower === "windows" ||
    lower === "win" ||
    lower.includes("win")
  ) {
    return "Windows";
  }
  if (lower === "linux" || lower.includes("linux")) {
    return "Linux";
  }
  return "";
}

/**
 * 通过严格白名单归一化 CPU 架构标识（`arm64` / `x64` / `x86`），
 * 无法识别时返回空字符串优雅降级。
 */
export function normalizeFeedbackArch(
  rawArch?: string | null,
  bitness?: string | null,
): string {
  if (typeof rawArch !== "string") {
    return "";
  }
  const lower = rawArch.trim().toLowerCase();
  if (lower === "arm64" || lower === "aarch64" || lower === "arm") {
    return "arm64";
  }
  if (lower === "x64" || lower === "x86_64" || lower === "amd64") {
    return "x64";
  }
  if (lower === "x86" || lower === "ia32") {
    if (bitness === "64") {
      return "x64";
    }
    return "x86";
  }
  return "";
}

/**
 * 组合用于 GitHub Issue 预填的环境摘要（仅含操作系统、可选架构与运行端），
 * 严禁包含任何文件路径、用户名或私密信息。
 */
export function formatFeedbackEnvironment(
  input?: FeedbackEnvironmentInput,
): string {
  const osName = normalizeFeedbackPlatform(input?.platform);
  const archName = normalizeFeedbackArch(input?.arch);
  let runtimeLabel = "Desktop";
  if (input?.isWeb === true) {
    runtimeLabel = "Web";
  }
  if (osName.length === 0) {
    return runtimeLabel;
  }
  let osSegment = osName;
  if (archName.length > 0) {
    osSegment = `${osName} (${archName})`;
  }
  return `${osSegment} · ${runtimeLabel}`;
}

/**
 * 构造带自动预填参数（`template`、`version`、`environment`）的 GitHub Issue 链接。
 * 字段 ID 与 `.github/ISSUE_TEMPLATE/{bug-report,feature-request}.yml` 严格对应，
 * 仅附带白名单校验后的版本与系统环境。
 */
export function buildGitHubIssueUrl(
  template: FeedbackIssueTemplate,
  env?: FeedbackEnvironmentInput,
): string {
  const url = new URL(PROMPTHUB_ISSUES_NEW_URL);
  let templateFile = "bug-report.yml";
  if (template === "feature") {
    templateFile = "feature-request.yml";
  }
  url.searchParams.set("template", templateFile);

  const safeVersion = sanitizeFeedbackVersion(env?.version);
  if (safeVersion.length > 0) {
    url.searchParams.set("version", safeVersion);
  }

  const safeEnv = formatFeedbackEnvironment(env);
  if (safeEnv.length > 0) {
    url.searchParams.set("environment", safeEnv);
  }

  return url.toString();
}

/**
 * 组合紧凑的环境预览文案（用于气泡底部的透明告知，不含任何隐私字段）。
 */
export function formatFeedbackPrefillPreview(
  env?: FeedbackEnvironmentInput,
): string {
  const safeVersion = sanitizeFeedbackVersion(env?.version);
  const safeEnv = formatFeedbackEnvironment(env);
  if (safeVersion.length > 0 && safeEnv.length > 0) {
    return `v${safeVersion} · ${safeEnv}`;
  }
  if (safeVersion.length > 0) {
    return `v${safeVersion}`;
  }
  return safeEnv;
}

/**
 * 从浏览器 `navigator` 对象同步提取白名单平台与架构线索（仅提取枚举值，不透传原始 UA）。
 */
export function detectFeedbackEnvironmentFromNavigator(
  isWeb: boolean,
  nav?: NavigatorLike,
): FeedbackEnvironmentInput {
  let targetNav: NavigatorLike | undefined = nav;
  if (!targetNav && typeof navigator !== "undefined") {
    targetNav = navigator as NavigatorLike;
  }
  const platform = normalizeFeedbackPlatform(
    targetNav?.userAgentData?.platform ||
      targetNav?.platform ||
      targetNav?.userAgent,
  );
  let arch = normalizeFeedbackArch(targetNav?.userAgentData?.architecture);
  if (arch.length === 0 && typeof targetNav?.userAgent === "string") {
    const ua = targetNav.userAgent.toLowerCase();
    if (ua.includes("arm64") || ua.includes("aarch64")) {
      arch = "arm64";
    } else if (
      ua.includes("x86_64") ||
      ua.includes("win64") ||
      ua.includes("wow64") ||
      ua.includes("x64")
    ) {
      arch = "x64";
    }
  }
  return {
    platform,
    arch,
    isWeb,
  };
}

/**
 * 异步读取当前运行时的应用版本、平台与架构（桌面优先读现有 updater IPC，
 * 缺省时优雅降级到白名单浏览器线索，绝不读取路径或用户敏感信息）。
 */
export async function loadFeedbackEnvironment(
  isWeb: boolean,
  explicitVersion?: string | null,
): Promise<FeedbackEnvironmentInput> {
  const fallback = detectFeedbackEnvironmentFromNavigator(isWeb);
  let version = sanitizeFeedbackVersion(explicitVersion);
  let platform = fallback.platform || "";
  let arch = fallback.arch || "";

  if (!isWeb && typeof window !== "undefined") {
    const updater = window.electron?.updater;
    if (version.length === 0 && typeof updater?.getVersion === "function") {
      try {
        version = sanitizeFeedbackVersion(await updater.getVersion());
      } catch {
        version = "";
      }
    }
    if (typeof updater?.getPlatform === "function") {
      try {
        const ipcPlatform = normalizeFeedbackPlatform(
          await updater.getPlatform(),
        );
        if (ipcPlatform.length > 0) {
          platform = ipcPlatform;
        }
      } catch {
        // Keep navigator fallback when updater platform IPC is unavailable.
      }
    }
  }

  if (arch.length === 0 && typeof navigator !== "undefined") {
    const uaData = (navigator as NavigatorLike).userAgentData;
    if (typeof uaData?.getHighEntropyValues === "function") {
      try {
        const hints = await uaData.getHighEntropyValues([
          "architecture",
          "bitness",
        ]);
        const resolvedArch = normalizeFeedbackArch(
          hints.architecture,
          hints.bitness,
        );
        if (resolvedArch.length > 0) {
          arch = resolvedArch;
        }
      } catch {
        // Ignore Client Hints permission/runtime rejections.
      }
    }
  }

  return {
    version,
    platform,
    arch,
    isWeb,
  };
}
