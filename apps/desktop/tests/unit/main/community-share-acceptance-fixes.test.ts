/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  DatabaseAdapter,
  initDatabase,
  PromptDB,
} from "@prompthub/db";
import {
  buildCommunityPackagePublishInput,
  buildStandaloneRuleShareSnapshot,
  computeShareContentDigest,
  configureRuntimePaths,
  CoreMcpLibraryService,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  createRulesWorkspaceService,
  initializeMcpStorage,
  resetRuntimePaths,
  RuleDB,
  SkillDB,
  type CommunityShareLocalStore,
  type RulesWorkspaceService,
} from "@prompthub/core";
import { createMarketEdgeWorker } from "../../../../../services/market-edge/src/worker";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MarketEdgeEnv,
  R2BucketLike,
} from "../../../../../services/market-edge/src/types";
import {
  createCommunityShareDesktopService,
  type CommunityShareDesktopService,
} from "../../../src/main/services/community-share-service";

/**
 * 将内存 SQLite 适配为 Worker 所需 D1 接口。
 *
 * @param sqlite - 内存 SQLite 实例
 * @returns `D1DatabaseLike`
 * @throws {Error} 透传 SQL 执行异常
 */
function createInMemoryD1(sqlite: DatabaseAdapter.Database): D1DatabaseLike {
  const build = (query: string, bindings: unknown[]): D1PreparedStatementLike => ({
    bind: (...values: unknown[]) => build(query, values),
    first: async <T = Record<string, unknown>>(column?: string) => {
      const row = sqlite.get(query, ...bindings) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) {
        return null;
      }
      if (column !== undefined) {
        return (row[column] ?? null) as T | null;
      }
      return row as T;
    },
    all: async <T = Record<string, unknown>>() => ({
      results: sqlite.all(query, ...bindings) as T[],
      success: true,
    }),
    run: async () => {
      const info = sqlite.run(query, ...bindings);
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return { prepare: (query: string) => build(query, []) };
}

describe("communityShare v0.6.5 acceptance fixes", () => {
  let tempRoot: string;
  let workerSqlite: DatabaseAdapter.Database;
  let promptDB: PromptDB;
  let skillDB: SkillDB;
  let mcpLibrary: CoreMcpLibraryService;
  let rulesWorkspace: RulesWorkspaceService;
  let localStore: CommunityShareLocalStore;
  let service: CommunityShareDesktopService;
  let ruleImportsDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-share-e2e-fix-"));
    configureRuntimePaths({ userDataPath: tempRoot });
    const dbPath = path.join(tempRoot, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    initializeMcpStorage({ database: db });
    promptDB = new PromptDB(db);
    skillDB = new SkillDB(db);
    mcpLibrary = new CoreMcpLibraryService();

    const rulesDir = path.join(tempRoot, "data", "rule-files");
    ruleImportsDir = path.join(rulesDir, "community-imports");
    rulesWorkspace = createRulesWorkspaceService({
      getRulesDir: () => rulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformGlobalRulePath: (platform) =>
        path.join(tempRoot, "global-rules", `${platform.id}.md`),
      getPlatformRootDir: (platform) =>
        path.join(tempRoot, "global-platforms", platform.id),
    });

    workerSqlite = new DatabaseAdapter(":memory:");
    const worker = createMarketEdgeWorker();
    const r2: R2BucketLike = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    };
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      MARKET_BUCKET: r2,
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };

    localStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets"),
    });
    service = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      resolveImagesDir: () => path.join(tempRoot, "images"),
      resolveDownloadsDir: () => path.join(tempRoot, "downloads"),
      readRule: rulesWorkspace.readRuleContent,
      saveRule: rulesWorkspace.saveRuleContent,
      listRules: rulesWorkspace.listRuleDescriptors,
      createProjectRule: rulesWorkspace.createProjectRule,
      resolveRuleImportsDir: () => ruleImportsDir,
      fetchFn: async (input, init) =>
        worker.fetch(new Request(String(input), init), env),
    });
  });

  afterEach(() => {
    workerSqlite.close();
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("P1 #1: allows repeated Rule save-as-new imports without project target path collisions", async () => {
    const sourceRoot = path.join(tempRoot, "source-workspace");
    fs.mkdirSync(sourceRoot, { recursive: true });
    const sourceRule = await rulesWorkspace.createProjectRule({
      name: "Shared Engineering Rules",
      rootPath: sourceRoot,
    });
    await rulesWorkspace.saveRuleContent(
      sourceRule.id,
      "# Shared Engineering Rules\nAlways write explicit types.\n",
    );

    const published = await service.publishShare({
      kind: "rule",
      assetId: sourceRule.id,
      title: "Shared Engineering Rules",
      description: "Team baseline rules",
      author: "alice",
      license: "MIT",
      visibility: "public",
    });

    const firstImport = await service.importShare({
      kind: "rule",
      shareId: published.record.shareId,
      mode: "create",
    });
    const secondImport = await service.importShare({
      kind: "rule",
      shareId: published.record.shareId,
      mode: "save-as-new",
    });

    // Simulate an orphan directory already present on disk for the next slot
    const orphanSlotDir = path.join(
      ruleImportsDir,
      "shared-engineering-rules-copy-3",
    );
    fs.mkdirSync(orphanSlotDir, { recursive: true });

    const thirdImport = await service.importShare({
      kind: "rule",
      shareId: published.record.shareId,
      mode: "save-as-new",
    });

    expect(
      new Set([
        firstImport.assetId,
        secondImport.assetId,
        thirdImport.assetId,
      ]).size,
    ).toBe(3);

    const descriptors = await rulesWorkspace.listRuleDescriptors();
    const byId = new Map<string, (typeof descriptors)[number]>(
      descriptors.map((item) => [item.id, item]),
    );
    const firstDesc = byId.get(firstImport.assetId);
    const secondDesc = byId.get(secondImport.assetId);
    const thirdDesc = byId.get(thirdImport.assetId);

    expect(firstDesc?.platformName).toBe("shared-engineering-rules-copy");
    expect(secondDesc?.platformName).toBe("shared-engineering-rules-copy-2");
    expect(thirdDesc?.platformName).toBe("shared-engineering-rules-copy-4");
    expect(
      new Set([
        firstDesc?.projectRootPath,
        secondDesc?.projectRootPath,
        thirdDesc?.projectRootPath,
      ]).size,
    ).toBe(3);

    const thirdContent = await rulesWorkspace.readRuleContent(
      thirdImport.assetId as `project:${string}`,
    );
    expect(thirdContent.content).toContain("Always write explicit types.");
  });

  it("P2 #1: deduplicates colliding MCP server names on create, save-as-new, and update", async () => {
    const tokenValue = ["ghp", "acceptance1234567890abcdef1234"].join("_");
    const original = mcpLibrary.createServer({
      name: "github-mcp",
      displayName: "GitHub MCP",
      description: "GitHub integration server",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: tokenValue },
      enabled: true,
      source: { type: "manual" },
    });

    const published = await service.publishShare({
      kind: "mcp",
      assetId: original.id,
      title: "GitHub MCP",
      description: "GitHub integration server",
      author: "bob",
      license: "MIT",
      visibility: "public",
    });

    // Importing when "github-mcp" already exists locally must auto-deduplicate
    const firstImport = await service.importShare({
      kind: "mcp",
      shareId: published.record.shareId,
      mode: "create",
      mcpEnvValues: { GITHUB_TOKEN: tokenValue },
    });
    const firstServer = mcpLibrary.getServer(firstImport.assetId);
    expect(firstServer?.name).toBe("github-mcp-copy");
    expect(firstServer?.displayName).toBe("GitHub MCP (副本)");

    // Consecutive save-as-new must increment cleanly to -copy-2
    const secondImport = await service.importShare({
      kind: "mcp",
      shareId: published.record.shareId,
      mode: "save-as-new",
      mcpEnvValues: { GITHUB_TOKEN: tokenValue },
    });
    const secondServer = mcpLibrary.getServer(secondImport.assetId);
    expect(secondServer?.name).toBe("github-mcp-copy-2");
    expect(secondServer?.displayName).toBe("GitHub MCP (副本 2)");

    // Updating the copied server while original still owns "github-mcp" must succeed
    const updatedImport = await service.importShare({
      kind: "mcp",
      shareId: published.record.shareId,
      mode: "update",
      targetAssetId: secondImport.assetId,
      mcpEnvValues: { GITHUB_TOKEN: tokenValue },
    });
    expect(updatedImport.assetId).toBe(secondImport.assetId);
    expect(mcpLibrary.getServer(secondImport.assetId)?.name).toBe(
      "github-mcp-copy-2",
    );
  });

  it("P1 #2: computes live hasPendingChanges across Prompt, MCP, Rule, legacy records, and deleted assets", async () => {
    const prompt = promptDB.create({
      title: "Review Prompt",
      description: "Reviews pull requests",
      userPrompt: "Review {{file}} for correctness.",
      tags: ["review"],
    });
    const secretA = ["ghp", "firstsecret1234567890abcdef123"].join("_");
    const secretB = ["ghp", "rotatedsecret1234567890abcdef1"].join("_");
    const mcp = mcpLibrary.createServer({
      name: "docs-mcp",
      displayName: "Docs MCP",
      description: "Documentation search",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@example/docs-mcp"],
      env: { API_TOKEN: secretA },
      enabled: true,
      source: { type: "manual" },
    });
    const ruleRoot = path.join(tempRoot, "drift-rule-workspace");
    fs.mkdirSync(ruleRoot, { recursive: true });
    const rule = await rulesWorkspace.createProjectRule({
      name: "Drift Rule",
      rootPath: ruleRoot,
    });
    await rulesWorkspace.saveRuleContent(rule.id, "# Rule v1\nStay focused.\n");

    const promptPub = await service.publishShare({
      kind: "prompt",
      assetId: prompt.id,
      title: "Custom Public Prompt Title",
      description: "Custom public description",
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const mcpPub = await service.publishShare({
      kind: "mcp",
      assetId: mcp.id,
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const rulePub = await service.publishShare({
      kind: "rule",
      assetId: rule.id,
      title: "Team Rule Pack",
      description: "Custom rule description",
      tags: ["ts", "rules"],
      author: "alice",
      license: "MIT",
      visibility: "public",
    });

    expect(promptPub.record.hasPendingChanges).toBe(false);
    expect(mcpPub.record.hasPendingChanges).toBe(false);
    expect(rulePub.record.hasPendingChanges).toBe(false);

    // Immediately after publishing (even with custom metadata), all 3 must report no drift
    const initialRecords = await service.listLocalRecords();
    const initialById = new Map(initialRecords.map((r) => [r.shareId, r]));
    expect(initialById.get(promptPub.record.shareId)?.hasPendingChanges).toBe(
      false,
    );
    expect(initialById.get(mcpPub.record.shareId)?.hasPendingChanges).toBe(false);
    expect(initialById.get(rulePub.record.shareId)?.hasPendingChanges).toBe(
      false,
    );

    // Rotating only a redacted MCP secret must NOT trigger drift
    mcpLibrary.updateServer(mcp.id, {
      name: mcp.name,
      displayName: mcp.displayName,
      description: mcp.description,
      transport: mcp.transport,
      command: mcp.command,
      args: mcp.args,
      env: { API_TOKEN: secretB },
      enabled: true,
    });
    const afterSecretRotate = await service.listLocalRecords();
    expect(
      afterSecretRotate.find((r) => r.shareId === mcpPub.record.shareId)
        ?.hasPendingChanges,
    ).toBe(false);

    // Editing Prompt content, MCP args, and Rule content must all flip hasPendingChanges to true
    promptDB.update(prompt.id, {
      userPrompt: "Review {{file}} for correctness and edge cases.",
    });
    mcpLibrary.updateServer(mcp.id, {
      name: mcp.name,
      displayName: mcp.displayName,
      description: mcp.description,
      transport: mcp.transport,
      command: mcp.command,
      args: ["-y", "@example/docs-mcp", "--strict"],
      env: { API_TOKEN: secretB },
      enabled: true,
    });
    await rulesWorkspace.saveRuleContent(
      rule.id,
      "# Rule v2\nStay focused and test thoroughly.\n",
    );

    const driftedRecords = await service.listLocalRecords();
    const driftedById = new Map(driftedRecords.map((r) => [r.shareId, r]));
    expect(driftedById.get(promptPub.record.shareId)?.hasPendingChanges).toBe(
      true,
    );
    expect(driftedById.get(mcpPub.record.shareId)?.hasPendingChanges).toBe(true);
    expect(driftedById.get(rulePub.record.shareId)?.hasPendingChanges).toBe(true);

    // prepareShare.existingShare must also preserve live hasPendingChanges
    const preparedPrompt = await service.prepareShare({
      kind: "prompt",
      assetId: prompt.id,
    });
    expect(preparedPrompt.existingShare?.hasPendingChanges).toBe(true);

    // Updating all 3 shares must reset hasPendingChanges back to false
    const promptUpdated = await service.updateShare({
      shareId: promptPub.record.shareId,
    });
    const mcpUpdated = await service.updateShare({
      shareId: mcpPub.record.shareId,
    });
    const ruleUpdated = await service.updateShare({
      shareId: rulePub.record.shareId,
    });
    expect(promptUpdated.record.hasPendingChanges).toBe(false);
    expect(mcpUpdated.record.hasPendingChanges).toBe(false);
    expect(ruleUpdated.record.hasPendingChanges).toBe(false);

    const syncedRecords = await service.listLocalRecords();
    for (const record of syncedRecords) {
      expect(record.hasPendingChanges).toBe(false);
    }

    // Legacy record without sourceDigest falls back to contentDigest comparison
    const legacyPrompt = promptDB.create({
      title: "Legacy Prompt",
      description: "Legacy desc",
      userPrompt: "Original legacy body",
      tags: ["legacy"],
    });
    const legacyDigest = computeShareContentDigest(
      "Legacy Prompt",
      "Legacy desc",
      "MIT",
      {
        kind: "prompt",
        promptType: "text",
        content: "Original legacy body",
        systemPrompt: undefined,
        variables: [],
        tags: ["legacy"],
      },
    );
    localStore.upsertAuthoredRecord(
      {
        shareId: "ab23cd45ef67",
        kind: "prompt",
        assetId: legacyPrompt.id,
        version: 1,
        visibility: "public",
        title: "Legacy Prompt",
        author: "alice",
        license: "MIT",
        shareUrl: "https://market.example.com/s/prompt/ab23cd45ef67",
        deepLinkUrl: "prompthub://share/prompt/ab23cd45ef67",
        serviceOrigin: "https://market.example.com",
        contentDigest: legacyDigest,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      "legacy-token-placeholder",
    );

    const legacyUnchanged = await service.listLocalRecords();
    expect(
      legacyUnchanged.find((r) => r.shareId === "ab23cd45ef67")
        ?.hasPendingChanges,
    ).toBe(false);

    promptDB.update(legacyPrompt.id, { userPrompt: "Modified legacy body" });
    const legacyDrifted = await service.listLocalRecords();
    expect(
      legacyDrifted.find((r) => r.shareId === "ab23cd45ef67")
        ?.hasPendingChanges,
    ).toBe(true);

    // Deleting a local asset must safely fall back to hasPendingChanges: false without failing the list
    promptDB.delete(prompt.id);
    const afterDelete = await service.listLocalRecords();
    expect(afterDelete).toHaveLength(4);
    expect(
      afterDelete.find((r) => r.shareId === promptPub.record.shareId)
        ?.hasPendingChanges,
    ).toBe(false);
    expect(
      afterDelete.find((r) => r.shareId === "ab23cd45ef67")?.hasPendingChanges,
    ).toBe(true);
  });

  it("CLI-SHARE-071 P1 #3: Desktop lists, detects drift on, and updates CLI direct file:/path: shares across Rule, Skill, and Plugin (GitHub & ZIP)", async () => {
    const cliFetch: typeof fetch = async (input, init) => {
      const worker = createMarketEdgeWorker();
      const env: MarketEdgeEnv = {
        SHARES_DB: createInMemoryD1(workerSqlite),
        MARKET_BUCKET: {
          get: async () => null,
          put: async () => undefined,
          delete: async () => undefined,
        },
        SHARE_PUBLIC_BASE_URL: "https://market.example.com",
      };
      return worker.fetch(new Request(String(input), init), env);
    };
    const cliClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore,
      fetchFn: cliFetch,
    });

    // 1. Standalone CLI rule file (`file:<absPath>`)
    const ruleFilePath = path.join(tempRoot, "cli-direct-rule.mdc");
    fs.writeFileSync(ruleFilePath, "# Direct Rule v1\nPrefer clarity.\n", "utf8");
    const ruleAssetId = `file:${ruleFilePath}`;
    const ruleSnap = buildStandaloneRuleShareSnapshot({
      assetId: ruleAssetId,
      fileName: "cli-direct-rule.mdc",
      content: "# Direct Rule v1\nPrefer clarity.\n",
      targetFormat: "cursor",
      title: "Direct CLI Rule",
      description: "Preserved rule description",
      author: "cli-user",
      license: "MIT",
      visibility: "public",
      tags: ["direct", "rule"],
    });
    const ruleBaseline = buildStandaloneRuleShareSnapshot({
      assetId: ruleAssetId,
      fileName: "cli-direct-rule.mdc",
      content: "# Direct Rule v1\nPrefer clarity.\n",
      targetFormat: "cursor",
      license: "MIT",
      visibility: "public",
    });
    const pubRule = await cliClient.publishShare({
      kind: "rule",
      assetId: ruleAssetId,
      title: ruleSnap.title,
      description: ruleSnap.description,
      author: ruleSnap.author,
      license: ruleSnap.license,
      visibility: ruleSnap.visibility,
      payload: ruleSnap.payload,
      media: [],
      redactions: [],
      sourceDigest: ruleBaseline.contentDigest,
    });

    // 2. Standalone CLI Skill directories (ZIP & GitHub)
    const skillZipDir = path.join(tempRoot, "cli-skill-zip");
    fs.mkdirSync(skillZipDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillZipDir, "SKILL.md"),
      "---\nname: cli-skill-zip\ndescription: Local ZIP skill\n---\n# v1\n",
      "utf8",
    );
    const pubSkillZip = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "skill",
        assetId: `path:${skillZipDir}`,
        name: "cli-skill-zip",
        description: "Local ZIP skill",
        packageDir: skillZipDir,
        license: "MIT",
        visibility: "public",
        tags: ["zip"],
      }).publishInput,
    );

    const skillGhDir = path.join(tempRoot, "cli-skill-gh");
    fs.mkdirSync(skillGhDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillGhDir, "SKILL.md"),
      "---\nname: cli-skill-gh\ndescription: Local GH skill\nrepository: https://github.com/octocat/cli-skill-gh\n---\n# v1\n",
      "utf8",
    );
    const pubSkillGh = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "skill",
        assetId: `path:${skillGhDir}`,
        name: "cli-skill-gh",
        description: "Local GH skill",
        packageDir: skillGhDir,
        sourceUrl: "https://github.com/octocat/cli-skill-gh",
        license: "Apache-2.0",
        visibility: "public",
        tags: ["gh"],
      }).publishInput,
    );

    // 3. Standalone CLI Plugin directories (ZIP & GitHub)
    const pluginZipDir = path.join(tempRoot, "cli-plugin-zip");
    fs.mkdirSync(path.join(pluginZipDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginZipDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "cli-plugin-zip", version: "1.0.0", description: "ZIP plugin" }),
      "utf8",
    );
    const pubPluginZip = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "plugin",
        assetId: `path:${pluginZipDir}`,
        name: "cli-plugin-zip",
        description: "ZIP plugin",
        packageDir: pluginZipDir,
        license: "MIT",
        visibility: "public",
        tags: ["plugin-zip"],
      }).publishInput,
    );

    const pluginGhDir = path.join(tempRoot, "cli-plugin-gh");
    fs.mkdirSync(path.join(pluginGhDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginGhDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "cli-plugin-gh",
        version: "1.0.0",
        description: "GH plugin",
        repository: "https://github.com/octocat/cli-plugin-gh",
      }),
      "utf8",
    );
    const pubPluginGh = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "plugin",
        assetId: `path:${pluginGhDir}`,
        name: "cli-plugin-gh",
        description: "GH plugin",
        packageDir: pluginGhDir,
        sourceUrl: "https://github.com/octocat/cli-plugin-gh",
        license: "CC-BY-4.0",
        visibility: "public",
        tags: ["plugin-gh"],
      }).publishInput,
    );

    // Before modifying any files on disk, all 5 direct shares must report hasPendingChanges === false
    const listedBeforeEdit = await service.listLocalRecords();
    expect(listedBeforeEdit).toHaveLength(5);
    expect(
      listedBeforeEdit.every(
        (r) => !("token" in (r as unknown as Record<string, unknown>)),
      ),
    ).toBe(true);
    for (const shareId of [
      pubRule.record.shareId,
      pubSkillZip.record.shareId,
      pubSkillGh.record.shareId,
      pubPluginZip.record.shareId,
      pubPluginGh.record.shareId,
    ]) {
      expect(
        listedBeforeEdit.find((r) => r.shareId === shareId)?.hasPendingChanges,
      ).toBe(false);
    }

    // Modify standalone rule and all 4 standalone packages on disk -> Desktop listLocalRecords detects drift on ALL 5
    fs.writeFileSync(ruleFilePath, "# Direct Rule v2\nUpdated via disk.\n", "utf8");
    fs.writeFileSync(
      path.join(skillZipDir, "SKILL.md"),
      "---\nname: cli-skill-zip\ndescription: Local ZIP skill\n---\n# v2\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(skillGhDir, "SKILL.md"),
      "---\nname: cli-skill-gh\ndescription: Local GH skill\nrepository: https://github.com/octocat/cli-skill-gh\n---\n# v2\n",
      "utf8",
    );
    fs.writeFileSync(path.join(pluginZipDir, "README.md"), "# Updated plugin zip\n", "utf8");
    fs.writeFileSync(path.join(pluginGhDir, "README.md"), "# Updated plugin gh\n", "utf8");

    const listedAfterEdit = await service.listLocalRecords();
    for (const shareId of [
      pubRule.record.shareId,
      pubSkillZip.record.shareId,
      pubSkillGh.record.shareId,
      pubPluginZip.record.shareId,
      pubPluginGh.record.shareId,
    ]) {
      expect(
        listedAfterEdit.find((r) => r.shareId === shareId)?.hasPendingChanges,
      ).toBe(true);
    }

    // All 5 direct shares must update cleanly to v2 from Desktop main service
    const updatedRule = await service.updateShare({ shareId: pubRule.record.shareId });
    expect(updatedRule.version).toBe(2);
    expect(updatedRule.record.description).toBe("Preserved rule description");
    expect(updatedRule.record.tags).toEqual(["direct", "rule"]);
    expect(updatedRule.record.hasPendingChanges).toBe(false);

    const updatedSkillZip = await service.updatePackageShare({
      shareId: pubSkillZip.record.shareId,
    });
    expect(updatedSkillZip.version).toBe(2);
    expect(updatedSkillZip.record.packageSourceMode).toBe("zip");

    const updatedSkillGh = await service.updatePackageShare({
      shareId: pubSkillGh.record.shareId,
    });
    expect(updatedSkillGh.version).toBe(2);
    expect(updatedSkillGh.record.packageSourceMode).toBe("github");

    const updatedPluginZip = await service.updatePackageShare({
      shareId: pubPluginZip.record.shareId,
    });
    expect(updatedPluginZip.version).toBe(2);
    expect(updatedPluginZip.record.packageSourceMode).toBe("zip");

    const updatedPluginGh = await service.updatePackageShare({
      shareId: pubPluginGh.record.shareId,
    });
    expect(updatedPluginGh.version).toBe(2);
    expect(updatedPluginGh.record.packageSourceMode).toBe("github");

    // After updating all 5, hasPendingChanges must reset to false for rule and all 4 packages
    const listedAfterUpdate = await service.listLocalRecords();
    for (const shareId of [
      pubRule.record.shareId,
      pubSkillZip.record.shareId,
      pubSkillGh.record.shareId,
      pubPluginZip.record.shareId,
      pubPluginGh.record.shareId,
    ]) {
      expect(
        listedAfterUpdate.find((r) => r.shareId === shareId)?.hasPendingChanges,
      ).toBe(false);
    }

    // Security check preserved: replacing standalone rule file with a symlink must block Desktop update
    if (process.platform !== "win32") {
      const targetFile = path.join(tempRoot, "real-target.md");
      fs.writeFileSync(targetFile, "# Real target\n", "utf8");
      fs.rmSync(ruleFilePath);
      fs.symlinkSync(targetFile, ruleFilePath);
      await expect(
        service.updateShare({ shareId: pubRule.record.shareId }),
      ).rejects.toThrow(/符号链接/);
    }
  });

  it("CLI-SHARE-071 P1 #1 (round 2): prevents duplicate publishes in both directions when CLI and Desktop queue on the same asset lock", async () => {
    const prompt = promptDB.create({
      title: "Cross-End Dedupe Prompt",
      description: "Shared concurrently",
      userPrompt: "Review {{target}} safely.",
      tags: ["cross-end"],
    });
    const skillDir = path.join(tempRoot, "cross-end-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: cross-end-skill\ndescription: Concurrent ZIP skill\n---\n# Body\n",
      "utf8",
    );
    const managedSkill = skillDB.create({
      name: "cross-end-skill",
      description: "Concurrent ZIP skill",
      protocol_type: "skill",
      local_repo_path: skillDir,
      content: "---\nname: cross-end-skill\ndescription: Concurrent ZIP skill\n---\n# Body\n",
      is_favorite: false,
    });

    const worker = createMarketEdgeWorker();
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      MARKET_BUCKET: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      },
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };

    let postCount = 0;
    const delayedFetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? "GET") === "POST") {
        postCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return worker.fetch(new Request(String(input), init), env);
    };

    const delayedService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      resolveImagesDir: () => path.join(tempRoot, "images"),
      resolveDownloadsDir: () => path.join(tempRoot, "downloads"),
      readRule: rulesWorkspace.readRuleContent,
      saveRule: rulesWorkspace.saveRuleContent,
      listRules: rulesWorkspace.listRuleDescriptors,
      createProjectRule: rulesWorkspace.createProjectRule,
      resolveRuleImportsDir: () => ruleImportsDir,
      fetchFn: delayedFetch,
    });

    const cliClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore,
      fetchFn: delayedFetch,
    });

    // Direction 1 (Prompt): CLI holds asset lock first, Desktop queues behind it -> Desktop must reject inside lock with 0 extra POST
    const cliPromptFirst = localStore.withAssetLock!("prompt", prompt.id, async () => {
      return cliClient.publishShare({
        kind: "prompt",
        assetId: prompt.id,
        title: prompt.title,
        description: prompt.description ?? "",
        author: "cli-user",
        license: "MIT",
        visibility: "public",
        payload: {
          kind: "prompt",
          promptType: "text",
          content: prompt.userPrompt,
          variables: [],
          tags: ["cross-end"],
        },
        media: [],
        redactions: [],
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const desktopPromptSecond = delayedService.publishShare({
      kind: "prompt",
      assetId: prompt.id,
      author: "desktop-user",
      license: "MIT",
      visibility: "public",
    });

    const [p1, p2] = await Promise.allSettled([cliPromptFirst, desktopPromptSecond]);
    expect(p1.status).toBe("fulfilled");
    expect(p2.status).toBe("rejected");
    if (p2.status === "rejected") {
      expect(String(p2.reason)).toMatch(/already published/i);
    }
    expect(postCount).toBe(1);
    expect(
      localStore.listPublicRecords().filter((r) => r.kind === "prompt"),
    ).toHaveLength(1);

    // Direction 2 (ZIP Skill): CLI holds asset lock first, Desktop publishPackageShare queues behind it -> Desktop must reject inside lock
    const skillInput = buildCommunityPackagePublishInput({
      kind: "skill",
      assetId: managedSkill.id,
      name: managedSkill.name,
      description: managedSkill.description ?? "",
      packageDir: skillDir,
      license: "MIT",
      visibility: "public",
      tags: ["zip"],
    }).publishInput;
    const cliSkillFirst = localStore.withAssetLock!("skill", managedSkill.id, async () => {
      return cliClient.publishPackageShare(skillInput);
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const desktopSkillSecond = delayedService.publishPackageShare({
      kind: "skill",
      assetId: managedSkill.id,
      author: "desktop-user",
      license: "MIT",
      visibility: "public",
    });

    const [s1, s2] = await Promise.allSettled([cliSkillFirst, desktopSkillSecond]);
    expect(s1.status).toBe("fulfilled");
    expect(s2.status).toBe("rejected");
    if (s2.status === "rejected") {
      expect(String(s2.reason)).toMatch(/already published/i);
    }
    expect(postCount).toBe(2);
    expect(
      localStore.listPublicRecords().filter((r) => r.kind === "skill"),
    ).toHaveLength(1);
  });

  it("CLI-SHARE-071 P2 (round 3): preserves source package defaultTags on first bare Desktop update from legacy ledger records while honoring explicit empty tags", async () => {
    const cliFetch: typeof fetch = async (input, init) => {
      const worker = createMarketEdgeWorker();
      const env: MarketEdgeEnv = {
        SHARES_DB: createInMemoryD1(workerSqlite),
        MARKET_BUCKET: {
          get: async () => null,
          put: async () => undefined,
          delete: async () => undefined,
        },
        SHARE_PUBLIC_BASE_URL: "https://market.example.com",
      };
      return worker.fetch(new Request(String(input), init), env);
    };
    const cliClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore,
      fetchFn: cliFetch,
    });

    const skillDir = path.join(tempRoot, "legacy-tagged-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: legacy-tagged-skill\ndescription: Legacy skill desc\ntags:\n  - legacy-skill-tag\n---\n# Body\n",
      "utf8",
    );
    const pluginDir = path.join(tempRoot, "legacy-tagged-plugin");
    fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "legacy-tagged-plugin",
        version: "1.0.0",
        description: "Legacy plugin desc",
        tags: ["legacy-plugin-tag"],
        repository: "https://github.com/octocat/legacy-tagged-plugin",
      }),
      "utf8",
    );

    const pubSkill = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "skill",
        assetId: `path:${skillDir}`,
        name: "legacy-tagged-skill",
        description: "Legacy skill desc",
        packageDir: skillDir,
        license: "MIT",
        visibility: "public",
        tags: ["legacy-skill-tag"],
      }).publishInput,
    );
    const pubPlugin = await cliClient.publishPackageShare(
      buildCommunityPackagePublishInput({
        kind: "plugin",
        assetId: `path:${pluginDir}`,
        name: "legacy-tagged-plugin",
        description: "Legacy plugin desc",
        packageDir: pluginDir,
        sourceUrl: "https://github.com/octocat/legacy-tagged-plugin",
        license: "MIT",
        visibility: "public",
        tags: ["legacy-plugin-tag"],
      }).publishInput,
    );

    // Strip description & tags from the on-disk ledger to replicate a real legacy (ba0ba6a89) ledger file
    const ledgerPath = localStore.getFilePath();
    const rawLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as {
      authored: Array<Record<string, unknown>>;
      [key: string]: unknown;
    };
    for (const entry of rawLedger.authored) {
      delete entry.description;
      delete entry.tags;
    }
    fs.writeFileSync(ledgerPath, `${JSON.stringify(rawLedger, null, 2)}\n`, "utf8");

    // First bare Desktop update must preserve source package defaultTags & description
    const updatedSkill = await service.updatePackageShare({
      shareId: pubSkill.record.shareId,
    });
    expect(updatedSkill.version).toBe(2);
    expect(updatedSkill.record.description).toBe("Legacy skill desc");
    expect(updatedSkill.record.tags).toEqual(["legacy-skill-tag"]);

    const updatedPlugin = await service.updatePackageShare({
      shareId: pubPlugin.record.shareId,
    });
    expect(updatedPlugin.version).toBe(2);
    expect(updatedPlugin.record.description).toBe("Legacy plugin desc");
    expect(updatedPlugin.record.tags).toEqual(["legacy-plugin-tag"]);

    // Explicitly clearing tags to [] must still stay [] on subsequent bare update
    const clearedSkill = await service.updatePackageShare({
      shareId: pubSkill.record.shareId,
      tags: [],
    });
    expect(clearedSkill.record.tags).toEqual([]);
    const bareAfterClear = await service.updatePackageShare({
      shareId: pubSkill.record.shareId,
    });
    expect(bareAfterClear.record.tags).toEqual([]);
  });
});
