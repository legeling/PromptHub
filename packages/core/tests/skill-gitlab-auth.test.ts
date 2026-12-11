import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import { resolveGitLabAuthConfig } from "@prompthub/shared/utils/gitlab-auth";
import { getSkillPackageReadErrorCode } from "@prompthub/shared/utils/skill-package-read-error";
import { CoreSettingsStore } from "../src/settings-store";
import { portableRendererSettings } from "../src/renderer-settings-codec";
import { diagnoseCrossDeviceMigration } from "../src/cross-device-migration";
import {
  writeCanonicalStorageAuthority,
  writeRuntimeLayoutState,
} from "../src";
import { buildGitArchiveUrl } from "../src/skills/git-materialize";
import { createGitProcessError } from "../src/skills/git-transport";
import {
  skillFetchOptions,
  skillGitEnvironment,
} from "../src/skills/network-settings";
import { sanitizeSkillPackageDiagnostic } from "../src/skills/package-operation";
import {
  fetchRemoteBytes,
  fetchRemoteText,
  resolveRedirectFetchOptions,
  resolveTlsServername,
  shouldAttachGitlabAuth,
} from "../src/skills/remote-fetch";

const tempRoots: string[] = [];
const openDatabases: DatabaseAdapter[] = [];
const servers: http.Server[] = [];

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; host: string; baseUrl: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing ephemeral test server address");
  }
  const host = `127.0.0.1:${address.port}`;
  return {
    server,
    host,
    baseUrl: `http://${host}`,
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
  for (const database of openDatabases.splice(0)) {
    try {
      database.close();
    } catch {
      // already closed
    }
  }
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function readGitConfigEntries(
  env: NodeJS.ProcessEnv | undefined,
): Array<{ key: string; value: string }> {
  if (!env) {
    return [];
  }
  const rawCount = env.GIT_CONFIG_COUNT;
  if (typeof rawCount !== "string" || !/^\d+$/.test(rawCount)) {
    return [];
  }
  const count = Number.parseInt(rawCount, 10);
  const entries: Array<{ key: string; value: string }> = [];
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`];
    const value = env[`GIT_CONFIG_VALUE_${index}`];
    if (typeof key === "string" && typeof value === "string") {
      entries.push({ key, value });
    }
  }
  return entries;
}

function readGitExtraHeaderEntries(
  env: NodeJS.ProcessEnv | undefined,
): Array<{ key: string; value: string }> {
  return readGitConfigEntries(env).filter((entry) =>
    entry.key.toLowerCase().endsWith(".extraheader"),
  );
}

describe("GitLab host-scoped skill authentication (GH #250)", () => {
  it("injects host-scoped Git Basic Auth headers for gitlab.com and custom hosts without leaking to other hosts", () => {
    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    vi.stubEnv("GIT_TRACE_CURL", "1");

    const defaultSettings = {
      gitlabToken: "glpat-default-secret",
    };
    const gitlabComEnv = skillGitEnvironment(
      "https://gitlab.com/org/sub/private-skills",
      defaultSettings,
    );
    expect(gitlabComEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(gitlabComEnv.GIT_TRACE_CURL).toBeUndefined();
    expect(readGitExtraHeaderEntries(gitlabComEnv)).toEqual([
      {
        key: "http.https://gitlab.com/.extraHeader",
        value: `Authorization: Basic ${Buffer.from("oauth2:glpat-default-secret", "utf8").toString("base64")}`,
      },
    ]);

    // Must never attach GitLab credentials to GitHub, unrelated hosts, plain HTTP gitlab.com, or SSH.
    expect(
      readGitExtraHeaderEntries(
        skillGitEnvironment("https://github.com/acme/skills", defaultSettings),
      ),
    ).toEqual([]);
    expect(
      readGitExtraHeaderEntries(
        skillGitEnvironment(
          "https://gitlab.com.evil.test/a/b",
          defaultSettings,
        ),
      ),
    ).toEqual([]);
    expect(
      readGitExtraHeaderEntries(
        skillGitEnvironment(
          "http://gitlab.com/org/private-skills",
          defaultSettings,
        ),
      ),
    ).toEqual([]);
    expect(
      readGitExtraHeaderEntries(
        skillGitEnvironment(
          "git@gitlab.com:org/private-skills.git",
          defaultSettings,
        ),
      ),
    ).toEqual([]);

    const selfHostedSettings = {
      gitlabHost: "https://GitLab.Corp.Internal:8443/",
      gitlabUsername: "alice",
      gitlabToken: "corp-secret-pass",
    };
    const selfHostedEnv = skillGitEnvironment(
      "https://gitlab.corp.internal:8443/team/sub/repo",
      selfHostedSettings,
    );
    expect(readGitExtraHeaderEntries(selfHostedEnv)).toEqual([
      {
        key: "http.https://gitlab.corp.internal:8443/.extraHeader",
        value: `Authorization: Basic ${Buffer.from("alice:corp-secret-pass", "utf8").toString("base64")}`,
      },
    ]);
    // Port mismatch must NOT receive credentials.
    expect(
      readGitExtraHeaderEntries(
        skillGitEnvironment(
          "https://gitlab.corp.internal/team/sub/repo",
          selfHostedSettings,
        ),
      ),
    ).toEqual([]);

    expect(skillFetchOptions(selfHostedSettings).gitlabAuth).toEqual({
      host: "gitlab.corp.internal:8443",
      username: "alice",
      token: "corp-secret-pass",
      isCustomHost: true,
    });
    expect(
      shouldAttachGitlabAuth(
        new URL("http://gitlab.com/a/b"),
        resolveGitLabAuthConfig(defaultSettings),
      ),
    ).toBe(false);
  });

  it("builds GitLab archive URLs for gitlab.com and configured self-hosted instances and redacts diagnostics", () => {
    const nestedGitlabCom = parseGitRepo(
      "https://gitlab.com/org/sub-group/private-skills",
    );
    if (!nestedGitlabCom) {
      throw new Error("Expected parsed nested gitlab.com repo");
    }
    expect(buildGitArchiveUrl(nestedGitlabCom, "release/v1")).toBe(
      "https://gitlab.com/org/sub-group/private-skills/-/archive/release%2Fv1/private-skills-release%2Fv1.zip",
    );

    const selfHosted = parseGitRepo(
      "https://gitlab.corp.internal:8443/team/skills",
    );
    if (!selfHosted) {
      throw new Error("Expected parsed self-hosted GitLab repo");
    }
    expect(
      buildGitArchiveUrl(selfHosted, "main", {
        gitlabHost: "gitlab.corp.internal:8443",
      }),
    ).toBe(
      "https://gitlab.corp.internal:8443/team/skills/-/archive/main/skills-main.zip",
    );
    expect(buildGitArchiveUrl(selfHosted, "main")).toBe(
      "https://gitlab.corp.internal:8443/team/skills/archive/main.zip",
    );

    const redacted = sanitizeSkillPackageDiagnostic(
      "PRIVATE-TOKEN: glpat-secret-123 Authorization: Basic YWxpY2U6c2VjcmV0 https://oauth2:glpat-secret-123@gitlab.com/a/b?private_token=glpat-secret-123",
    );
    expect(redacted).not.toContain("glpat-secret-123");
    expect(redacted).not.toContain("YWxpY2U6c2VjcmV0");

    const gitError = createGitProcessError(
      "Git clone",
      128,
      "fatal: Authentication failed for 'https://git.corp.internal/team/skills'",
      { isGitLabTarget: true },
    );
    expect(getSkillPackageReadErrorCode(gitError)).toBe("gitlab-authentication");
  });

  it("sends PRIVATE-TOKEN or Basic Auth on matching host, revokes auth & private-network privileges on cross-origin redirect, and tags 401/403 even without token", async () => {
    let secondServerHits = 0;
    let secondServerHeaders: http.IncomingHttpHeaders = {};
    const second = await startServer((req, res) => {
      secondServerHits += 1;
      secondServerHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("internal-secret-body");
    });

    const receivedOnFirst: http.IncomingHttpHeaders[] = [];
    const first = await startServer((req, res) => {
      receivedOnFirst.push(req.headers);
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: `${second.baseUrl}/final` });
        res.end();
        return;
      }
      if (req.url === "/same-origin-redirect") {
        res.writeHead(302, { Location: "/archive.zip" });
        res.end();
        return;
      }
      if (req.url === "/unauth") {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      if (req.url === "/forbidden") {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(Buffer.from("ok-bytes"));
    });

    const tokenOnlyAuth = resolveGitLabAuthConfig({
      gitlabHost: first.host,
      gitlabToken: "glpat-token-only",
    });
    const bytes = await fetchRemoteBytes(
      `${first.baseUrl}/same-origin-redirect`,
      0,
      {
        gitlabAuth: tokenOnlyAuth,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      },
    );
    expect(Buffer.from(bytes).toString("utf8")).toBe("ok-bytes");
    expect(receivedOnFirst[0]["private-token"]).toBe("glpat-token-only");
    expect(receivedOnFirst[1]["private-token"]).toBe("glpat-token-only");
    expect(receivedOnFirst[0].authorization).toBeUndefined();

    // Cross-port / cross-origin redirect MUST revoke both auth headers AND private-network / HTTP SSRF privileges
    // across BOTH fetchRemoteText and fetchRemoteBytes (second port must receive ZERO requests).
    const customUserAuth = resolveGitLabAuthConfig({
      gitlabHost: first.host,
      gitlabUsername: "alice",
      gitlabToken: "alice-secret",
    });
    await expect(
      fetchRemoteText(`${first.baseUrl}/redirect`, 0, {
        gitlabAuth: customUserAuth,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toThrow(/internal network addresses|local network addresses|Only HTTPS/i);
    await expect(
      fetchRemoteBytes(`${first.baseUrl}/redirect`, 0, {
        gitlabAuth: customUserAuth,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toThrow(/internal network addresses|local network addresses|Only HTTPS/i);
    expect(secondServerHits).toBe(0);
    expect(receivedOnFirst[2].authorization).toBe(
      `Basic ${Buffer.from("alice:alice-secret", "utf8").toString("base64")}`,
    );

    // Cross-origin redirect to a public HTTPS object store strips GitLab auth and revokes private-network rights.
    const redirectedPublicOptions = resolveRedirectFetchOptions(
      new URL(`http://${first.host}/redirect`),
      "https://cdn.example.com/archive.zip",
      {
        gitlabAuth: customUserAuth,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      },
    );
    expect(redirectedPublicOptions.gitlabAuth).toBeUndefined();
    expect(redirectedPublicOptions.gitlabHost).toBeUndefined();
    expect(redirectedPublicOptions.allowPrivateNetwork).toBe(false);
    expect(redirectedPublicOptions.allowInsecurePrivateNetworkHttp).toBe(false);

    // Direct request to non-matching host MUST NOT carry GitLab credentials.
    secondServerHeaders = {};
    await fetchRemoteText(`${second.baseUrl}/direct`, 0, {
      gitlabAuth: tokenOnlyAuth,
      allowPrivateNetwork: true,
      allowInsecurePrivateNetworkHttp: true,
    });
    expect(secondServerHeaders["private-token"]).toBeUndefined();
    expect(secondServerHeaders.authorization).toBeUndefined();

    // 401/403 from configured self-hosted GitLab MUST classify as gitlab-authentication even when NO token is set yet.
    await expect(
      fetchRemoteBytes(`${first.baseUrl}/unauth`, 0, {
        gitlabAuth: null,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof Error &&
        /GitLab HTTP 401/.test(error.message) &&
        getSkillPackageReadErrorCode(error) === "gitlab-authentication",
    );
    await expect(
      fetchRemoteBytes(`${first.baseUrl}/forbidden`, 0, {
        gitlabAuth: customUserAuth,
        gitlabHost: first.host,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toThrow(/GitLab HTTP 403/);

    // Colon in username must NEVER produce an Authorization: Basic header in Git environment.
    const colonEnv = skillGitEnvironment(`https://${first.host}/org/repo.git`, {
      gitlabHost: first.host,
      gitlabUsername: "alice:evil",
      gitlabToken: "secret-pass",
    });
    expect(JSON.stringify(colonEnv)).not.toContain("Authorization: Basic");

    // RFC 6066 / Node 26+: TLS SNI servername must be omitted for IPv4/IPv6 literals and preserved for hostnames.
    expect(resolveTlsServername("127.0.0.1")).toBeUndefined();
    expect(resolveTlsServername("10.0.0.5")).toBeUndefined();
    expect(resolveTlsServername("::1")).toBeUndefined();
    expect(resolveTlsServername("[::1]")).toBeUndefined();
    expect(resolveTlsServername("gitlab.corp.internal")).toBe(
      "gitlab.corp.internal",
    );
  });

  it("stores gitlabToken in device vault only, excludes it from portable settings, and flags gitlab_token in cross-device migration", () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-gitlab-vault-")),
    );
    tempRoots.push(root);
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    const dbPath = path.join(root, "data", "prompthub.db");
    const db = new DatabaseAdapter(dbPath);
    openDatabases.push(db);
    db.exec(SCHEMA);
    db.exec(
      "CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    db.pragma("foreign_keys = ON");
    writeRuntimeLayoutState(root);
    writeCanonicalStorageAuthority(root, {
      consistencyId: "d".repeat(64),
      operationId: "gitlab-vault-test",
    });

    const createMemoryKeyStore = () => {
      const keys = new Map<string, Buffer>();
      return {
        read(keyId: string): Buffer | null {
          const existing = keys.get(keyId);
          if (!existing) {
            return null;
          }
          return Buffer.from(existing);
        },
        write(keyId: string, key: Buffer): void {
          keys.set(keyId, Buffer.from(key));
        },
      };
    };
    const keyStoreA = createMemoryKeyStore();
    const storeA = new CoreSettingsStore({
      database: db,
      rootPath: root,
      masterKeyStore: keyStoreA,
    });
    storeA.patchSettings({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "alice",
      gitlabToken: "glpat-vault-only-secret",
    });

    // SQLite settings table must hold only a secret reference, never the plaintext token.
    const rawRows = db.all("SELECT key, value FROM settings") as Array<{
      key: string;
      value: string;
    }>;
    expect(JSON.stringify(rawRows)).not.toContain("glpat-vault-only-secret");
    expect(storeA.read()).toMatchObject({
      gitlabHost: "gitlab.corp.internal:8443",
      gitlabUsername: "alice",
      gitlabToken: "glpat-vault-only-secret",
    });

    // Portable settings export must exclude gitlabToken, gitlabHost, and gitlabUsername.
    const portable = portableRendererSettings(storeA.read());
    expect(portable.gitlabToken).toBeUndefined();
    expect(portable.gitlabHost).toBeUndefined();
    expect(portable.gitlabUsername).toBeUndefined();

    // Cross-device diagnosis with a different device master key must flag gitlab_token.
    const keyStoreB = createMemoryKeyStore();
    db.close();
    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: root,
      masterKeyStore: keyStoreB,
    });
    expect(diagnostic.detected).toBe(true);
    expect(diagnostic.credentialCategoriesToReenter).toContain("gitlab_token");
  });
});
