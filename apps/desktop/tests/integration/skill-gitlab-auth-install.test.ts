/** @vitest-environment node */
import {
  createSkillTestRuntime,
  skillApi,
  type SkillTestRuntime,
} from "./helpers/skill-runtime";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { CoreSettingsStore } from "@prompthub/core/settings-store";
import { initDatabase } from "../../src/main/database";
import { SkillInstaller } from "../../src/main/services/skill-installer";
import * as git from "../../src/main/services/skill-installer-utils";
import { buildSkillPackageOperationSource } from "../../src/renderer/services/skill-package-operation";

const FIXTURE_TIMEOUT_MS = 30_000;
const FIXTURE_OUTPUT_BYTES = 2 * 1024 * 1024;
const NESTED_NAMESPACE = "eCore-ai/Skills/private-gitlab-skill";
const TWO_SEGMENT_NAMESPACE = "platform-team/private-two-seg";
const SKILL_CONTENT =
  "---\nname: gitlab-writer\ndescription: Private GitLab fixture\n---\n# GitLab Writer\n";

let runtime: SkillTestRuntime;
let server: http.Server | undefined;
const children = new Set<ChildProcess>();

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: FIXTURE_TIMEOUT_MS,
    maxBuffer: FIXTURE_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function seedGitRepo(repoPath: string): Promise<void> {
  await fs.mkdir(path.join(repoPath, "docs"), { recursive: true });
  runGit(repoPath, "init", "--initial-branch=main");
  runGit(repoPath, "config", "user.name", "Fixture");
  runGit(repoPath, "config", "user.email", "fixture@example.invalid");
  runGit(
    repoPath,
    "config",
    "core.hooksPath",
    path.join(runtime.root, "no-hooks"),
  );
  runGit(repoPath, "config", "uploadpack.allowFilter", "true");
  await fs.writeFile(path.join(repoPath, "SKILL.md"), SKILL_CONTENT, "utf8");
  await fs.writeFile(
    path.join(repoPath, "docs", "guide.md"),
    "# Private Guide\n",
    "utf8",
  );
  runGit(repoPath, "add", ".");
  runGit(repoPath, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
}

async function startAuthenticatedGitLabHttpServer(
  expectedUsername: string,
  expectedToken: string,
): Promise<{ host: string; baseUrl: string }> {
  const expectedAuthHeader = `Basic ${Buffer.from(
    `${expectedUsername}:${expectedToken}`,
    "utf8",
  ).toString("base64")}`;

  server = http.createServer((request, response) => {
    if (request.headers.authorization !== expectedAuthHeader) {
      response.writeHead(401, {
        "WWW-Authenticate": 'Basic realm="GitLab"',
        "Content-Type": "text/plain",
      });
      response.end("HTTP Basic: Access denied");
      return;
    }

    const url = new URL(request.url || "/", "http://fixture");
    const child = execFile(
      "git",
      ["http-backend"],
      {
        timeout: FIXTURE_TIMEOUT_MS,
        maxBuffer: FIXTURE_OUTPUT_BYTES,
        encoding: "buffer",
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: path.join(runtime.root, "gitlab-auth"),
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers["content-type"] || "",
        },
      },
      (error, output) => {
        if (error) {
          response.writeHead(500);
          response.end("Git fixture failed");
          return;
        }
        const split = output.indexOf("\r\n\r\n");
        for (const header of output
          .subarray(0, split)
          .toString()
          .split("\r\n")) {
          const colon = header.indexOf(":");
          const name = header.slice(0, colon);
          const value = header.slice(colon + 1).trim();
          if (name.toLowerCase() === "status") {
            response.statusCode = Number(value.split(" ")[0]);
          } else {
            response.setHeader(name, value);
          }
        }
        response.end(output.subarray(split + 4));
      },
    );
    children.add(child);
    child.once("close", () => children.delete(child));
    request.pipe(child.stdin!);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing ephemeral GitLab server port");
  }
  const host = `127.0.0.1:${address.port}`;
  return { host, baseUrl: `http://${host}` };
}

beforeEach(async () => {
  runtime = await createSkillTestRuntime();
  for (const [key, value] of Object.entries({
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0",
  })) {
    vi.stubEnv(key, value);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children) {
    child.kill("SIGKILL");
  }
  await Promise.all([...children].map((child) => once(child, "close")));
  children.clear();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server!.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    server = undefined;
  }
  runtime?.dispose();
  vi.unstubAllEnvs();
});

