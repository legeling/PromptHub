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
  computeShareContentDigest,
  configureRuntimePaths,
  CoreMcpLibraryService,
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
});
