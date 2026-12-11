import { materializeRemoteGitRepository } from "../../skills/git-materialize";
import { collectSkillDirsFromRepo } from "../../skills/directory-discovery";
import { cleanupSkillAcquisitionDirectory } from "../../skills/acquisition-cleanup";
import { isExternalSkillRepoPath } from "../../skill-local-repo-ownership";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import {
  DEFAULT_GITLAB_HOST,
  isConfiguredGitLabRepoHost,
  normalizeGitLabHost,
} from "@prompthub/shared/utils/gitlab-auth";
import {
  fetchRemoteBytes,
  fetchRemoteText,
  isPrivateAddress,
  resolvePublicAddress,
  type FetchRemoteTextOptions,
} from "../../skills/remote-fetch";
import {
  readSkillNetworkSettings,
  skillFetchOptions,
  skillGitEnvironment,
} from "../../skills/network-settings";
import {
  resolveSkillGitSource,
  resolveSelectedSkillDirectory,
  type SkillSourceInstallOptions,
} from "../../skills/git-source";
import { cloneSkillRepository } from "../../skills/git-transport";
import { replaceSkillDestination } from "../../skills/destination";
import fs from "fs/promises";
import path from "path";

import type { SkillDB } from "@prompthub/db";
import type { ScannedSkill, SkillManifest } from "@prompthub/shared/types";
import {
  computeSkillPackageFingerprintV1Sync,
  SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
} from "@prompthub/shared/utils/skill-source-update";
import { getOperationsDir } from "../../runtime-paths";
import {
  parseSkillMd,
  sanitizeProtocolType,
  sanitizeString,
  sanitizeStringList,
  sanitizeTags,
  validateSkillName,
} from "./parse";
import {
  computeRepoDirectoryFingerprintByPath,
  fileExists,
  loadSkillPackageIgnoreMatcher,
  validateRepoPackageInventory,
} from "./paths";

export type FetchLike = typeof fetch;

/**
 * 判断目标 URL 是否精确命中用户显式配置的非默认自托管 GitLab 实例。
 *
 * @param targetUrl - 已解析的目标 URL
 * @param configuredGitlabHost - 规范化后的自托管 `gitlabHost`
 * @returns 命中自定义自托管 GitLab 主机时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isConfiguredCustomGitLabUrl(
  targetUrl: URL,
  configuredGitlabHost: string,
): boolean {
  if (
    configuredGitlabHost.length === 0 ||
    configuredGitlabHost === DEFAULT_GITLAB_HOST
  ) {
    return false;
  }
  return targetUrl.host.toLowerCase() === configuredGitlabHost;
}

/**
 * 为 CLI 远程拉取构造有界网络选项：仅当目标精确命中用户显式配置的自托管 `gitlabHost` 时，
 * 沿用与 Desktop 一致的私有网络/内网 HTTP 放行策略。
 *
 * @param targetUrl - 目标 URL
 * @param settings - 当前持久化设置记录
 * @returns 远程抓取选项
 * @throws {never} 本函数不主动抛出异常
 */
function buildCliScopedFetchOptions(
  targetUrl: URL,
  settings: Record<string, unknown>,
): FetchRemoteTextOptions {
  const fetchOptions = skillFetchOptions(settings);
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  if (isConfiguredCustomGitLabUrl(targetUrl, configuredGitlabHost)) {
    fetchOptions.allowPrivateNetwork = true;
    if (targetUrl.protocol === "http:") {
      fetchOptions.allowInsecurePrivateNetworkHttp = true;
    }
  }
  return fetchOptions;
}

/**
 * 校验 CLI Git 克隆目标 URL：允许 HTTPS、SSH，以及精确命中已配置自托管 `gitlabHost` 且解析到内网地址的 HTTP。
 *
 * @param normalizedUrl - 规范化后的克隆 URL
 * @param configuredGitlabHost - 规范化后的自托管 `gitlabHost`
 * @returns 校验通过时正常返回
 * @throws {Error} 协议或主机超出允许边界时抛出错误
 */
