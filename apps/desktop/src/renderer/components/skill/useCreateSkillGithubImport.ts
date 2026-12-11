import {
  useCallback,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import type { RegistrySkill, Skill } from "@prompthub/shared/types/skill";
import type { SkillPackageReadErrorCode } from "@prompthub/shared/types/skill-package-read";
import { BUILTIN_SKILL_REGISTRY } from "@prompthub/shared/constants/skill-registry";
import {
  isGitHubHost,
  parseGitRepo,
  type ParsedGitRepo,
} from "@prompthub/shared/utils/git-repo";
import {
  getSkillPackageReadErrorCode,
  stripElectronIpcErrorPrefix,
} from "@prompthub/shared/utils/skill-package-read-error";
import { formatSkillPackageOperationError } from "../../services/skill-package-operation";
import { loadGitHubSkillRepo } from "../../services/github-skill-store";
import { findInstalledRegistrySkill } from "../../services/skill-store-update";
import type { SkillState } from "../../stores/skill/skill-store-types";
import {
  getRegistrySelectionKey,
  isCompleteImport,
} from "./create-skill-modal-utils";

type ErrorSetter = Dispatch<SetStateAction<string | null>>;
type BooleanSetter = Dispatch<SetStateAction<boolean>>;
type AnnotatedRegistrySkill = RegistrySkill & { isImported: boolean };

const GITLAB_AUTH_READ_ERROR_CODE: SkillPackageReadErrorCode =
  "gitlab-authentication";
const SELF_HOSTED_AUTH_HINT_READ_ERROR_CODES: ReadonlySet<SkillPackageReadErrorCode> =
  new Set(["permission-denied", "repository-access"]);

/**
 * 判断远程 Git 仓库扫描或安装失败时，是否应展示「前往设置 → Agent管理」GitLab 认证引导入口。
 *
 * 除明确的 `gitlab-authentication` 之外，首次导入尚未登记自托管实例的非 GitHub HTTP/HTTPS 仓库时，
 * HTTP 401 探测或无凭据克隆可能归类为 `permission-denied` / `repository-access`，同样需要引导用户前往设置；
 * GitHub 仓库、SSH 仓库及其他非鉴权类错误不展示该入口。
 *
 * @param readCode - 归一化后的 Skill 包读取错误码
 * @param parsedRepo - 解析后的仓库元信息（未解析成功时为 `null`）
 * @returns 需要展示设置引导按钮时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function shouldSuggestGitlabAuthSettings(
  readCode: SkillPackageReadErrorCode,
  parsedRepo: ParsedGitRepo | null,
): boolean {
  if (readCode === GITLAB_AUTH_READ_ERROR_CODE) {
    return true;
  }

  if (!parsedRepo) {
    return false;
  }

  if (isGitHubHost(parsedRepo.host) || parsedRepo.protocol === "ssh") {
    return false;
  }

  return SELF_HOSTED_AUTH_HINT_READ_ERROR_CODES.has(readCode);
}

/**
 * 结合单条 Skill 的 `source_url` 与当前扫描的仓库地址解析所属仓库元信息，
 * 确保安装阶段也能可靠识别非 GitHub HTTP/HTTPS 自托管仓库。
 *
 * @param skillSourceUrl - 待安装 Skill 记录的来源地址
 * @param fallbackRepoUrl - 本次扫描阶段记录的仓库地址
 * @returns 解析出的仓库信息或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveInstallTargetRepo(
  skillSourceUrl: string,
  fallbackRepoUrl: string,
): ParsedGitRepo | null {
  const fromSkill = parseGitRepo(skillSourceUrl);
  if (fromSkill) {
    return fromSkill;
  }

  if (fallbackRepoUrl.trim().length === 0) {
    return null;
  }

  return parseGitRepo(fallbackRepoUrl);
}

interface GitHubImportOptions {
  existingSkills: Skill[];
  installRegistrySkill: SkillState["installRegistrySkill"];
  setError: ErrorSetter;
  setIsLoading: BooleanSetter;
  t: TFunction;
}

interface GitHubImportSummary {
  failed: string[];
  importedCount: number;
  reviewRequired: string[];
  skipped: string[];
}

export function useCreateSkillGithubImport({
  existingSkills,
  installRegistrySkill,
  setError,
  setIsLoading,
  t,
}: GitHubImportOptions) {
  const [githubUrl, setGithubUrl] = useState("");
  const [githubScanResults, setGithubScanResults] = useState<RegistrySkill[]>(
    [],
  );
  const [selectedGitHubSkills, setSelectedGitHubSkills] = useState<Set<string>>(
    new Set(),
  );
  const [githubScanDone, setGithubScanDone] = useState(false);
  const [lastScannedGithubUrl, setLastScannedGithubUrl] = useState("");
  const [githubImportNotice, setGithubImportNotice] = useState<string | null>(
    null,
  );
  const [isGitlabAuthError, setIsGitlabAuthError] = useState(false);
  const clearGitlabAuthError = useCallback(() => {
    setIsGitlabAuthError(false);
  }, []);
  const annotatedGitHubResults = useMemo(
    () => annotateGitHubResults(githubScanResults, existingSkills),
    [existingSkills, githubScanResults],
  );
  const selectableGitHubResults = useMemo(
    () => annotatedGitHubResults.filter((skill) => !skill.isImported),
    [annotatedGitHubResults],
  );
  const normalizedGithubUrl = githubUrl.trim();
  const githubScanNeedsRefresh = Boolean(
    lastScannedGithubUrl &&
    normalizedGithubUrl &&
    normalizedGithubUrl !== lastScannedGithubUrl,
  );
  const resetGitHubImportState = useCallback(
    (options?: { preserveLastScannedUrl?: boolean; preserveUrl?: boolean }) => {
      setGithubScanResults([]);
      setSelectedGitHubSkills(new Set());
      setGithubScanDone(false);
      setGithubImportNotice(null);
      setIsGitlabAuthError(false);
      if (!options?.preserveUrl) setGithubUrl("");
      if (!options?.preserveLastScannedUrl) setLastScannedGithubUrl("");
    },
    [],
  );
  const scanRepository = useCallback(
    () =>
      scanGitHubRepository({
        existingSkills,
        normalizedGithubUrl,
        setError,
        setGithubImportNotice,
        setGithubScanDone,
        setGithubScanResults,
        setIsGitlabAuthError,
        setIsLoading,
        setLastScannedGithubUrl,
        setSelectedGitHubSkills,
        t,
      }),
    [existingSkills, normalizedGithubUrl, setError, setIsLoading, t],
  );
  const toggleGitHubSkill = useCallback((key: string) => {
    setSelectedGitHubSkills((selected) => toggleSelection(selected, key));
  }, []);
  const importSelected = useCallback(
    () =>
      importSelectedGitHubSkills({
        annotatedGitHubResults,
        fallbackRepoUrl: lastScannedGithubUrl || normalizedGithubUrl,
        installRegistrySkill,
        selectedGitHubSkills,
        setError,
        setGithubImportNotice,
        setIsGitlabAuthError,
        setIsLoading,
        t,
      }),
    [
      annotatedGitHubResults,
      installRegistrySkill,
      lastScannedGithubUrl,
      normalizedGithubUrl,
      selectedGitHubSkills,
      setError,
      setIsLoading,
      t,
    ],
  );
  return {
    githubUrl,
    setGithubUrl,
    githubScanResults,
    setGithubScanResults,
    selectedGitHubSkills,
    setSelectedGitHubSkills,
    githubScanDone,
    setGithubScanDone,
    lastScannedGithubUrl,
    githubImportNotice,
    setGithubImportNotice,
    isGitlabAuthError,
    clearGitlabAuthError,
    annotatedGitHubResults,
    selectableGitHubResults,
    normalizedGithubUrl,
    githubScanNeedsRefresh,
    resetGitHubImportState,
    scanRepository,
    toggleGitHubSkill,
    importSelected,
  };
}

function annotateGitHubResults(
  skills: RegistrySkill[],
  existingSkills: Skill[],
): AnnotatedRegistrySkill[] {
  return skills.map((skill) => ({
    ...skill,
    isImported: Boolean(findInstalledRegistrySkill(existingSkills, skill)),
  }));
}

async function scanGitHubRepository({
  existingSkills,
  normalizedGithubUrl,
  setError,
  setGithubImportNotice,
  setGithubScanDone,
  setGithubScanResults,
  setIsGitlabAuthError,
  setIsLoading,
  setLastScannedGithubUrl,
  setSelectedGitHubSkills,
  t,
}: {
  existingSkills: Skill[];
  normalizedGithubUrl: string;
  setError: ErrorSetter;
  setGithubImportNotice: Dispatch<SetStateAction<string | null>>;
  setGithubScanDone: BooleanSetter;
  setGithubScanResults: Dispatch<SetStateAction<RegistrySkill[]>>;
  setIsGitlabAuthError: BooleanSetter;
  setIsLoading: BooleanSetter;
  setLastScannedGithubUrl: Dispatch<SetStateAction<string>>;
  setSelectedGitHubSkills: Dispatch<SetStateAction<Set<string>>>;
  t: TFunction;
}) {
  if (!normalizedGithubUrl) {
    setIsGitlabAuthError(false);
    setError(t("skill.enterGithubUrl", "Please enter a Git repository URL"));
    return;
  }
  setIsLoading(true);
  setError(null);
  setIsGitlabAuthError(false);
  let parsedRepo: ReturnType<typeof parseGitRepo> | null = null;
  try {
    parsedRepo = parseGitRepo(normalizedGithubUrl);
    if (!parsedRepo)
      throw new Error(
        t("skill.invalidGithubUrl", "Invalid Git repository URL format"),
      );
    const skills = await loadRepositorySkills(
      normalizedGithubUrl,
      parsedRepo,
      t,
    );
    if (!skills.length)
      throw new Error(
        t(
          "skill.githubNoImportableSkills",
          "No importable SKILL.md or README.md files were found in this repository.",
        ),
      );
    setGithubScanResults(skills);
    setSelectedGitHubSkills(getUninstalledSkillKeys(skills, existingSkills));
    setGithubScanDone(true);
    setLastScannedGithubUrl(normalizedGithubUrl);
    setGithubImportNotice(null);
  } catch (error) {
    const readCode = getSkillPackageReadErrorCode(error);
    if (shouldSuggestGitlabAuthSettings(readCode, parsedRepo)) {
      setIsGitlabAuthError(true);
    }
    setError(formatGitHubScanError(error, parsedRepo, t));
  } finally {
    setIsLoading(false);
  }
}

async function loadRepositorySkills(
  url: string,
  parsedRepo: NonNullable<ReturnType<typeof parseGitRepo>>,
  t: TFunction,
): Promise<RegistrySkill[]> {
  if (!isGitHubHost(parsedRepo.host) || parsedRepo.protocol === "ssh") {
    return window.api.skill.scanRemoteGithub(url, BUILTIN_SKILL_REGISTRY);
  }
  return loadGitHubSkillRepo(url, {
    formatError: (error) => formatSkillPackageOperationError(error, t),
    branch: undefined,
    directory: undefined,
    fetchRemoteContent: (remoteUrl) =>
      window.api.skill.fetchRemoteContent(remoteUrl),
    registrySkills: BUILTIN_SKILL_REGISTRY,
    rateLimitMessage: t(
      "skill.remoteStoreRateLimitHint",
      "GitHub API rate limit reached. Try again in a few minutes, or switch this repository URL to SSH to avoid the anonymous API limit.",
    ),
    networkMessage: t(
      "skill.remoteStoreNetworkHint",
      "Failed to reach GitHub. Check your network connection or switch to another network and retry.",
    ),
    invalidRepoMessage: t(
      "skill.remoteStoreInvalidRepoHint",
      "Repository not found or URL is invalid. Check the GitHub repository address and try again.",
    ),
  });
}

function getUninstalledSkillKeys(
  skills: RegistrySkill[],
  existingSkills: Skill[],
) {
  return new Set(
    skills
      .filter((skill) => !findInstalledRegistrySkill(existingSkills, skill))
      .map(getRegistrySelectionKey),
  );
}

function formatGitHubScanError(
  error: unknown,
  parsedRepo: ReturnType<typeof parseGitRepo> | null,
  t: TFunction,
): string {
  if (getSkillPackageReadErrorCode(error) !== "read-failed") {
    return formatSkillPackageOperationError(error, t);
  }
  let message = t("skill.installFailed", "Failed to install from GitHub");
  if (error instanceof Error) {
    const stripped = stripElectronIpcErrorPrefix(error.message);
    if (stripped.length > 0) {
      message = stripped;
    }
  }
  if (
    parsedRepo?.protocol !== "ssh" &&
    message.includes("GitHub API rate limit reached")
  ) {
    return t(
      "skill.remoteStoreRateLimitHint",
      "GitHub API rate limit reached. Try again in a few minutes, or switch this repository URL to SSH to avoid the anonymous API limit.",
    );
  }
  return message;
}

function toggleSelection(selection: Set<string>, key: string): Set<string> {
  const next = new Set(selection);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

async function importSelectedGitHubSkills({
  annotatedGitHubResults,
  fallbackRepoUrl,
  installRegistrySkill,
  selectedGitHubSkills,
  setError,
  setGithubImportNotice,
  setIsGitlabAuthError,
  setIsLoading,
  t,
}: {
  annotatedGitHubResults: AnnotatedRegistrySkill[];
  fallbackRepoUrl: string;
  installRegistrySkill: SkillState["installRegistrySkill"];
  selectedGitHubSkills: Set<string>;
  setError: ErrorSetter;
  setGithubImportNotice: Dispatch<SetStateAction<string | null>>;
  setIsGitlabAuthError: BooleanSetter;
  setIsLoading: BooleanSetter;
  t: TFunction;
}): Promise<boolean> {
  const targets = annotatedGitHubResults.filter(
    (skill) =>
      !skill.isImported &&
      selectedGitHubSkills.has(getRegistrySelectionKey(skill)),
  );
  if (!targets.length) return false;
  setIsLoading(true);
  setError(null);
  setGithubImportNotice(null);
  setIsGitlabAuthError(false);
  try {
    const summary = await installGitHubSkills(
      targets,
      fallbackRepoUrl,
      installRegistrySkill,
      t,
    );
    if (summary.shouldSuggestGitlabAuthSettings) {
      setIsGitlabAuthError(true);
      if (summary.authSettingsErrorMessage !== null) {
        setError(summary.authSettingsErrorMessage);
      }
    }
    if (
      isCompleteImport(
        summary.importedCount,
        summary.skipped.length,
        summary.failed.length + summary.reviewRequired.length,
      )
    )
      return true;
    setGithubImportNotice(
      formatGitHubImportSummary(summary, targets.length, t),
    );
    return false;
  } finally {
    setIsLoading(false);
  }
}

async function installGitHubSkills(
  skills: RegistrySkill[],
  fallbackRepoUrl: string,
  installRegistrySkill: SkillState["installRegistrySkill"],
  t: TFunction,
): Promise<
  GitHubImportSummary & {
    shouldSuggestGitlabAuthSettings: boolean;
    authSettingsErrorMessage: string | null;
  }
> {
  const summary: GitHubImportSummary & {
    shouldSuggestGitlabAuthSettings: boolean;
    authSettingsErrorMessage: string | null;
  } = {
    importedCount: 0,
    reviewRequired: [],
    skipped: [],
    failed: [],
    shouldSuggestGitlabAuthSettings: false,
    authSettingsErrorMessage: null,
  };
  let hasExplicitGitlabAuthError = false;
  for (const skill of skills) {
    try {
      const result = await installRegistrySkill(skill);
      if (result?.status === "installed") summary.importedCount += 1;
      else if (result?.status === "safety-review-required") {
        summary.reviewRequired.push(skill.name);
      } else summary.skipped.push(skill.name);
    } catch (error) {
      const readCode = getSkillPackageReadErrorCode(error);
      let reason = String(error);
      if (readCode !== "read-failed") {
        reason = formatSkillPackageOperationError(error, t);
      } else if (error instanceof Error) {
        const stripped = stripElectronIpcErrorPrefix(error.message);
        if (stripped.length > 0) {
          reason = stripped;
        }
      }

      const parsedRepo = resolveInstallTargetRepo(
        skill.source_url,
        fallbackRepoUrl,
      );
      if (shouldSuggestGitlabAuthSettings(readCode, parsedRepo)) {
        summary.shouldSuggestGitlabAuthSettings = true;
        if (readCode === GITLAB_AUTH_READ_ERROR_CODE) {
          hasExplicitGitlabAuthError = true;
          summary.authSettingsErrorMessage = t(
            "skill.packageReadError.gitlab-authentication",
          );
        } else if (!hasExplicitGitlabAuthError) {
          summary.authSettingsErrorMessage = reason;
        }
      }
      summary.failed.push(`${skill.name}: ${reason}`);
    }
  }
  return summary;
}

function formatGitHubImportSummary(
  { failed, importedCount, reviewRequired, skipped }: GitHubImportSummary,
  total: number,
  t: TFunction,
): string {
  return t(
    "skill.githubImportSummary",
    "Imported {{imported}} / {{total}}, awaiting review {{reviewRequired}}, skipped {{skipped}}, failed {{failed}}.",
  )
    .replace("{{imported}}", String(importedCount))
    .replace("{{total}}", String(total))
    .replace("{{reviewRequired}}", String(reviewRequired.length))
    .replace("{{skipped}}", String(skipped.length))
    .replace("{{failed}}", String(failed.length));
}
