import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import {
  DEFAULT_GITLAB_HOST,
  isConfiguredGitLabRepoHost,
} from "@prompthub/shared/utils/gitlab-auth";
import { getSkillPackageReadErrorCode } from "@prompthub/shared/utils/skill-package-read-error";
import {
  sanitizeSkillPackageDiagnostic,
  sanitizeSkillPackageSourceUrl,
} from "./package-operation";
import { extractSkillZipArchive } from "./archive";
import {
  cloneSkillRepository,
  GitExecutableUnavailableError,
} from "./git-transport";
import { SkillPackageTransportError } from "./transport-error";
import { validateSkillGitDirectory } from "./git-source";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";
type FetchArchive = (url: string) => Promise<Uint8Array>;

// Only owned disposable checkouts are modified. Unlink rather than dereference
// so direct publication retains the former copy filter without copying bytes.
async function removeCheckoutSymlinks(root: string): Promise<void> {
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (shouldIgnoreSkillDirectoryEntry(path.relative(root, target)))
        continue;
      if (entry.isSymbolicLink()) await fs.unlink(target);
      else if (entry.isDirectory()) pending.push(target);
    }
  }
}
/** 归档 URL 构造与回退的可选上下文（用于识别自托管 GitLab 实例）。 */
export interface GitArchiveMaterializeOptions {
  /** 用户配置的自托管 GitLab `host[:port]`，用于识别 `/-/archive/` 归档路径。 */
  gitlabHost?: string;
  /** 仅限已配置自托管内网 GitLab HTTP 实例启用 HTTP 归档回退。 */
  allowInsecureHttpArchive?: boolean;
}

/**
 * 为远程 Git 仓库构造 HTTP(S) 归档下载 URL：
 * GitHub 使用 `codeload.github.com`，`gitlab.com` 及已配置自托管 GitLab 使用 `/-/archive/<ref>/<repo>-<ref>.zip`，
 * 其他 HTTPS Git 服务使用通用 `/archive/<ref>.zip`。
 *
 * @param repo - 已解析的 Git 仓库结构
 * @param branch - 可选分支名（为空时使用 `HEAD`）
 * @param options - 可选自托管 GitLab 识别参数
 * @returns 归档下载 URL；SSH 或不被允许的协议返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function buildGitArchiveUrl(
  repo: NonNullable<ReturnType<typeof parseGitRepo>>,
  branch?: string,
  options?: GitArchiveMaterializeOptions,
): string | null {
  const isGitLabRepo = isConfiguredGitLabRepoHost(
    repo.host,
    options?.gitlabHost,
  );
  const isAllowedHttpGitLab =
    repo.protocol === "http" &&
    options?.allowInsecureHttpArchive === true &&
    isGitLabRepo &&
    repo.host.toLowerCase() !== DEFAULT_GITLAB_HOST;
  if (repo.protocol !== "https" && !isAllowedHttpGitLab) {
    return null;
  }
  const repositoryUrl = sanitizeSkillPackageSourceUrl(repo.repositoryUrl)
    .replace(/\.git\/?$/iu, "")
    .replace(/\/$/u, "");
  const ref = encodeURIComponent(branch?.trim() || "HEAD");
  if (repo.host === "github.com") {
    return `https://codeload.github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/zip/${ref}`;
  }
  if (isGitLabRepo) {
    const archiveName = `${encodeURIComponent(repo.repo)}-${ref}.zip`;
    return `${repositoryUrl}/-/archive/${ref}/${archiveName}`;
  }
  return `${repositoryUrl}/archive/${ref}.zip`;
}

async function resolveArchiveCheckoutRoot(extractDir: string): Promise<string> {
  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0]?.isDirectory()) {
    throw new Error("Git archive must contain one repository root directory");
  }
  return path.join(extractDir, entries[0].name);
}

function dualTransportError(gitError: unknown, httpError: unknown) {
  const gitDiagnostic = sanitizeSkillPackageDiagnostic(gitError);
  const httpDiagnostic = sanitizeSkillPackageDiagnostic(httpError);
  const httpCode = getSkillPackageReadErrorCode(httpError);
  const gitCode = getSkillPackageReadErrorCode(gitError);
  let code = httpCode;
  if (
    (httpCode === "network-timeout" || httpCode === "network-unavailable") &&
    gitCode === "proxy-unavailable"
  ) {
    code = gitCode;
  } else if (
    gitCode === "gitlab-authentication" &&
    httpCode !== "github-authentication" &&
    httpCode !== "gitlab-authentication"
  ) {
    code = gitCode;
  }
  return new SkillPackageTransportError(
    "git-http-fallback-failed",
    `SKILL_PACKAGE_READ:${code}; HTTP archive fallback failed: ${httpDiagnostic}; Git transport failed: ${gitDiagnostic}`,
  );
}

export async function materializeRemoteGitRepository(
  repo: NonNullable<ReturnType<typeof parseGitRepo>>,
  branch: string | undefined,
  tempRoot: string,
  fetchArchive: FetchArchive,
  requestedDirectory?: string,
  clone: typeof cloneSkillRepository = cloneSkillRepository,
  options?: GitArchiveMaterializeOptions,
): Promise<string> {
  if (requestedDirectory !== undefined)
    validateSkillGitDirectory(requestedDirectory);
  const cloneDir = path.join(tempRoot, "checkout");
  try {
    await clone(repo.cloneUrl, cloneDir, branch, requestedDirectory);
  } catch (gitError) {
    const archiveUrl = buildGitArchiveUrl(repo, branch, options);
    if (!archiveUrl) {
      if (gitError instanceof GitExecutableUnavailableError) {
        throw new SkillPackageTransportError(
          "git-unavailable",
          gitError.message,
        );
      }
      throw gitError;
    }

    let archiveBytes: Uint8Array;
    try {
      archiveBytes = await fetchArchive(archiveUrl);
    } catch (httpError) {
      throw dualTransportError(gitError, httpError);
    }
    const extractDir = path.join(tempRoot, "http-archive");
    await extractSkillZipArchive(
      archiveBytes,
      extractDir,
      requestedDirectory === undefined
        ? undefined
        : {
            repositoryDirectory:
              requestedDirectory === "." ? "" : requestedDirectory,
          },
    );
    return resolveArchiveCheckoutRoot(extractDir);
  }
  await removeCheckoutSymlinks(cloneDir);
  return cloneDir;
}