async function validateCliGitCloneUrl(
  normalizedUrl: string,
  configuredGitlabHost: string,
): Promise<void> {
  const parsedRepo = parseGitRepo(normalizedUrl);
  if (parsedRepo?.protocol === "ssh") {
    return;
  }
  const parsedUrl = new URL(normalizedUrl);
  if (parsedUrl.protocol === "https:") {
    return;
  }
  if (
    parsedUrl.protocol === "http:" &&
    isConfiguredCustomGitLabUrl(parsedUrl, configuredGitlabHost)
  ) {
    const resolvedAddress = await resolvePublicAddress(parsedUrl.hostname, {
      allowPrivateNetwork: true,
    });
    if (isPrivateAddress(resolvedAddress.address)) {
      return;
    }
  }
  throw new Error(
    "Only HTTPS, configured private-network GitLab HTTP, or git@<host> SSH clone URLs are allowed",
  );
}

export async function fetchRemoteContent(
  sourceUrl: string,
  fetchImpl?: FetchLike,
): Promise<string> {
  const parsedUrl = new URL(sourceUrl);
  const settings = readSkillNetworkSettings();
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  const allowCustomGitlabHttp =
    parsedUrl.protocol === "http:" &&
    isConfiguredCustomGitLabUrl(parsedUrl, configuredGitlabHost);
  if (parsedUrl.protocol !== "https:" && !allowCustomGitlabHttp) {
    throw new Error("Only HTTPS skill URLs are supported");
  }

  if (!fetchImpl) {
    return fetchRemoteText(
      sourceUrl,
      0,
      buildCliScopedFetchOptions(parsedUrl, settings),
    );
  }
  const response = await fetchImpl(sourceUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch remote skill: ${response.status} ${response.statusText}`,
    );
  }

  return response.text();
}

export async function gitClone(
  url: string,
  destination: string,
  branch?: string,
  directory?: string,
): Promise<void> {
  const settings = readSkillNetworkSettings();
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  const parsedRepo = parseGitRepo(url);
  let isGitLabTarget = false;
  if (parsedRepo) {
    isGitLabTarget = isConfiguredGitLabRepoHost(
      parsedRepo.host,
      settings.gitlabHost,
    );
  }
  await cloneSkillRepository(
    url,
    destination,
    branch,
    directory,
    (normalizedUrl) =>
      validateCliGitCloneUrl(normalizedUrl, configuredGitlabHost),
    skillGitEnvironment(url, settings),
    { isGitLabTarget },
  );
}

async function fetchConfiguredArchive(source: string): Promise<Uint8Array> {
  const settings = readSkillNetworkSettings();
  const url = new URL(source);
  // GitHub's authenticated archive endpoint redirects without forwarding the PAT.
  let archive: RegExpMatchArray | null = null;
  if (url.hostname === "codeload.github.com") {
    archive = url.pathname.match(/^\/([^/]+)\/([^/]+)\/zip\/(.+)$/);
  }
  let target = source;
  if (archive && settings.githubToken) {
    target = `https://api.github.com/repos/${archive[1]}/${archive[2]}/zipball/${archive[3]}`;
  }
  const targetUrl = new URL(target);
  return fetchRemoteBytes(
    target,
    0,
    buildCliScopedFetchOptions(targetUrl, settings),
  );
}

export async function readManifest(skillDir: string): Promise<SkillManifest> {
  const manifestPath = path.join(skillDir, "manifest.json");
  try {
    const manifestStat = await fs.lstat(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new Error(
        `Refusing to read symlinked or non-regular manifest.json: ${manifestPath}`,
      );
    }
    const content = await fs.readFile(manifestPath, "utf-8");
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return {
      name: sanitizeString(parsed.name),
      description: sanitizeString(parsed.description),
      version: sanitizeString(parsed.version),
      author: sanitizeString(parsed.author),
      tags: sanitizeTags(parsed.tags, undefined),
      instructions: sanitizeString(parsed.instructions),
    };
  } catch (error) {
    let errorCode: string | undefined;
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
    ) {
      errorCode = error.code;
    }
    if (errorCode === "ENOENT") {
      return {};
    }
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    throw new Error(`Failed to parse manifest.json in ${skillDir}: ${detail}`);
  }
}

