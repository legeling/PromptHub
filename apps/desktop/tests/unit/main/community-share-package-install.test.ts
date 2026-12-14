// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CorePluginLibraryService,
  PromptDB,
  SkillDB,
  createCommunityShareLocalStore,
  configureRuntimePaths,
  resetRuntimePaths,
  type CoreMcpLibraryService,
} from "@prompthub/core";
import {
  DatabaseAdapter,
  closeDatabase,
  initDatabase,
} from "@prompthub/db";
import type { SkillSafetyReport } from "@prompthub/shared/types";
import { createMarketEdgeWorker } from "../../../../../services/market-edge/src/worker";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MarketEdgeEnv,
  R2BucketLike,
} from "../../../../../services/market-edge/src/types";
import { createCommunityShareDesktopService } from "../../../src/main/services/community-share-service";

const EDGE_BASE_URL = "https://market-edge.example.com";

function createSqliteD1(db: DatabaseAdapter.Database): D1DatabaseLike {
  const makeStatement = (
    sql: string,
    params: unknown[],
  ): D1PreparedStatementLike => ({
    bind: (...nextParams: unknown[]) => makeStatement(sql, nextParams),
    first: async <T = Record<string, unknown>>() => {
      const row = db.prepare(sql).get(...params) as T | undefined;
      return row ?? null;
    },
    all: async <T = Record<string, unknown>>() => ({
      results: db.prepare(sql).all(...params) as T[],
    }),
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: info.changes } };
    },
  });
  return {
    prepare(sql: string) {
      return makeStatement(sql, []);
    },
  };
}

function createMemoryR2(): R2BucketLike & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    get: async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) return null;
      return {
        key,
        size: bytes.byteLength,
        text: async () => Buffer.from(bytes).toString("utf8"),
        arrayBuffer: async () => bytes.slice().buffer,
      };
    },
    put: async (key: string, value: ArrayBuffer | Uint8Array | string) => {
      const bytes =
        typeof value === "string"
          ? new Uint8Array(Buffer.from(value, "utf8"))
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      objects.set(key, bytes);
    },
    delete: async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const item of keys) {
        objects.delete(item);
      }
    },
  };
}