it(
  "authenticates real smart-HTTP GitLab nested & two-segment repos via Basic header without leaking secrets, and classifies 401 cleanly",
  async () => {
    const nestedRepoDir = path.join(
      runtime.root,
      "gitlab-auth",
      NESTED_NAMESPACE,
    );
    const twoSegRepoDir = path.join(
      runtime.root,
      "gitlab-auth",
      TWO_SEGMENT_NAMESPACE,
    );
    await seedGitRepo(nestedRepoDir);
    await seedGitRepo(twoSegRepoDir);

    const secretToken = "glpat-real-smart-http-secret-999";
    const { host, baseUrl } = await startAuthenticatedGitLabHttpServer(
      "alice",
      secretToken,
    );
    const nestedUrl = `${baseUrl}/${NESTED_NAMESPACE}`;
    const twoSegUrl = `${baseUrl}/${TWO_SEGMENT_NAMESPACE}`;

    // Wrong token must fail with gitlab-authentication, create zero partial Skill, and leak zero plaintext secret.
    const wrongToken = "glpat-wrong-token-888";
    new CoreSettingsStore({
      database: initDatabase(),
      rootPath: runtime.profile,
    }).patchSettings({
      gitlabHost: host,
      gitlabUsername: "alice",
      gitlabToken: wrongToken,
    });

    await expect(
      skillApi.getRemoteGitPackageSnapshot({
        repoUrl: nestedUrl,
        branch: "main",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      return (
        /^SKILL_PACKAGE_READ:gitlab-authentication$/.test(message) &&
        !message.includes(wrongToken)
      );
    });
    expect(await skillApi.getAll()).toEqual([]);

    // Valid token persists across runtime.reopen() and unlocks ls-remote, scan (both nested & 2-segment), snapshot, and install.
    new CoreSettingsStore({
      database: initDatabase(),
      rootPath: runtime.profile,
    }).patchSettings({
      gitlabHost: `http://${host}`,
      gitlabUsername: "alice",
      gitlabToken: secretToken,
    });
    await runtime.reopen();

    expect(await git.gitListRemoteBranches(nestedUrl)).toEqual(["main"]);

    // Two-segment self-hosted GitLab repo must route via Git clone scan (NOT Gitea /api/v1/repos).
    const twoSegEntries = await skillApi.scanRemoteGithub(twoSegUrl, []);
    expect(twoSegEntries).toHaveLength(1);
    expect(twoSegEntries[0].content_url).toBeUndefined();

    const nestedEntries = await skillApi.scanRemoteGithub(nestedUrl, []);
    expect(nestedEntries).toHaveLength(1);
    const entry = nestedEntries[0];
    expect(entry.source_url).toBe(nestedUrl);

    const source = buildSkillPackageOperationSource(entry, SKILL_CONTENT);
    const snapshot = await skillApi.getRemoteGitPackageSnapshot({
      repoUrl: nestedUrl,
      branch: "main",
    });
    expect(snapshot.content).toBe(SKILL_CONTENT);

    const result = await skillApi.runPackageOperation({
      operation: "install",
      source,
      content: SKILL_CONTENT,
      registrySkill: entry,
      approvedPackageFingerprint: snapshot.directoryFingerprint,
    });
    expect(result.status, JSON.stringify(result)).toBe("completed");
    expect(JSON.stringify(result)).not.toContain(secretToken);
    if (result.status !== "completed" || !result.skill.local_repo_path) {
      throw new Error("Expected installed GitLab skill");
    }

    // Managed skill package must never persist .git/config or credentials.
    const gitConfigExists = await fs
      .access(path.join(result.skill.local_repo_path, ".git", "config"))
      .then(() => true)
      .catch(() => false);
    expect(gitConfigExists).toBe(false);

    await runtime.reopen();
    const reopened = await skillApi.get(result.skill.id);
    expect(reopened?.source_url).toBe(nestedUrl);
    expect(reopened?.source_url).not.toContain(secretToken);
  },
  FIXTURE_TIMEOUT_MS,
);

it("falls back to authenticated GitLab HTTPS archive on gitlab.com and custom gitlabHost without leaking token to GitHub", async () => {
  const gitlabSecret = "glpat-https-archive-secret-777";
  new CoreSettingsStore({
    database: initDatabase(),
    rootPath: runtime.profile,
  }).patchSettings({
    gitlabToken: gitlabSecret,
  });
  await runtime.reopen();

  vi.spyOn(git, "gitClone").mockRejectedValue(
    new Error("GIT_EXECUTABLE_UNAVAILABLE: Git is not installed"),
  );
  const fetchSpy = vi
    .spyOn(SkillInstaller, "fetchRemoteBytes")
    .mockRejectedValueOnce(new Error("GitLab HTTP 403 fetching remote content"))
    .mockResolvedValueOnce(
      zipSync({
        "private-skills-release-v1/skills/writer/SKILL.md":
          strToU8(SKILL_CONTENT),
      }),
    );

  const source = {
    repoUrl: "https://gitlab.com/org/sub/private-skills",
    branch: "release/v1",
    directory: "skills/writer",
  };
  await expect(skillApi.getRemoteGitPackageSnapshot(source)).rejects.toThrow(
    /^SKILL_PACKAGE_READ:gitlab-authentication$/,
  );
  expect(await skillApi.getAll()).toEqual([]);

  const snapshot = await skillApi.getRemoteGitPackageSnapshot(source);
  expect(snapshot.content).toBe(SKILL_CONTENT);
  expect(fetchSpy).toHaveBeenLastCalledWith(
    "https://gitlab.com/org/sub/private-skills/-/archive/release%2Fv1/private-skills-release%2Fv1.zip",
    0,
    {
      gitlabAuth: {
        host: "gitlab.com",
        username: "oauth2",
        token: gitlabSecret,
        isCustomHost: false,
      },
    },
  );

  // GitHub requests must NOT receive gitlabAuth.
  fetchSpy.mockResolvedValueOnce(
    zipSync({ "repo-main/SKILL.md": strToU8(SKILL_CONTENT) }),
  );
  await skillApi.getRemoteGitPackageSnapshot({
    repoUrl: "https://github.com/acme/public-skills",
    branch: "main",
  });
  const githubCallOptions = fetchSpy.mock.calls.at(-1)?.[2];
  expect(githubCallOptions).toBeUndefined();
});

it("installs a direct HTTPS SKILL.md URL via SkillInstaller.installFromSource without losing this binding", async () => {
  const token = "glpat-direct-skill-md-secret-321";
  const rawSkillUrl = "https://gitlab.com/org/team/repo/-/raw/main/SKILL.md";

  const database = initDatabase();
  new CoreSettingsStore({
    database,
    rootPath: runtime.profile,
  }).patchSettings({
    gitlabToken: token,
  });
  await runtime.reopen();

  const remoteModule = await import("../../src/main/services/skill-installer-remote");
  const fetchTextSpy = vi
    .spyOn(remoteModule, "fetchRemoteText")
    .mockResolvedValueOnce(SKILL_CONTENT);

  const { SkillDB } = await import("../../src/main/database/skill");
  const skillDb = new SkillDB(initDatabase());
  const installedId = await SkillInstaller.installFromSource(
    rawSkillUrl,
    skillDb,
  );
  expect(fetchTextSpy).toHaveBeenCalledWith(
    rawSkillUrl,
    0,
    expect.objectContaining({
      gitlabAuth: {
        host: "gitlab.com",
        username: "oauth2",
        token,
        isCustomHost: false,
      },
    }),
  );
  const allSkills = await skillApi.getAll();
  expect(allSkills).toHaveLength(1);
  expect(allSkills[0]?.id).toBe(installedId);
  expect(allSkills[0]?.name).toBe("gitlab-writer");
  expect(allSkills[0]?.source_url).toBe(rawSkillUrl);
});

it("does not grant allowPrivateNetwork to gitlab.com when a custom self-hosted gitlabHost is configured", async () => {
  const database = initDatabase();
  new CoreSettingsStore({
    database,
    rootPath: runtime.profile,
  }).patchSettings({
    gitlabHost: "git.example.test",
    gitlabToken: "glpat-self-hosted-only",
  });
  await runtime.reopen();

  const {
    buildDesktopRemoteFetchOptions,
    fetchSkillPackageBytes,
  } = await import("../../src/main/services/skill-package-download");

  const capturedCalls: Array<{ url: string; options: unknown }> = [];
  await fetchSkillPackageBytes(
    "https://gitlab.com/org/repo/-/archive/main/repo-main.zip",
    async (url, _redirects, options) => {
      capturedCalls.push({ url, options });
      return new Uint8Array([1, 2, 3]);
    },
  );
  expect(capturedCalls[0]?.options).toBeUndefined();

  const directGitlabComOptions = buildDesktopRemoteFetchOptions(
    "https://gitlab.com/org/repo/-/raw/main/SKILL.md",
  );
  expect(directGitlabComOptions.allowPrivateNetwork).not.toBe(true);
  expect(directGitlabComOptions.allowInsecurePrivateNetworkHttp).not.toBe(true);
  expect(directGitlabComOptions.gitlabHost).toBeUndefined();

  // Matching configured custom host DOES receive private-network privilege and gitlabHost.
  const directCustomOptions = buildDesktopRemoteFetchOptions(
    "https://git.example.test/org/repo/-/raw/main/SKILL.md",
  );
  expect(directCustomOptions.allowPrivateNetwork).toBe(true);
  expect(directCustomOptions.gitlabHost).toBe("git.example.test");

  // Persisted control-character-only gitlabHost in SQLite must fail closed (never rebind token to gitlab.com).
  const { readGitlabAuthSetting } = await import(
    "../../src/main/settings/settings-readers"
  );
  for (const poisonedHost of ["\r\n", "\u0000", " \n "]) {
    new CoreSettingsStore({
      database: initDatabase(),
      rootPath: runtime.profile,
    }).patchSettings({
      gitlabHost: poisonedHost,
      gitlabToken: "glpat-self-hosted-only",
    });
    await runtime.reopen();
    expect(readGitlabAuthSetting(initDatabase())).toBeNull();
  }
});