function createSkillRepoCopyFilter(
  sourceDir: string,
  shouldIgnore: (relativePath: string) => boolean,
) {
  return async (sourcePath: string): Promise<boolean> => {
    try {
      const stat = await fs.lstat(sourcePath);
      const relativePath = path.relative(sourceDir, sourcePath);
      return (
        !stat.isSymbolicLink() && (!relativePath || !shouldIgnore(relativePath))
      );
    } catch {
      return false;
    }
  };
}

async function pathEntryExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function replaceSkillRepo(
  sourceDir: string,
  destinationDir: string,
  shouldIgnore: (relativePath: string) => boolean,
): Promise<void> {
  await replaceSkillDestination(destinationDir, (stagingDir) =>
    fs.cp(sourceDir, stagingDir, {
      recursive: true,
      filter: createSkillRepoCopyFilter(sourceDir, shouldIgnore),
    }),
  );
}

export async function linkRepoToTarget(
  sourceDir: string,
  destinationDir: string,
): Promise<void> {
  await replaceSkillDestination(destinationDir, (stagingDir) =>
    fs.symlink(sourceDir, stagingDir, "dir"),
  );
}

export async function copyRepoToPlatform(
  sourceDir: string,
  destinationDir: string,
  options: { policyChecked?: boolean } = {},
): Promise<void> {
  if (!options.policyChecked) {
    await validateRepoPackageInventory(sourceDir);
  }
  const shouldIgnore = await loadSkillPackageIgnoreMatcher(sourceDir);
  await replaceSkillRepo(sourceDir, destinationDir, shouldIgnore);
}

export function buildCliFingerprintFields(
  directoryFingerprint: string,
  options?: { bindSource?: boolean },
) {
  return {
    directory_fingerprint: directoryFingerprint,
    fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    ...(options?.bindSource
      ? {
          installed_directory_fingerprint: directoryFingerprint,
          source_last_checked_at: Date.now(),
          source_last_error: null,
          source_binding_state: "bound" as const,
        }
      : {}),
  };
}

export async function installFromSkillContent(
  skillContent: string,
  skillDb: SkillDB,
  options?: {
    name?: string;
    sourceUrl?: string;
    sourceBranch?: string;
    sourceDirectory?: string;
    repoSourceDir?: string;
  },
): Promise<string> {
  const parsed = parseSkillMd(skillContent);
  const manifest = options?.repoSourceDir
    ? await readManifest(options.repoSourceDir)
    : {};
  const fallbackName = options?.repoSourceDir
    ? path.basename(options.repoSourceDir)
    : undefined;
  const skillName =
    sanitizeString(options?.name) ||
    sanitizeString(parsed?.frontmatter.name) ||
    sanitizeString(manifest.name) ||
    fallbackName;

  if (!skillName) {
    throw new Error(
      "Skill name is required; pass --name or add SKILL.md frontmatter",
    );
  }

  const normalizedName = validateSkillName(skillName);
  await fs.mkdir(getOperationsDir(), { recursive: true });
  // External local imports remain copies, not linked packages. Owned Git stages
  // can go directly to storage without another intermediate directory copy.
  const copySource =
    options?.repoSourceDir &&
    isExternalSkillRepoPath("pending-install", options.repoSourceDir);
  const stagingRoot =
    options?.repoSourceDir && !copySource
      ? undefined
      : await fs.mkdtemp(path.join(getOperationsDir(), "skill-import-"));
  const localRepoPath = stagingRoot
    ? path.join(stagingRoot, "files")
    : options!.repoSourceDir!;
  try {
    if (options?.repoSourceDir) {
      await validateRepoPackageInventory(options.repoSourceDir);
      if (copySource) {
        const ignore = await loadSkillPackageIgnoreMatcher(
          options.repoSourceDir,
        );
        await fs.cp(options.repoSourceDir, localRepoPath, {
          recursive: true,
          filter: createSkillRepoCopyFilter(options.repoSourceDir, ignore),
        });
      }
    } else {
      await fs.mkdir(localRepoPath);
      await fs.writeFile(
        path.join(localRepoPath, "SKILL.md"),
        skillContent,
        "utf8",
      );
    }
    const directoryFingerprint =
      await computeRepoDirectoryFingerprintByPath(localRepoPath);

    return skillDb.create({
      name: normalizedName,
      description:
        sanitizeString(
          parsed?.frontmatter.description,
          sanitizeString(
            manifest.description,
            `Installed from ${options?.sourceUrl ?? "local source"}`,
          ),
        ) || `Installed from ${options?.sourceUrl ?? "local source"}`,
      instructions: skillContent,
      content: skillContent,
      protocol_type: "skill",
      version:
        sanitizeString(
          parsed?.frontmatter.version,
          sanitizeString(manifest.version, "1.0.0"),
        ) || "1.0.0",
      author:
        sanitizeString(
          parsed?.frontmatter.author,
          sanitizeString(manifest.author, "Local"),
        ) || "Local",
      tags: [],
      original_tags: sanitizeTags(parsed?.frontmatter.tags, manifest.tags),
      is_favorite: false,
      source_url: options?.sourceUrl,
      source_branch: options?.sourceBranch,
      source_directory: options?.sourceDirectory,
      local_repo_path: localRepoPath,
      ...buildCliFingerprintFields(directoryFingerprint, {
        bindSource: Boolean(options?.sourceUrl),
      }),
    }).id;
  } finally {
    if (stagingRoot) await cleanupSkillAcquisitionDirectory(stagingRoot);
  }
}