describe("community-share Skill & Plugin dual-mode publish & safe install", () => {
  let tempRoot: string;
  let desktopDb: DatabaseAdapter.Database;
  let edgeDb: DatabaseAdapter.Database;
  let edgeEnv: MarketEdgeEnv;
  let r2: ReturnType<typeof createMemoryR2>;
  const edgeWorker = createMarketEdgeWorker({
    nowMs: () => Date.parse("2026-12-14T10:00:00.000Z"),
  });

  beforeEach(() => {
    tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-pkg-share-")),
    );
    const userDataPath = path.join(tempRoot, "userdata");
    fs.mkdirSync(userDataPath, { recursive: true });
    configureRuntimePaths({ userDataPath });
    desktopDb = initDatabase(path.join(userDataPath, "prompthub.db"));
    edgeDb = new DatabaseAdapter(":memory:");
    r2 = createMemoryR2();
    edgeEnv = {
      SHARES_DB: createSqliteD1(edgeDb),
      MARKET_BUCKET: r2,
      SHARE_ADMIN_TOKEN: "admin-secret",
    };
  });

  afterEach(() => {
    closeDatabase();
    edgeDb.close();
    resetRuntimePaths();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function createService(overrides: {
    tamperDownload?: boolean;
    safetyLevel?: SkillSafetyReport["level"];
    materializeGitSkill?: NonNullable<
      Parameters<typeof createCommunityShareDesktopService>[0]["materializeGitSkill"]
    >;
  } = {}) {
    const promptDB = new PromptDB(desktopDb);
    const skillDB = new SkillDB(desktopDb);
    const localStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets"),
    });
    const pluginService = new CorePluginLibraryService({
      materializePackages: true,
    });
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const response = await edgeWorker.fetch(new Request(url, init), edgeEnv);
      if (
        overrides.tamperDownload &&
        url.includes("/v1/community/shares/package/") &&
        response.ok
      ) {
        const tampered = new Uint8Array(await response.arrayBuffer());
        tampered[tampered.byteLength - 1] ^= 0xff;
        return new Response(tampered, {
          status: response.status,
          headers: response.headers,
        });
      }
      return response;
    };

    const service = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary: {
        read: () => ({ servers: [] }),
      } as unknown as CoreMcpLibraryService,
      pluginService,
      localStore,
      resolveEdgeBaseUrl: () => EDGE_BASE_URL,
      fetchFn,
      materializeGitSkill: overrides.materializeGitSkill,
      saveSkillPackageFiles: async (skill, sourceDir) => {
        const dest = path.join(tempRoot, "managed-skills", skill.id);
        fs.mkdirSync(dest, { recursive: true });
        fs.cpSync(sourceDir, dest, { recursive: true });
        return dest;
      },
      runPackageSafetyScan: async () => ({
        level: overrides.safetyLevel ?? "safe",
        score: overrides.safetyLevel === "blocked" ? 10 : 100,
        recommendedAction:
          overrides.safetyLevel === "blocked" ? "block" : "allow",
        summary:
          overrides.safetyLevel === "blocked"
            ? "Detected destructive shell command"
            : "Static scan passed",
        findings: [],
        checkedFileCount: 2,
        scannedAt: Date.now(),
        scanMethod: "preflight",
      }),
    });

    return { service, skillDB, pluginService, localStore };
  }

  it("publishes local Skill via R2 ZIP, verifies SHA-256 & safety scan, protects same-name manual Skill, and enforces confirmedRisk", async () => {
    const { service, skillDB } = createService();

    // Create author's local skill directory
    const authorSkillDir = path.join(tempRoot, "author-skill");
    fs.mkdirSync(authorSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(authorSkillDir, "SKILL.md"),
      "---\nname: deploy-helper\ndescription: Clean deployment helper\n---\n# Deploy Helper\nRun safe checks.\n",
      "utf8",
    );
    const authorSkill = skillDB.create({
      name: "deploy-helper",
      description: "Clean deployment helper",
      content: "# Deploy Helper",
      protocol_type: "skill",
      is_favorite: false,
      local_repo_path: authorSkillDir,
    });

    const published = await service.publishPackageShare({
      kind: "skill",
      assetId: authorSkill.id,
      sourceMode: "zip",
      title: "Deploy Helper",
      description: "Clean deployment helper",
      author: "alice",
      license: "MIT",
      visibility: "public",
      tags: ["deploy"],
    });
    expect(published.record.kind).toBe("skill");
    expect(published.record.packageSourceMode).toBe("zip");
    expect(published.version).toBe(1);

    // Inspect reports existingShare
    const inspected = await service.inspectPackageForShare({
      kind: "skill",
      assetId: authorSkill.id,
    });
    expect(inspected.existingShare?.shareId).toBe(published.record.shareId);
    expect(inspected.serviceConfigured).toBe(true);

    // Reject install without confirmedRisk
    await expect(
      service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: false,
      }),
    ).rejects.toThrow(/risk confirmation/i);

    // Install into library that ALREADY contains a manual Skill with the exact same name ("deploy-helper")
    const installed = await service.installCommunityPackage({
      kind: "skill",
      shareId: published.record.shareId,
      confirmedRisk: true,
    });
    expect(installed.kind).toBe("skill");
    expect(installed.mode).toBe("create");
    expect(installed.assetId).not.toBe(authorSkill.id);
    expect(installed.name).toBe("deploy-helper-community");

    // Manual skill is 100% untouched
    const manualAfter = skillDB.getById(authorSkill.id)!;
    expect(manualAfter.name).toBe("deploy-helper");
    expect(manualAfter.source_id).toBeUndefined();
    expect(manualAfter.local_repo_path).toBe(authorSkill.local_repo_path);
    expect(manualAfter.content).toBe(authorSkill.content);

    // Attempting mode="update" targeting the manual skill is strictly blocked by main process guardrail
    await expect(
      service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: true,
        mode: "update",
        targetAssetId: authorSkill.id,
      }),
    ).rejects.toThrow(/not linked to this community share/i);

    // Updating the properly linked community skill succeeds in place
    await service.updatePackageShare({
      shareId: published.record.shareId,
      title: "Deploy Helper v2",
      description: "Updated description",
    });
    const updated = await service.installCommunityPackage({
      kind: "skill",
      shareId: published.record.shareId,
      confirmedRisk: true,
      mode: "update",
      targetAssetId: installed.assetId,
    });
    expect(updated.assetId).toBe(installed.assetId);
    expect(updated.version).toBe(2);

    // Unpublish cleans up R2 & removes from catalog
    await service.unpublishShare(published.record.shareId);
    const listedAfter = await service.listCommunityShares({ kind: "skill" });
    expect(listedAfter.items).toHaveLength(0);
  });

  it("aborts R2 ZIP install on SHA-256 tamper mismatch or blocked local safety scan", async () => {
    const base = createService();
    const skillDir = path.join(tempRoot, "scan-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: scan-skill\ndescription: Test\n---\nHello\n",
      "utf8",
    );
    const skill = base.skillDB.create({
      name: "scan-skill",
      description: "Test",
      content: "Hello",
      protocol_type: "skill",
      is_favorite: false,
      local_repo_path: skillDir,
    });
    const published = await base.service.publishPackageShare({
      kind: "skill",
      assetId: skill.id,
      sourceMode: "zip",
      license: "MIT",
      visibility: "public",
    });

    // 1. Tampered ZIP triggers SHA-256 failure
    const tamperedSvc = createService({ tamperDownload: true });
    await expect(
      tamperedSvc.service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: true,
      }),
    ).rejects.toThrow(/SHA-256|integrity check failed/i);

    // 2. Blocked local static safety scan aborts install
    const blockedSvc = createService({ safetyLevel: "blocked" });
    await expect(
      blockedSvc.service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: true,
      }),
    ).rejects.toThrow(/blocked by local safety scan/i);
  });

  it("publishes & installs community Plugin via R2 ZIP while protecting same-name manual Plugin from overwrite", async () => {
    const { service, pluginService } = createService();

    // Create a local manual plugin named "ops-bundle"
    const pluginDir = path.join(tempRoot, "ops-bundle-src");
    fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "ops-bundle",
        version: "1.0.0",
        description: "Manual ops bundle",
      }),
      "utf8",
    );
    const manualImported = pluginService.importLocalPluginPackage({
      sourcePath: pluginDir,
      sourceTargetId: "manual",
      sourceTargetName: "Manual",
    });

    const published = await service.publishPackageShare({
      kind: "plugin",
      assetId: manualImported.plugin.id,
      sourceMode: "zip",
      title: "Ops Bundle Community",
      description: "Shared ops bundle",
      author: "bob",
      license: "MIT",
      visibility: "public",
      tags: ["ops"],
    });
    expect(published.record.kind).toBe("plugin");

    // Install community plugin alongside manual plugin
    const installed = await service.installCommunityPackage({
      kind: "plugin",
      shareId: published.record.shareId,
      confirmedRisk: true,
    });
    expect(installed.kind).toBe("plugin");
    expect(installed.assetId).toBe(`community-share:plugin:${published.record.shareId}`);
    expect(installed.assetId).not.toBe(manualImported.plugin.id);

    // Manual plugin remains completely intact
    const allPlugins = pluginService.read().plugins;
    const manualAfter = allPlugins.find((p) => p.id === manualImported.plugin.id)!;
    expect(manualAfter.trustLevel).toBe("custom");
    expect(manualAfter.name).toBe("ops-bundle");
    const communityAfter = allPlugins.find((p) => p.id === installed.assetId)!;
    expect(communityAfter.trustLevel).toBe("community");
    expect(communityAfter.source.sourceId).toBe(
      `community-share:plugin:${published.record.shareId}`,
    );

    // Guardrail rejects mode="update" targeting the manual plugin ID
    await expect(
      service.installCommunityPackage({
        kind: "plugin",
        shareId: published.record.shareId,
        confirmedRisk: true,
        mode: "update",
        targetAssetId: manualImported.plugin.id,
      }),
    ).rejects.toThrow(/not linked to this community share/i);
  });

  it("preserves GitHub Skill branch & subpath across inspect/publish/update/install for both separate fields and /tree/ URLs, and strips URL default descriptions", async () => {
    const editionAContent =
      "---\nname: weekly-format\n---\n# Weekly Format\nEdition A from release branch.\n";
    const editionBContent =
      "---\nname: weekly-format\n---\n# Weekly Format\nEdition B from default branch.\n";
    const receivedMaterializeInputs: Array<{
      repoUrl: string;
      branch?: string;
      directory?: string;
    }> = [];

    const { service, skillDB } = createService({
      materializeGitSkill: async (input) => {
        receivedMaterializeInputs.push({
          repoUrl: input.repoUrl,
          branch: input.branch,
          directory: input.directory,
        });
        const repoPath = path.join(input.stagingRoot, "git-skill");
        fs.mkdirSync(repoPath, { recursive: true });
        const matchedBranchAndDir =
          input.branch === "release" &&
          input.directory === "skills/weekly-format";
        fs.writeFileSync(
          path.join(repoPath, "SKILL.md"),
          matchedBranchAndDir ? editionAContent : editionBContent,
          "utf8",
        );
        return {
          repoPath,
          resolvedDirectory: input.directory ?? ".",
        };
      },
    });

    // Case 1: Root URL with separate source_branch + source_directory and URL-containing default description
    const separateSkillDir = path.join(tempRoot, "separate-skill");
    fs.mkdirSync(separateSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(separateSkillDir, "SKILL.md"),
      editionAContent,
      "utf8",
    );
    const separateSkill = skillDB.create({
      name: "weekly-format",
      description: "Installed from https://github.com/acme/weekly-skills",
      content: editionAContent,
      protocol_type: "skill",
      is_favorite: false,
      source_url: "https://github.com/acme/weekly-skills",
      source_branch: "release",
      source_directory: "skills/weekly-format",
      local_repo_path: separateSkillDir,
    });

    const separateInspection = await service.inspectPackageForShare({
      kind: "skill",
      assetId: separateSkill.id,
    });
    expect(separateInspection.description).toBe("");
    expect(separateInspection.github).toMatchObject({
      repoUrl: "https://github.com/acme/weekly-skills",
      owner: "acme",
      repo: "weekly-skills",
      branch: "release",
      subpath: "skills/weekly-format",
    });

    const publishedSeparate = await service.publishPackageShare({
      kind: "skill",
      assetId: separateSkill.id,
      sourceMode: "github",
      title: "Weekly Format",
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const detailV1 = await service.fetchPackageShareDetail(
      "skill",
      publishedSeparate.record.shareId,
    );
    expect(detailV1.description).toBe("");
    expect(detailV1.payload.github).toMatchObject({
      repoUrl: "https://github.com/acme/weekly-skills",
      ref: "release",
      packagePath: "skills/weekly-format",
    });
    expect(detailV1.payload.readmeExcerpt).toContain("Edition A from release branch.");

    // Update preserves ref and packagePath as well
    await service.updatePackageShare({
      shareId: publishedSeparate.record.shareId,
      title: "Weekly Format v2",
      description: "Structured weekly summary formatter",
    });
    const detailV2 = await service.fetchPackageShareDetail(
      "skill",
      publishedSeparate.record.shareId,
    );
    expect(detailV2.payload.github).toMatchObject({
      repoUrl: "https://github.com/acme/weekly-skills",
      ref: "release",
      packagePath: "skills/weekly-format",
    });
    expect(detailV2.payload.readmeExcerpt).toContain("Edition A from release branch.");

    const installedSeparate = await service.installCommunityPackage({
      kind: "skill",
      shareId: publishedSeparate.record.shareId,
      confirmedRisk: true,
    });
    const receiverSeparate = skillDB.getById(installedSeparate.assetId)!;
    const diskSeparate = fs.readFileSync(
      path.join(receiverSeparate.local_repo_path!, "SKILL.md"),
      "utf8",
    );
    expect(receivedMaterializeInputs[0]).toEqual({
      repoUrl: "https://github.com/acme/weekly-skills",
      branch: "release",
      directory: "skills/weekly-format",
    });
    expect(receiverSeparate.source_branch).toBe("release");
    expect(receiverSeparate.source_directory).toBe("skills/weekly-format");
    expect(receiverSeparate.content).toBe(editionAContent);
    expect(diskSeparate).toBe(editionAContent);

    // Case 2: /tree/<branch>/<dir> URL with root "." directory normalized to fallback to URL path
    const treeSkillDir = path.join(tempRoot, "tree-skill");
    fs.mkdirSync(treeSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(treeSkillDir, "SKILL.md"),
      editionAContent,
      "utf8",
    );
    const treeSkill = skillDB.create({
      name: "weekly-format-tree",
      description: "Tree URL weekly formatter",
      content: editionAContent,
      protocol_type: "skill",
      is_favorite: false,
      source_url:
        "https://github.com/acme/weekly-skills/tree/release/skills/weekly-format",
      source_directory: ".",
      local_repo_path: treeSkillDir,
    });

    const treeInspection = await service.inspectPackageForShare({
      kind: "skill",
      assetId: treeSkill.id,
    });
    expect(treeInspection.github).toMatchObject({
      repoUrl: "https://github.com/acme/weekly-skills",
      branch: "release",
      subpath: "skills/weekly-format",
    });

    const publishedTree = await service.publishPackageShare({
      kind: "skill",
      assetId: treeSkill.id,
      sourceMode: "github",
      title: "Weekly Format Tree",
      description: "Tree URL weekly formatter",
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const treeDetail = await service.fetchPackageShareDetail(
      "skill",
      publishedTree.record.shareId,
    );
    expect(treeDetail.payload.github).toMatchObject({
      repoUrl: "https://github.com/acme/weekly-skills",
      ref: "release",
      packagePath: "skills/weekly-format",
    });
    expect(treeDetail.payload.readmeExcerpt).toContain("Edition A from release branch.");

    const installedTree = await service.installCommunityPackage({
      kind: "skill",
      shareId: publishedTree.record.shareId,
      confirmedRisk: true,
    });
    const receiverTree = skillDB.getById(installedTree.assetId)!;
    const diskTree = fs.readFileSync(
      path.join(receiverTree.local_repo_path!, "SKILL.md"),
      "utf8",
    );
    expect(receivedMaterializeInputs[1]).toEqual({
      repoUrl: "https://github.com/acme/weekly-skills",
      branch: "release",
      directory: "skills/weekly-format",
    });
    expect(receiverTree.source_branch).toBe("release");
    expect(receiverTree.source_directory).toBe("skills/weekly-format");
    expect(receiverTree.content).toBe(editionAContent);
    expect(diskTree).toBe(editionAContent);

    // Case 3: Root skill (source_directory = ".") on non-default branch normalizes packagePath to undefined
    const rootSkillDir = path.join(tempRoot, "root-skill");
    fs.mkdirSync(rootSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(rootSkillDir, "SKILL.md"),
      editionAContent,
      "utf8",
    );
    const rootSkill = skillDB.create({
      name: "root-release-skill",
      description: "Root skill on release branch",
      content: editionAContent,
      protocol_type: "skill",
      is_favorite: false,
      source_url: "https://github.com/acme/root-only-skill",
      source_branch: "release",
      source_directory: ".",
      local_repo_path: rootSkillDir,
    });
    const publishedRoot = await service.publishPackageShare({
      kind: "skill",
      assetId: rootSkill.id,
      sourceMode: "github",
      title: "Root Release Skill",
      description: "Root skill on release branch",
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const rootDetail = await service.fetchPackageShareDetail(
      "skill",
      publishedRoot.record.shareId,
    );
    expect(rootDetail.payload.github).toMatchObject({
      repoUrl: "https://github.com/acme/root-only-skill",
      ref: "release",
    });
    expect(rootDetail.payload.github?.packagePath).toBeUndefined();
  });

  it("handles slash-containing branches across root (without/with colliding subdir), real subdir, and URL fallback for both initial install and update", async () => {
    // Simulated remote repository tree keyed by `${repoUrl}|${branch}|${directory}`
    const remoteRepoContent = new Map<string, string>();
    const setRemoteSkill = (
      repoUrl: string,
      branch: string,
      directory: string | undefined,
      content: string,
    ) => {
      remoteRepoContent.set(`${repoUrl}|${branch}|${directory ?? "."}`, content);
    };

    const { service, skillDB } = createService({
      materializeGitSkill: async (input) => {
        const key = `${input.repoUrl}|${input.branch ?? ""}|${input.directory ?? "."}`;
        const content = remoteRepoContent.get(key);
        if (content === undefined) {
          throw new Error(`SKILL.md not found in directory: ${input.directory ?? "."}`);
        }
        const repoPath = path.join(input.stagingRoot, "git-skill");
        fs.mkdirSync(repoPath, { recursive: true });
        fs.writeFileSync(path.join(repoPath, "SKILL.md"), content, "utf8");
        return {
          repoPath,
          resolvedDirectory: input.directory ?? ".",
        };
      },
    });

    interface SlashBranchCase {
      label: string;
      repoUrl: string;
      sourceUrl: string;
      sourceBranch?: string;
      sourceDirectory?: string;
      expectedRef: string;
      expectedPath: string | undefined;
      collidingSubdirContent?: string;
      v1Content: string;
      v2Content: string;
    }

    const cases: SlashBranchCase[] = [
      {
        label: "root-no-colliding-subdir",
        repoUrl: "https://github.com/acme/slash-root-clean",
        sourceUrl:
          "https://github.com/acme/slash-root-clean/tree/release/stable",
        sourceBranch: "release/stable",
        sourceDirectory: ".",
        expectedRef: "release/stable",
        expectedPath: undefined,
        v1Content:
          "---\nname: root-clean\n---\n# Root Clean\nTop Clean Edition A1.\n",
        v2Content:
          "---\nname: root-clean\n---\n# Root Clean\nTop Clean Edition A2.\n",
      },
      {
        label: "root-with-colliding-stable-subdir",
        repoUrl: "https://github.com/acme/slash-root-colliding",
        sourceUrl:
          "https://github.com/acme/slash-root-colliding/tree/release/stable",
        sourceBranch: "release/stable",
        sourceDirectory: ".",
        expectedRef: "release/stable",
        expectedPath: undefined,
        collidingSubdirContent:
          "---\nname: calendar\n---\n# Calendar\nNested Edition C (must not be installed).\n",
        v1Content:
          "---\nname: root-check\n---\n# Root Check\nTop Edition A1.\n",
        v2Content:
          "---\nname: root-check\n---\n# Root Check\nTop Edition A2.\n",
      },
      {
        label: "slash-branch-real-subdir",
        repoUrl: "https://github.com/acme/slash-subdir",
        sourceUrl:
          "https://github.com/acme/slash-subdir/tree/release/stable/skills/weekly-format",
        sourceBranch: "release/stable",
        sourceDirectory: ".",
        expectedRef: "release/stable",
        expectedPath: "skills/weekly-format",
        v1Content:
          "---\nname: slash-weekly\n---\n# Slash Weekly\nSubdir Edition S1.\n",
        v2Content:
          "---\nname: slash-weekly\n---\n# Slash Weekly\nSubdir Edition S2.\n",
      },
      {
        label: "url-fallback-without-branch-override",
        repoUrl: "https://github.com/acme/slash-url-fallback",
        sourceUrl:
          "https://github.com/acme/slash-url-fallback/tree/release%2Fstable/skills/fallback-tool",
        sourceBranch: undefined,
        sourceDirectory: ".",
        expectedRef: "release/stable",
        expectedPath: "skills/fallback-tool",
        v1Content:
          "---\nname: fallback-tool\n---\n# Fallback Tool\nFallback Edition F1.\n",
        v2Content:
          "---\nname: fallback-tool\n---\n# Fallback Tool\nFallback Edition F2.\n",
      },
    ];

    for (const item of cases) {
      setRemoteSkill(item.repoUrl, item.expectedRef, item.expectedPath, item.v1Content);
      if (item.collidingSubdirContent !== undefined) {
        setRemoteSkill(
          item.repoUrl,
          item.expectedRef,
          "stable",
          item.collidingSubdirContent,
        );
      }

      const authorDir = path.join(tempRoot, `author-${item.label}`);
      fs.mkdirSync(authorDir, { recursive: true });
      fs.writeFileSync(path.join(authorDir, "SKILL.md"), item.v1Content, "utf8");
      const authorSkill = skillDB.create({
        name: item.label,
        description: `Skill for ${item.label}`,
        content: item.v1Content,
        protocol_type: "skill",
        is_favorite: false,
        source_url: item.sourceUrl,
        source_branch: item.sourceBranch,
        source_directory: item.sourceDirectory,
        local_repo_path: authorDir,
      });

      const inspected = await service.inspectPackageForShare({
        kind: "skill",
        assetId: authorSkill.id,
      });
      expect(inspected.github).toMatchObject({
        repoUrl: item.repoUrl,
        branch: item.expectedRef,
      });
      expect(inspected.github?.subpath).toBe(item.expectedPath);

      const published = await service.publishPackageShare({
        kind: "skill",
        assetId: authorSkill.id,
        sourceMode: "github",
        title: `Title ${item.label}`,
        description: `Description for ${item.label}`,
        author: "alice",
        license: "MIT",
        visibility: "public",
      });
      const detailV1 = await service.fetchPackageShareDetail(
        "skill",
        published.record.shareId,
      );
      expect(detailV1.payload.github?.repoUrl).toBe(item.repoUrl);
      expect(detailV1.payload.github?.ref).toBe(item.expectedRef);
      expect(detailV1.payload.github?.packagePath).toBe(item.expectedPath);
      expect(detailV1.payload.readmeExcerpt).toBe(item.v1Content.trim());

      const installedV1 = await service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: true,
      });
      const receiverV1 = skillDB.getById(installedV1.assetId)!;
      const diskV1 = fs.readFileSync(
        path.join(receiverV1.local_repo_path!, "SKILL.md"),
        "utf8",
      );
      expect(receiverV1.source_branch).toBe(item.expectedRef);
      expect(receiverV1.source_directory).toBe(item.expectedPath);
      expect(receiverV1.content).toBe(item.v1Content);
      expect(diskV1).toBe(item.v1Content);

      // Update author package & remote repo to v2, then update receiver in place
      skillDB.update(authorSkill.id, { content: item.v2Content });
      setRemoteSkill(item.repoUrl, item.expectedRef, item.expectedPath, item.v2Content);
      await service.updatePackageShare({
        shareId: published.record.shareId,
        title: `Title ${item.label} v2`,
        description: `Updated description for ${item.label}`,
      });
      const detailV2 = await service.fetchPackageShareDetail(
        "skill",
        published.record.shareId,
      );
      expect(detailV2.payload.github?.ref).toBe(item.expectedRef);
      expect(detailV2.payload.github?.packagePath).toBe(item.expectedPath);
      expect(detailV2.payload.readmeExcerpt).toBe(item.v2Content.trim());

      await service.installCommunityPackage({
        kind: "skill",
        shareId: published.record.shareId,
        confirmedRisk: true,
        mode: "update",
        targetAssetId: receiverV1.id,
      });
      const receiverV2 = skillDB.getById(receiverV1.id)!;
      const diskV2 = fs.readFileSync(
        path.join(receiverV2.local_repo_path!, "SKILL.md"),
        "utf8",
      );
      expect(receiverV2.source_branch).toBe(item.expectedRef);
      expect(receiverV2.source_directory).toBe(item.expectedPath);
      expect(receiverV2.content).toBe(item.v2Content);
      expect(diskV2).toBe(item.v2Content);
    }
  });
});
