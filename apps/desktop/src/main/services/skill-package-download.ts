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
} from "./skill-installer-remote";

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