export async function withSelectedGitSkill<T>(
  sourceUrl: string,
  options: SkillSourceInstallOptions,
  gitCloneImpl: typeof gitClone,
  read: (
    directory: string,
    source: NonNullable<ReturnType<typeof resolveSkillGitSource>>,
  ) => Promise<T>,
  fetchArchive: (url: string) => Promise<Uint8Array> = fetchConfiguredArchive,
): Promise<T> {
  const source = resolveSkillGitSource(sourceUrl, options);
  if (!source) throw new Error("Invalid Git repository source");
  await fs.mkdir(getOperationsDir(), { recursive: true });
  const stagingRoot = await fs.mkdtemp(
    path.join(getOperationsDir(), "skill-git-"),
  );
  try {
    const repo = parseGitRepo(source.cloneUrl);
    if (!repo) throw new Error("Invalid Git repository source");
    let configuredGitlabHost = "";
    try {
      configuredGitlabHost = normalizeGitLabHost(
        readSkillNetworkSettings().gitlabHost,
      );
    } catch {
      configuredGitlabHost = "";
    }
    const isCustomHttpGitLab =
      configuredGitlabHost.length > 0 &&
      configuredGitlabHost !== DEFAULT_GITLAB_HOST &&
      repo.protocol === "http" &&
      repo.host.toLowerCase() === configuredGitlabHost;
    let gitlabHostOption: string | undefined;
    if (configuredGitlabHost.length > 0) {
      gitlabHostOption = configuredGitlabHost;
    }
    const checkoutDir = await materializeRemoteGitRepository(
      repo,
      source.branch,
      stagingRoot,
      fetchArchive,
      source.directory,
      gitCloneImpl,
      {
        gitlabHost: gitlabHostOption,
        allowInsecureHttpArchive: isCustomHttpGitLab,
      },
    );
    const skillDir = source.directory
      ? await resolveSelectedSkillDirectory(checkoutDir, source.directory)
      : await resolveSingleSkillDirFromRepo(checkoutDir);
    const directory =
      path
        .relative(await fs.realpath(checkoutDir), await fs.realpath(skillDir))
        .split(path.sep)
        .join("/") || ".";
    // Keep the owned staging prefix after realpath containment validation; a
    // data-directory alias must not turn our checkout into an external import.
    return await read(path.join(checkoutDir, directory), {
      ...source,
      directory,
    });
  } finally {
    await cleanupSkillAcquisitionDirectory(stagingRoot);
  }
}

