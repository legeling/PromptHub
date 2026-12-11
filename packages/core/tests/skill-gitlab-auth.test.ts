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
    expect(gitlabComEnv.GIT_CONFIG_COUNT).toBe("1");
    expect(gitlabComEnv.GIT_CONFIG_KEY_0).toBe(
      "http.https://gitlab.com/.extraHeader",
    );
    expect(gitlabComEnv.GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from("oauth2:glpat-default-secret", "utf8").toString("base64")}`,
    );

    // Must never attach GitLab credentials to GitHub, unrelated hosts, plain HTTP gitlab.com, or SSH.
    expect(
      skillGitEnvironment("https://github.com/acme/skills", defaultSettings)
        .GIT_CONFIG_COUNT,
    ).toBe("0");
    expect(
      skillGitEnvironment("https://gitlab.com.evil.test/a/b", defaultSettings)
        .GIT_CONFIG_COUNT,
    ).toBe("0");
    expect(
      skillGitEnvironment("http://gitlab.com/org/private-skills", defaultSettings)
        .GIT_CONFIG_COUNT,
    ).toBe("0");
    expect(
      skillGitEnvironment("git@gitlab.com:org/private-skills.git", defaultSettings)
        .GIT_CONFIG_COUNT,
    ).toBe("0");

    const selfHostedSettings = {
      gitlabHost: "https://GitLab.Corp.Internal:8443/",
      gitlabUsername: "alice",
      gitlabToken: "corp-secret-pass",
    };
    const selfHostedEnv = skillGitEnvironment(
      "https://gitlab.corp.internal:8443/team/sub/repo",
      selfHostedSettings,
    );
    expect(selfHostedEnv.GIT_CONFIG_KEY_0).toBe(
      "http.https://gitlab.corp.internal:8443/.extraHeader",
    );
    expect(selfHostedEnv.GIT_CONFIG_VALUE_0).toBe(
      `Authorization: Basic ${Buffer.from("alice:corp-secret-pass", "utf8").toString("base64")}`,
    );
    // Port mismatch must NOT receive credentials.
    expect(
      skillGitEnvironment(
        "https://gitlab.corp.internal/team/sub/repo",
        selfHostedSettings,
      ).GIT_CONFIG_COUNT,
    ).toBe("0");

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

  it("sends PRIVATE-TOKEN or Basic Auth on matching host, strips both on cross-origin redirect, and tags 401/403", async () => {
    let secondServerHeaders: http.IncomingHttpHeaders = {};
    const second = await startServer((req, res) => {
      secondServerHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("redirected-body");
    });

    const receivedOnFirst: http.IncomingHttpHeaders[] = [];
    const first = await startServer((req, res) => {
      receivedOnFirst.push(req.headers);
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: `${second.baseUrl}/final` });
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
    const bytes = await fetchRemoteBytes(`${first.baseUrl}/archive.zip`, 0, {
      gitlabAuth: tokenOnlyAuth,
      allowPrivateNetwork: true,
      allowInsecurePrivateNetworkHttp: true,
    });
    expect(Buffer.from(bytes).toString("utf8")).toBe("ok-bytes");
    expect(receivedOnFirst[0]["private-token"]).toBe("glpat-token-only");
    expect(receivedOnFirst[0].authorization).toBeUndefined();

    const customUserAuth = resolveGitLabAuthConfig({
      gitlabHost: first.host,
      gitlabUsername: "alice",
      gitlabToken: "alice-secret",
    });
    const redirectedText = await fetchRemoteText(`${first.baseUrl}/redirect`, 0, {
      gitlabAuth: customUserAuth,
      allowPrivateNetwork: true,
      allowInsecurePrivateNetworkHttp: true,
    });
    expect(redirectedText).toBe("redirected-body");
    expect(receivedOnFirst[1].authorization).toBe(
      `Basic ${Buffer.from("alice:alice-secret", "utf8").toString("base64")}`,
    );
    expect(receivedOnFirst[1]["private-token"]).toBeUndefined();
    // Cross-port / cross-origin redirect MUST strip all GitLab auth headers.
    expect(secondServerHeaders.authorization).toBeUndefined();
    expect(secondServerHeaders["private-token"]).toBeUndefined();

    // Direct request to non-matching host MUST NOT carry GitLab credentials.
    secondServerHeaders = {};
    await fetchRemoteText(`${second.baseUrl}/direct`, 0, {
      gitlabAuth: tokenOnlyAuth,
      allowPrivateNetwork: true,
      allowInsecurePrivateNetworkHttp: true,
    });
    expect(secondServerHeaders["private-token"]).toBeUndefined();
    expect(secondServerHeaders.authorization).toBeUndefined();

    await expect(
      fetchRemoteBytes(`${first.baseUrl}/unauth`, 0, {
        gitlabAuth: tokenOnlyAuth,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toThrow(/GitLab HTTP 401/);
    await expect(
      fetchRemoteBytes(`${first.baseUrl}/forbidden`, 0, {
        gitlabAuth: customUserAuth,
        allowPrivateNetwork: true,
        allowInsecurePrivateNetworkHttp: true,
      }),
    ).rejects.toThrow(/GitLab HTTP 403/);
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
