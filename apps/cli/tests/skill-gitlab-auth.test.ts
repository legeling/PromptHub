import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { closeDatabase, initDatabase } from "@prompthub/core/database";
import {
  configureRuntimePaths,
  resetRuntimePaths,
} from "@prompthub/core/runtime-paths";
import { CoreSettingsStore } from "@prompthub/core/settings-store";
import { SkillStorageDB } from "@prompthub/core/skill-storage";
import {
  gitClone,
  installFromGithub,
} from "@prompthub/core/cli/skill/install";
import { getSkillPackageReadErrorCode } from "@prompthub/shared/utils/skill-package-read-error";

const tempRoots: string[] = [];
const openServers: http.Server[] = [];
const SKILL_CONTENT =
  "---\nname: gitlab-cli-skill\ndescription: Private GitLab CLI fixture\n---\n# GitLab CLI Skill\n";

afterEach(async () => {
  vi.restoreAllMocks();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  closeDatabase();
  resetRuntimePaths();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("CLI GitLab private skill installation parity (GH #250)", () => {
  it("falls back to GitLab archive URL for configured self-hosted host and maps 401/403 to gitlab-authentication", async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-cli-gitlab-auth-")),
    );
    tempRoots.push(root);
    configureRuntimePaths({ userDataPath: root });
    const db = initDatabase();
    const skillsRoot = path.join(root, "data", "skills");
    const skillDb = new SkillStorageDB(db, {
      rootPath: root,
      skillsRoot,
      allowLinkedPackages: true,
    });

    const settingsStore = new CoreSettingsStore({
      database: db,
      rootPath: root,
    });
    settingsStore.patchSettings({
      gitlabHost: "https://gitlab.corp.internal:8443",
      gitlabUsername: "alice",
      gitlabToken: "glpat-cli-secret-token",
    });

    const repoUrl = "https://gitlab.corp.internal:8443/org/sub/private-skills";
    const failingClone = vi.fn(async () => {
      throw new Error(
        "SKILL_PACKAGE_READ:gitlab-authentication; Git clone failed with code 128",
      );
    });
    const rejectedFetch = vi.fn(async () => {
      throw new Error("GitLab HTTP 401 fetching remote content");
    });

    await expect(
      installFromGithub(
        repoUrl,
        skillDb,
        failingClone,
        { branch: "release/v1", directory: "skills/writer" },
        rejectedFetch,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      return (
        getSkillPackageReadErrorCode(error) === "gitlab-authentication" &&
        !message.includes("glpat-cli-secret-token")
      );
    });
    expect(skillDb.getAll()).toEqual([]);
    expect(rejectedFetch).toHaveBeenCalledWith(
      "https://gitlab.corp.internal:8443/org/sub/private-skills/-/archive/release%2Fv1/private-skills-release%2Fv1.zip",
    );

    const succeedingFetch = vi.fn(async () =>
      zipSync({
        "private-skills-release-v1/skills/writer/SKILL.md":
          strToU8(SKILL_CONTENT),
      }),
    );
    const installedId = await installFromGithub(
      repoUrl,
      skillDb,
      failingClone,
      { branch: "release/v1", directory: "skills/writer" },
      succeedingFetch,
    );
    const saved = skillDb.getById(installedId);
    expect(saved?.name).toBe("gitlab-cli-skill");
    expect(saved?.source_url).toBe(repoUrl);
    expect(saved?.source_url).not.toContain("glpat-cli-secret-token");
    if (!saved?.local_repo_path) {
      throw new Error("Expected installed local_repo_path");
    }
    const persistedSkillMd = await fsp.readFile(
      path.join(saved.local_repo_path, "SKILL.md"),
      "utf8",
    );
    expect(persistedSkillMd).toBe(SKILL_CONTENT);
  });

  it("allows configured self-hosted LAN HTTP GitLab archive fallback in CLI while rejecting unconfigured LAN HTTP", async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-cli-gitlab-lan-")),
    );
    tempRoots.push(root);
    configureRuntimePaths({ userDataPath: root });
    const db = initDatabase();
    const skillsRoot = path.join(root, "data", "skills");
    const skillDb = new SkillStorageDB(db, {
      rootPath: root,
      skillsRoot,
      allowLinkedPackages: true,
    });

    const lanToken = "glpat-cli-lan-secret-999";
    const receivedHeaders: http.IncomingHttpHeaders[] = [];
    const archivePayload = zipSync({
      "private-lan-main/skills/writer/SKILL.md": strToU8(SKILL_CONTENT),
    });
    const server = http.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      if (req.headers["private-token"] !== lanToken) {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/zip" });
      res.end(Buffer.from(archivePayload));
    });
    openServers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected numeric port");
    }
    const lanHost = `127.0.0.1:${addr.port}`;
    const lanRepoUrl = `http://${lanHost}/org/sub/private-lan`;

    const settingsStore = new CoreSettingsStore({
      database: db,
      rootPath: root,
    });
    // First test without token: configured self-hosted LAN HTTP archive 401 classifies as gitlab-authentication.
    settingsStore.patchSettings({
      gitlabHost: lanHost,
      gitlabToken: "",
    });
    const failingClone = vi.fn(async () => {
      throw new Error("GIT_EXECUTABLE_UNAVAILABLE: Git is not installed");
    });
    await expect(
      installFromGithub(lanRepoUrl, skillDb, failingClone, {
        branch: "main",
        directory: "skills/writer",
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        getSkillPackageReadErrorCode(error) === "gitlab-authentication",
    );

    // Now configure valid token: CLI uses real fetchConfiguredArchive over configured LAN HTTP!
    settingsStore.patchSettings({
      gitlabHost: lanHost,
      gitlabToken: lanToken,
    });
    const installedId = await installFromGithub(
      lanRepoUrl,
      skillDb,
      failingClone,
      { branch: "main", directory: "skills/writer" },
    );
    const saved = skillDb.getById(installedId);
    expect(saved?.name).toBe("gitlab-cli-skill");
    expect(receivedHeaders.at(-1)?.["private-token"]).toBe(lanToken);

    // Unconfigured LAN HTTP host must still be rejected by CLI gitClone!
    await expect(
      gitClone(
        "http://127.0.0.1:65500/other/repo.git",
        path.join(root, "unconfigured-clone"),
      ),
    ).rejects.toThrow(/Only HTTPS, configured private-network GitLab HTTP/);
  });
});