export async function installFromGithub(
  sourceUrl: string,
  skillDb: SkillDB,
  gitCloneImpl: typeof gitClone,
  options: SkillSourceInstallOptions = {},
  fetchArchive?: (url: string) => Promise<Uint8Array>,
): Promise<string> {
  return withSelectedGitSkill(
    sourceUrl,
    options,
    gitCloneImpl,
    async (skillDir, source) => {
      const content = await fs.readFile(
        path.join(skillDir, "SKILL.md"),
        "utf8",
      );
      return installFromSkillContent(content, skillDb, {
        name: options.name,
        sourceUrl,
        sourceBranch: source.branch,
        sourceDirectory: source.directory,
        repoSourceDir: skillDir,
      });
    },
    fetchArchive,
  );
}

export async function importFromJson(
  jsonContent: string,
  skillDb: SkillDB,
): Promise<string> {
  const parsed = JSON.parse(jsonContent) as Record<string, unknown>;
  const skillName = sanitizeString(parsed.name)?.trim();
  if (!skillName) {
    throw new Error("Invalid skill JSON: missing name");
  }
  const instructions = sanitizeString(parsed.instructions);

  return skillDb.create({
    name: skillName,
    description: sanitizeString(parsed.description),
    version: sanitizeString(parsed.version),
    author: sanitizeString(parsed.author),
    instructions,
    content: instructions,
    protocol_type: sanitizeProtocolType(parsed.protocol_type),
    tags: sanitizeTags(parsed.tags, ["imported"]),
    is_favorite: false,
    icon_url: sanitizeString(parsed.icon_url),
    icon_emoji: sanitizeString(parsed.icon_emoji),
    icon_background: sanitizeString(parsed.icon_background),
    prerequisites: sanitizeStringList(parsed.prerequisites),
    compatibility: sanitizeStringList(parsed.compatibility),
    source_url: sanitizeString(parsed.source_url),
  }).id;
}

export async function collectSkillDirs(scanPath: string): Promise<string[]> {
  if (!(await fileExists(scanPath))) {
    return [];
  }

  const entries = await fs.readdir(scanPath, { withFileTypes: true });
  const skillDirs: string[] = [];
  const baseDirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => path.join(scanPath, entry.name));

  for (const baseDir of baseDirs) {
    if (await fileExists(path.join(baseDir, "SKILL.md"))) {
      skillDirs.push(baseDir);
      continue;
    }

    try {
      const nestedEntries = await fs.readdir(baseDir, { withFileTypes: true });
      for (const nestedEntry of nestedEntries) {
        if (!nestedEntry.isDirectory() || nestedEntry.name.startsWith(".")) {
          continue;
        }

        const nestedDir = path.join(baseDir, nestedEntry.name);
        if (await fileExists(path.join(nestedDir, "SKILL.md"))) {
          skillDirs.push(nestedDir);
        }
      }
    } catch {
      // Ignore unreadable nested directories during scan preview.
    }
  }

  return skillDirs;
}

export async function resolveSingleSkillDirFromRepo(
  repoRoot: string,
): Promise<string> {
  const skillDirs = await collectSkillDirsFromRepo(repoRoot);
  if (skillDirs.length === 1) {
    return skillDirs[0];
  }
  if (skillDirs.length === 0) {
    throw new Error(`SKILL.md not found in repository: ${repoRoot}`);
  }

  throw new Error(
    `Multiple skill directories found in repository: ${repoRoot}. Install a specific skill directory instead of the repo root.`,
  );
}

export function markNameConflicts(
  results: ScannedSkill[],
  skillDb?: SkillDB,
): void {
  const counts = new Map<string, number>();
  for (const result of results) {
    const key = result.name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (const result of results) {
    if ((counts.get(result.name.toLowerCase()) ?? 0) > 1) {
      result.nameConflict = true;
      continue;
    }

    if (skillDb?.getByName(result.name)) {
      result.nameConflict = true;
    }
  }
}
