import {
  DEFAULT_GITLAB_HOST,
  isConfiguredGitLabRepoHost,
  matchesGitLabTargetHost,
  type GitLabAuthConfig,
} from "@prompthub/shared/utils/gitlab-auth";
import { initDatabase } from "../database";
import {
  readGithubTokenSetting,
  readGitlabAuthSetting,
  readGitlabHostSetting,
} from "../settings/settings-readers";
import {
  fetchRemoteBytes,
  type FetchRemoteBytesOptions,
  type FetchRemoteTextOptions,
} from "./skill-installer-remote";

interface InstalledSkillRemoteSourceRow {
  source_url: string | null;
  content_url: string | null;
}

function parseHttpUrl(value: string | null | undefined): URL | null {
  if (!value || value.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeUrlPath(pathname: string): string {
  return pathname.replace(/\/+$/g, "");
}

function isUrlWithinSourceScope(target: URL, source: URL): boolean {
  if (target.origin !== source.origin) {
    return false;
  }
  const targetPath = normalizeUrlPath(target.pathname);
  const sourcePath = normalizeUrlPath(source.pathname);
  return targetPath === sourcePath || targetPath.startsWith(`${sourcePath}/`);
}

function isTrustedInstalledSkillRemoteUrl(
  targetUrl: string,
  rows: InstalledSkillRemoteSourceRow[],
): boolean {
  const target = parseHttpUrl(targetUrl);
  if (!target) {
    return false;
  }
  return rows.some((row) => {
    const contentUrl = parseHttpUrl(row.content_url);
    if (contentUrl?.href === target.href) {
      return true;
    }
    const sourceUrl = parseHttpUrl(row.source_url);
    if (!sourceUrl) {
      return false;
    }
    return isUrlWithinSourceScope(target, sourceUrl);
  });
}

function readInstalledSkillRemoteSources(
  db: { prepare?: (sql: string) => { all?: () => unknown[] } } | null,
): InstalledSkillRemoteSourceRow[] {
  if (!db || typeof db.prepare !== "function") {
    return [];
  }
  const statement = db.prepare(
    `SELECT source_url, content_url
     FROM skills
     WHERE (source_url IS NOT NULL AND source_url != '')
        OR (content_url IS NOT NULL AND content_url != '')`,
  );
  const rows = statement?.all?.();
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.filter(
    (row): row is InstalledSkillRemoteSourceRow =>
      typeof row === "object" &&
      row !== null &&
      ("source_url" in row || "content_url" in row),
  );
}

/** Package downloads share the credential owner used by catalog requests. */
export async function fetchSkillPackageBytes(
  url: string,
  fetchBytes: typeof fetchRemoteBytes = fetchRemoteBytes,
): Promise<Uint8Array> {
  const database = initDatabase();
  let githubToken: string | null = null;
  let gitlabAuth: GitLabAuthConfig | null = null;
  let configuredGitlabHost = "";
  if (database && typeof database.prepare === "function") {
    githubToken = readGithubTokenSetting(database);
    gitlabAuth = readGitlabAuthSetting(database);
    configuredGitlabHost = readGitlabHostSetting(database);
  }

  let effectiveUrl = url;
  const target = new URL(url);
  if (githubToken) {
    const archive = target.pathname.match(/^\/([^/]+)\/([^/]+)\/zip\/(.+)$/);
    if (
      target.protocol === "https:" &&
      target.hostname === "codeload.github.com" &&
      !target.port &&
      archive
    ) {
      // Authenticate at the API. Its signed redirect is fetched without the PAT.
      effectiveUrl = `https://api.github.com/repos/${archive[1]}/${archive[2]}/zipball/${archive[3]}`;
    }
  }

  const options: FetchRemoteBytesOptions = {};
  if (githubToken) {
    options.githubToken = githubToken;
  }
  if (gitlabAuth && matchesGitLabTargetHost(target, gitlabAuth.host)) {
    options.gitlabAuth = gitlabAuth;
  }
  const isCustomGitLabHost =
    configuredGitlabHost.length > 0 &&
    configuredGitlabHost !== DEFAULT_GITLAB_HOST &&
    isConfiguredGitLabRepoHost(target.host, configuredGitlabHost);
  if (isCustomGitLabHost) {
    options.gitlabHost = configuredGitlabHost;
    options.allowPrivateNetwork = true;
    if (target.protocol === "http:") {
      options.allowInsecurePrivateNetworkHttp = true;
    }
  }

  if (Object.keys(options).length === 0) {
    return fetchBytes(effectiveUrl);
  }
  return fetchBytes(effectiveUrl, 0, options);
}

/**
 * 汇总桌面端远程内容抓取所需的主机绑定认证、已配置自托管 GitLab 主机与受信任内网作用域选项，
 * 并隔离凭据与数据库读取失败以免互相干扰。
 *
 * @param url - 目标远程 URL
 * @param baseOptions - 调用方显式传入的附加抓取选项
 * @returns 组装完成的远程抓取选项对象
 * @throws {never} 读取失败时降级为无认证并返回安全默认选项，不主动抛出
 */
export function buildDesktopRemoteFetchOptions(
  url: string,
  baseOptions?: FetchRemoteTextOptions,
): FetchRemoteTextOptions {
  let githubToken: string | null = null;
  let gitlabAuth: GitLabAuthConfig | null = null;
  let configuredGitlabHost = "";
  let isInstalledSkillRemoteSource = false;
  try {
    const db = initDatabase();
    if (db && typeof db.prepare === "function") {
      try {
        isInstalledSkillRemoteSource = isTrustedInstalledSkillRemoteUrl(
          url,
          readInstalledSkillRemoteSources(db),
        );
      } catch (sourceError) {
        console.warn(
          "Unable to inspect installed skill remote sources, continuing with default network scope:",
          sourceError,
        );
      }
      try {
        githubToken = readGithubTokenSetting(db);
      } catch (tokenError) {
        console.warn(
          "Unable to load GitHub token setting, continuing unauthenticated:",
          tokenError,
        );
      }
      if (typeof readGitlabAuthSetting === "function") {
        try {
          gitlabAuth = readGitlabAuthSetting(db);
        } catch (gitlabError) {
          console.warn(
            "Unable to load GitLab auth setting, continuing without GitLab auth:",
            gitlabError,
          );
        }
      }
      if (typeof readGitlabHostSetting === "function") {
        try {
          configuredGitlabHost = readGitlabHostSetting(db);
        } catch {
          configuredGitlabHost = "";
        }
      }
    }
  } catch (initError) {
    console.warn(
      "Unable to load skill remote fetch settings, continuing unauthenticated:",
      initError,
    );
  }

  const fetchOptions: FetchRemoteTextOptions = {
    ...(baseOptions ?? {}),
    githubToken,
  };
  if (isInstalledSkillRemoteSource) {
    fetchOptions.allowPrivateNetwork = true;
    fetchOptions.allowInsecurePrivateNetworkHttp = true;
  }
  if (gitlabAuth) {
    fetchOptions.gitlabAuth = gitlabAuth;
  }
  if (
    configuredGitlabHost.length > 0 &&
    configuredGitlabHost !== DEFAULT_GITLAB_HOST
  ) {
    try {
      const targetUrl = new URL(url);
      if (isConfiguredGitLabRepoHost(targetUrl.host, configuredGitlabHost)) {
        fetchOptions.gitlabHost = configuredGitlabHost;
        fetchOptions.allowPrivateNetwork = true;
        if (targetUrl.protocol === "http:") {
          fetchOptions.allowInsecurePrivateNetworkHttp = true;
        }
      }
    } catch {
      // Ignore malformed URL here; fetchRemoteText/Bytes will validate and reject it.
    }
  }
  return fetchOptions;
}
