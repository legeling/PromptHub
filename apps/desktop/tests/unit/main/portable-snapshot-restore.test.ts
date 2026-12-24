/**
 * @vitest-environment node
 */
import fs from "fs";
import crypto from "crypto";
import os from "os";
import path from "path";

import {
  createPortableSnapshot,
  createRendererPersistenceStore,
  AgentSettingsRepository,
  materializeCanonicalStorageShadow,
  PROMPT_MEDIA_SKIP_REASON_ENOENT,
  stageCanonicalStorageDatabase,
  readPromptCanonicalGraph,
  readRuleResourceBundle,
  readPluginResourceBundle,
  encodeCanonicalResourceDirectory,
  materializeGenerationResourceBundle,
  readGenerationResourceBundle,
  readContentAddressedObject,
  writeRuntimeLayoutState,
} from "@prompthub/core";
import { createWorkspaceSnapshot } from "@prompthub/core/workspace-snapshot";
import {
  DatabaseAdapter,
  FolderDB,
  PromptDB,
  RuleDB,
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  recordCurrentDatabaseMigration,
  recordCurrentLegacySchemaMigrations,
} from "@prompthub/db";
import type { GenerationBatchManifest, Prompt } from "@prompthub/shared/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { zipSync } from "fflate";
import { GenerationDB } from "@prompthub/db";
import { migrateGenerationSqliteV1 } from "@prompthub/core/migrations/generation-sqlite-v1";

import {
  restorePortableLogicalSnapshot,
  restorePortableSnapshotArchive,
} from "../../../src/main/services/portable-snapshot-restore";

const encryption = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.from(""),
  decryptString: () => "",
};

function prompt(id: string, title: string): Prompt {
  return {
    id,
    title,
    userPrompt: title,
    variables: [],
    tags: [],
    images: [],
    videos: [],
    isFavorite: false,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 0,
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

function seedGeneration(root: string, content: string, id = "batch-1"): void {
  const bytes = Buffer.from(content);
  const source = path.join(root, `${id}.png`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(source, bytes);
  const timestamp = "2026-08-11T00:00:00.000Z";
  const manifest: GenerationBatchManifest = {
    kind: "prompthub-generation-batch",
    version: 1,
    id,
    title: "Portable output",
    status: "succeeded",
    resolvedPrompt: "Fixture",
    model: { id: "model", provider: "openai", model: "fixture" },
    parameters: {},
    targetCount: 1,
    slots: [
      {
        index: 0,
        status: "succeeded",
        output: {
          id: "output-1",
          slotIndex: 0,
          fileName: "output.png",
          mimeType: "image/png",
          byteSize: bytes.length,
          sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
          createdAt: timestamp,
          favorite: true,
        },
      },
    ],
    counts: {
      total: 1,
      pending: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: timestamp,
  };
  materializeGenerationResourceBundle({
    bundlePath: path.join(root, "data", "generations", id),
    objectsRoot: path.join(root, "data", "assets", "objects"),
    manifest,
    outputSources: { "output.png": source },
  });
}

describe("portable snapshot restore", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function createActiveRoot(): string {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-portable-restore-"),
    );
    roots.push(root);
    fs.mkdirSync(path.join(root, "data", "prompts"), { recursive: true });
    fs.mkdirSync(path.join(root, "cache"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "data", "prompts", "old.json"),
      "old projection",
    );
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
    );
    try {
      database.exec(SCHEMA_TABLES);
      database.exec(SCHEMA_INDEXES);
      recordCurrentDatabaseMigration(database, 0);
      recordCurrentLegacySchemaMigrations(database);
      createRendererPersistenceStore({ database, rootPath: root, encryption });
      new PromptDB(database).insertPromptDirect(prompt("old", "Old"));
      new PromptDB(database).insertVersionDirect({
        id: "old-version",
        promptId: "old",
        version: 1,
        userPrompt: "Old",
        variables: [],
        createdAt: "2026-08-11T00:00:00.000Z",
      });
    } finally {
      database.close();
    }
    return root;
  }

  function packDirectoryToZip(directoryPath: string, archivePath: string): void {
    const files: Record<string, Uint8Array> = {};
    const visit = (currentDir: string, prefix = ""): void => {
      for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        let relativePath = entry.name;
        if (prefix.length > 0) {
          relativePath = `${prefix}/${entry.name}`;
        }
        const absolutePath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          visit(absolutePath, relativePath);
        } else {
          files[relativePath] = fs.readFileSync(absolutePath);
        }
      }
    };
    visit(directoryPath);
    fs.writeFileSync(archivePath, zipSync(files));
  }

  function createArchive(
    root: string,
    payload: Record<string, unknown>,
    options: {
      generationFile?: string;
      orphanCanonical?: boolean;
      includeMedia?: boolean;
    } = {},
  ): string {
    const sourceRoot = path.join(root, "portable-source");
    const promptProjection = path.join(sourceRoot, "data", "prompts");
    fs.mkdirSync(promptProjection, { recursive: true });
    fs.writeFileSync(path.join(promptProjection, "new.json"), "new projection");
    const snapshotPath = path.join(root, "portable-snapshot");
    const generationPath = path.join(sourceRoot, "data", "generations");
    if (options.generationFile) {
      seedGeneration(sourceRoot, options.generationFile);
    }
    const canonicalPath = path.join(sourceRoot, "canonical");
    if (options.orphanCanonical) {
      fs.mkdirSync(canonicalPath, { recursive: true });
      fs.writeFileSync(path.join(canonicalPath, "orphan.json"), "{}");
    }
    createPortableSnapshot({
      sourceRoot,
      destinationPath: snapshotPath,
      scopes: [
        {
          id: "prompts",
          sourcePath: promptProjection,
          archivePath: "data/prompts",
        },
        ...(options.generationFile
          ? [
              {
                id: "generations",
                sourcePath: generationPath,
                archivePath: "data/generations",
              },
              {
                id: "generation-objects",
                sourcePath: path.join(sourceRoot, "data", "assets", "objects"),
                archivePath: "data/assets/objects",
              },
            ]
          : []),
        ...(options.orphanCanonical
          ? [
              {
                id: "canonical",
                sourcePath: canonicalPath,
                archivePath: "canonical",
              },
            ]
          : []),
      ],
      generatedFiles: [
        {
          archivePath: "import-with-prompthub.json",
          scope: "logical",
          content: Buffer.from(
            JSON.stringify({
              kind: "prompthub-export",
              exportedAt: "2026-08-11T00:00:00.000Z",
              scope: {
                prompts: true,
                folders: true,
                versions: Boolean(options.includeMedia),
                images: Boolean(options.includeMedia),
                videos: Boolean(options.includeMedia),
                aiConfig: false,
                settings: false,
                rules: false,
                skills: false,
                mcp: false,
                plugins: false,
                agents: false,
              },
              payload,
            }),
          ),
        },
      ],
      operationId: "portable-restore-test",
    });
    const archivePath = path.join(root, "portable.zip");
    packDirectoryToZip(snapshotPath, archivePath);
    return archivePath;
  }

  function createCanonicalMismatchArchive(root: string): string {
    const sourceRoot = path.join(root, "canonical-mismatch-source");
    const canonicalPath = path.join(sourceRoot, "canonical");
    materializeCanonicalStorageShadow({
      targetPath: canonicalPath,
      prompts: {
        prompts: [],
        promptVersions: [],
        folders: [],
        promptRelations: [],
        outputFormatItems: [],
      },
    });
    const catalogPath = path.join(sourceRoot, "catalog.db");
    const staged = stageCanonicalStorageDatabase(canonicalPath, catalogPath);
    fs.rmSync(catalogPath, { force: true });
    const consistencyId = crypto
      .createHash("sha256")
      .update(`${staged.promptGraphHash}:${staged.resourceCatalogHash}`)
      .digest("hex");
    const logical = {
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: true,
        folders: true,
        versions: true,
        images: true,
        videos: true,
        aiConfig: true,
        settings: true,
        rules: true,
        skills: true,
        mcp: true,
        plugins: true,
        agents: true,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [],
        folders: [],
        versions: [],
        promptRelations: [],
        outputFormatItems: [],
        skills: [],
        skillVersions: [],
        rules: [],
        mcpLibrary: {
          kind: "prompthub-mcp-library",
          version: 1,
          updatedAt: "2026-08-11T00:00:00.000Z",
          servers: [
            {
              id: "stale-server",
              name: "stale-server",
              displayName: "Stale server",
              transport: "stdio",
              command: "stale",
              enabled: true,
              source: { type: "manual" },
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          bindings: [],
        },
        pluginLibrary: {
          kind: "prompthub-plugin-library",
          version: 1,
          updatedAt: "2026-08-11T00:00:00.000Z",
          plugins: [],
        },
        agentManagement: {
          version: 1,
          providerProfiles: [],
          snapshots: [],
        },
        aiConfig: {},
        settings: { state: {} },
      },
    };
    const snapshotPath = path.join(root, "canonical-mismatch-snapshot");
    createPortableSnapshot({
      sourceRoot,
      destinationPath: snapshotPath,
      scopes: [
        {
          id: "canonical",
          sourcePath: canonicalPath,
          archivePath: "canonical",
        },
      ],
      generatedFiles: [
        {
          archivePath: "canonical-checkpoint.json",
          scope: "canonical",
          content: Buffer.from(
            JSON.stringify({
              kind: "prompthub-canonical-storage-checkpoint",
              version: 1,
              createdAt: "2026-08-11T00:00:00.000Z",
              consistencyId,
              canonicalPath: "canonical",
              catalogPath: "catalog/prompthub.db",
              catalogByteSize: 0,
              catalogSha256: "0".repeat(64),
              promptGraphHash: staged.promptGraphHash,
              resourceCatalogHash: staged.resourceCatalogHash,
              resourceCount: staged.resourceCount,
              domainCounts: staged.domainCounts,
            }),
          ),
        },
        {
          archivePath: "import-with-prompthub.json",
          scope: "logical",
          content: Buffer.from(JSON.stringify(logical)),
        },
      ],
    });
    const archivePath = path.join(root, "canonical-mismatch.zip");
    packDirectoryToZip(snapshotPath, archivePath);
    return archivePath;
  }

  it("publishes the verified database and files as one recoverable set", async () => {
    const root = createActiveRoot();
    const archivePath = createArchive(root, {
      version: 1,
      exportedAt: "2026-08-11T00:00:00.000Z",
      prompts: [prompt("new", "New")],
      folders: [],
      versions: [],
    });

    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-success",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result, JSON.stringify(result)).toMatchObject({
      success: true,
      needsRestart: true,
    });
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(database).getAll().map((item) => item.id)).toEqual([
        "new",
      ]);
    } finally {
      database.close();
    }
    expect(
      readPromptCanonicalGraph(path.join(root, "data")).snapshot.prompts,
    ).toMatchObject([prompt("new", "New")]);
    expect(result.recoveryArtifactPath).toBeTruthy();
    expect(
      fs.existsSync(path.join(result.recoveryArtifactPath!, "manifest.json")),
    ).toBe(true);
  });

  it("restores verified generation bundles and output bytes when the portable manifest declares the domain", async () => {
    const root = createActiveRoot();
    seedGeneration(root, "old generation", "old-batch");
    const archivePath = createArchive(
      root,
      {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [prompt("new", "New")],
        folders: [],
        versions: [],
      },
      { generationFile: "new generation" },
    );

    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-generations",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result.success, JSON.stringify(result)).toBe(true);
    const objectsRoot = path.join(root, "data", "assets", "objects");
    const resource = readGenerationResourceBundle(
      path.join(root, "data", "generations", "batch-1"),
      objectsRoot,
    );
    expect(resource.manifest.id).toBe("batch-1");
    expect(resource.outputs).toHaveLength(1);
    const output = resource.outputs[0];
    expect(
      fs.readFileSync(
        readContentAddressedObject(objectsRoot, output.sha256).path,
      ),
    ).toEqual(Buffer.from("new generation"));
    expect(
      fs.existsSync(path.join(root, "data", "generations", "old-batch")),
    ).toBe(false);
    const databasePath = path.join(root, "data", "prompthub.db");
    const database = new DatabaseAdapter(databasePath);
    try {
      expect(new GenerationDB(database).get("batch-1")).toEqual(
        resource.manifest,
      );
      migrateGenerationSqliteV1(database, { rootPath: root, databasePath });
      expect(new GenerationDB(database).list()).toEqual([resource.manifest]);
      expect(
        fs.readFileSync(
          path.join(
            root,
            "data",
            "generations",
            "assets",
            "batch-1",
            output.fileName,
          ),
        ),
      ).toEqual(Buffer.from("new generation"));
      expect(
        fs.existsSync(path.join(root, "data", "generations", "batch-1")),
      ).toBe(false);
    } finally {
      database.close();
    }
  });

  it("keeps active state unchanged when candidate validation fails", async () => {
    const root = createActiveRoot();
    const archivePath = createArchive(root, {
      version: 1,
      exportedAt: "2026-08-11T00:00:00.000Z",
      prompts: [prompt("new", "New")],
      folders: [],
      versions: [],
      promptRelations: [
        {
          id: "bad-relation",
          sourcePromptId: "new",
          targetPromptId: "missing",
          relationType: "related",
          createdAt: "2026-08-11T00:00:00.000Z",
        },
      ],
    });

    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-invalid",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result.success).toBe(false);
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(database).getAll().map((item) => item.id)).toEqual([
        "old",
      ]);
    } finally {
      database.close();
    }
    expect(fs.existsSync(path.join(root, "data", "prompts", "old.json"))).toBe(
      true,
    );
  });

  it("rejects an orphaned canonical tree before active mutation", async () => {
    const root = createActiveRoot();
    const archivePath = createArchive(
      root,
      {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [prompt("new", "New")],
        folders: [],
        versions: [],
      },
      { orphanCanonical: true },
    );

    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-orphan-canonical",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result).toMatchObject({ success: false, needsRestart: false });
    expect(result.error).toMatch(/canonical checkpoint manifest/i);
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      {
        readOnly: true,
      },
    );
    expect(new PromptDB(database).getAll().map((item) => item.id)).toEqual([
      "old",
    ]);
    database.close();
  });

  it("rejects a valid canonical tree paired with a stale logical envelope", async () => {
    const root = createActiveRoot();
    const archivePath = createCanonicalMismatchArchive(root);

    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-canonical-mismatch",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result).toMatchObject({ success: false, needsRestart: false });
    expect(result.error).toContain("does not match canonical MCP servers");
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(database).getById("old")?.title).toBe("Old");
    } finally {
      database.close();
    }
  });

  it("fails capacity preflight before extracting or mutating", async () => {
    const root = createActiveRoot();
    const archivePath = createArchive(root, {
      version: 1,
      exportedAt: "2026-08-11T00:00:00.000Z",
      prompts: [prompt("new", "New")],
      folders: [],
      versions: [],
    });
    const result = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: root,
      cacheRoot: path.join(root, "cache"),
      encryption,
      operationId: "restore-no-space",
      getAvailableBytes: () => 0,
    });
    expect(result.error).toMatch(/Insufficient space/);
    expect(
      fs.existsSync(
        path.join(root, "cache", "portable-imports", "restore-no-space"),
      ),
    ).toBe(false);
  });

  it("atomically restores a bounded logical compatibility snapshot", async () => {
    const root = createActiveRoot();
    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: true,
        folders: true,
        versions: false,
        images: false,
        videos: false,
        aiConfig: false,
        settings: true,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [
          {
            ...prompt("logical", "Logical"),
            version: 3,
            currentVersion: 3,
            systemPrompt: "System",
            systemPromptEn: "English system",
            userPromptEn: "English user",
            variables: [
              {
                name: "subject",
                type: "text",
                required: true,
                defaultValue: "SQLite",
              },
            ],
            lastAiResponse: "Saved response",
          },
        ],
        folders: [],
        versions: [],
        settings: {
          state: {
            customPlatformRootPaths: {
              codex: path.join(root, "restored-agent"),
            },
          },
        },
      },
    });

    const result = await restorePortableLogicalSnapshot({
      logicalText,
      activeRoot: root,
      encryption,
      operationId: "logical-success",
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });

    expect(result, JSON.stringify(result)).toMatchObject({
      success: true,
      needsRestart: true,
    });
    expect(result.consistencyId).toMatch(/^[a-f0-9]{64}$/);
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(database).getAll().map((item) => item.id)).toEqual([
        "logical",
      ]);
      expect(new PromptDB(database).getVersions("logical")).toMatchObject([
        {
          promptId: "logical",
          version: 3,
          systemPrompt: "System",
          systemPromptEn: "English system",
          userPrompt: "Logical",
          userPromptEn: "English user",
          variables: [
            {
              name: "subject",
              type: "text",
              required: true,
              defaultValue: "SQLite",
            },
          ],
          aiResponse: "Saved response",
          createdAt: prompt("logical", "Logical").updatedAt,
        },
      ]);
      expect(new PromptDB(database).getVersions("logical")).toHaveLength(1);
      expect(new PromptDB(database).getById("logical")?.currentVersion).toBe(3);
      expect(
        new AgentSettingsRepository(database).read().builtinAgentOverrides,
      ).toEqual({ codex: { rootPath: path.join(root, "restored-agent") } });
      expect(
        database
          .prepare("SELECT value FROM settings WHERE key = ?")
          .get("customPlatformRootPaths"),
      ).toBeNull();
    } finally {
      database.close();
    }
  });

  it("replaces Folders without deleting Prompts or their membership", async () => {
    const root = createActiveRoot();
    const database = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
    );
    try {
      new FolderDB(database).insertFolderDirect({
        id: "folder-1",
        name: "Before",
        parentId: null,
        order: 0,
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
      });
      database.run("UPDATE prompts SET folder_id = ? WHERE id = ?", [
        "folder-1",
        "old",
      ]);
    } finally {
      database.close();
    }
    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: false,
        folders: true,
        versions: false,
        images: false,
        videos: false,
        aiConfig: false,
        settings: false,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [],
        folders: [
          {
            id: "folder-1",
            name: "After",
            parentId: null,
            sortOrder: 0,
            createdAt: "2026-08-11T00:00:00.000Z",
            updatedAt: "2026-08-11T00:00:01.000Z",
          },
        ],
        versions: [],
      },
    });

    const result = await restorePortableLogicalSnapshot({
      logicalText,
      activeRoot: root,
      encryption,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const restored = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(restored).getById("old")?.folderId).toBe("folder-1");
      expect(new FolderDB(restored).getById("folder-1")?.name).toBe("After");
    } finally {
      restored.close();
    }
    expect(
      readPromptCanonicalGraph(path.join(root, "data")).snapshot.prompts[0]
        .folderId,
    ).toBe("folder-1");
  });

  it("restores Rule files and chronological version metadata together", async () => {
    const root = createActiveRoot();
    const ruleId = "custom:codex-agents";
    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: false,
        folders: false,
        versions: false,
        images: false,
        videos: false,
        aiConfig: false,
        settings: false,
        rules: true,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [],
        folders: [],
        versions: [],
        rules: [
          {
            id: ruleId,
            platformId: "codex",
            platformName: "Codex",
            platformIcon: "codex",
            platformDescription: "Codex rules",
            name: "AGENTS.md",
            description: "Managed rules",
            group: "assistant",
            path: "AGENTS.md",
            content: "newer",
            versions: [
              {
                id: "newer",
                savedAt: "2026-08-11T00:00:02.000Z",
                content: "newer",
                source: "manual-save",
              },
              {
                id: "older",
                savedAt: "2026-08-11T00:00:01.000Z",
                content: "older",
                source: "create",
              },
            ],
          },
        ],
      },
    });

    const result = await restorePortableLogicalSnapshot({
      logicalText,
      activeRoot: root,
      encryption,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const encodedId = encodeURIComponent(ruleId);
    expect(
      fs.readFileSync(
        path.join(root, "data", "rules", encodedId, "rule.md"),
        "utf8",
      ),
    ).toBe("newer");
    const restored = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(
        readRuleResourceBundle(
          path.join(root, "data", "rules", encodedId),
        ).rule.versions.map((version) => version.id),
      ).toEqual(["older", "newer"]);
      const versions = new RuleDB(restored).getVersions(ruleId);
      expect(versions.map((version) => version.id)).toEqual(["newer", "older"]);
      expect(versions.find((version) => version.id === "older")?.version).toBe(
        1,
      );
      expect(versions.find((version) => version.id === "newer")?.version).toBe(
        2,
      );
    } finally {
      restored.close();
    }
  });

  it("rejects logical settings secrets before publishing staged state", async () => {
    const root = createActiveRoot();
    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: false,
        folders: false,
        versions: false,
        images: false,
        videos: false,
        aiConfig: false,
        settings: true,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [],
        folders: [],
        versions: [],
        settings: { state: { apiKey: "must-not-import" } },
      },
    });

    const result = await restorePortableLogicalSnapshot({
      logicalText,
      activeRoot: root,
      encryption,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(result.error).toMatch(/forbidden secret field/);
    const restored = new DatabaseAdapter(
      path.join(root, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(restored).getById("old")?.title).toBe("Old");
    } finally {
      restored.close();
    }
  });

  it("restores Plugin packages under the active root and rewrites local paths", async () => {
    const root = createActiveRoot();
    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: false,
        folders: false,
        versions: false,
        images: false,
        videos: false,
        aiConfig: false,
        settings: false,
        rules: false,
        skills: false,
        mcp: false,
        plugins: true,
        agents: false,
      },
      payload: {
        version: 1,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [],
        folders: [],
        versions: [],
        pluginLibrary: {
          kind: "prompthub-plugin-library",
          version: 1,
          updatedAt: "2026-08-11T00:00:00.000Z",
          plugins: [
            {
              id: "custom:demo",
              name: "Demo",
              displayName: "Demo",
              trustLevel: "custom",
              classification: "bundle",
              distributedTargetIds: [],
              inventory: {
                skills: 0,
                mcpServers: 0,
                apps: 0,
                commands: 0,
                hooks: 0,
                agents: 0,
                assets: 0,
                docs: 0,
                lspServers: 0,
                scripts: 0,
              },
              installedAt: 1,
              updatedAt: 1,
              source: {
                kind: "local",
                localPackagePath: "/another-machine/package",
              },
              managedPath: "/another-machine/managed",
              localPackagePath: "/another-machine/package",
            },
          ],
        },
        pluginPackages: [
          {
            pluginId: "custom:demo",
            files: [
              {
                relativePath: ".codex-plugin/plugin.json",
                contentBase64:
                  Buffer.from('{"name":"demo"}').toString("base64"),
                size: 15,
              },
            ],
          },
        ],
      },
    });

    const result = await restorePortableLogicalSnapshot({
      logicalText,
      activeRoot: root,
      encryption,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const pluginRoot = path.join(
      root,
      "data",
      "plugins",
      encodeCanonicalResourceDirectory("custom:demo"),
    );
    expect(
      fs.readFileSync(
        path.join(pluginRoot, "files", ".codex-plugin", "plugin.json"),
        "utf8",
      ),
    ).toBe('{"name":"demo"}');
    const plugin = readPluginResourceBundle(pluginRoot).plugin;
    expect(plugin.id).toBe("custom:demo");
    expect(plugin.source.kind).toBe("local");
    expect(JSON.stringify(plugin)).not.toContain("another-machine");
  });

  it("restores a backup containing missing local media into a fresh sandbox while preserving intact media and references", async () => {
    const root = createActiveRoot();
    const presentImageBytes = Buffer.from("present-png-bytes", "utf8");
    const promptWithMissingOnly: Prompt = {
      ...prompt("prompt-missing-only", "Missing Only Prompt"),
      images: [
        "lost-on-disk.png",
      ],
    };
    const promptWithPresentOnly: Prompt = {
      ...prompt("prompt-present-only", "Present Only Prompt"),
      images: [
        "intact.png",
      ],
    };
    const promptWithMixedMedia: Prompt = {
      ...prompt("prompt-mixed-media", "Mixed Media Prompt"),
      images: [
        "intact.png",
        "also-missing.png",
      ],
      videos: [
        "missing-clip.mp4",
      ],
    };

    const logicalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: true,
        folders: true,
        versions: true,
        images: true,
        videos: true,
        aiConfig: false,
        settings: false,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 2,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [
          promptWithMissingOnly,
          promptWithPresentOnly,
          promptWithMixedMedia,
        ],
        folders: [],
        versions: [
          {
            id: "ver-missing-only",
            promptId: "prompt-missing-only",
            version: 1,
            userPrompt: "Missing Only Prompt",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
          {
            id: "ver-present-only",
            promptId: "prompt-present-only",
            version: 1,
            userPrompt: "Present Only Prompt",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
          {
            id: "ver-mixed-media",
            promptId: "prompt-mixed-media",
            version: 1,
            userPrompt: "Mixed Media Prompt",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
        ],
        images: {
          "intact.png": presentImageBytes.toString("base64"),
        },
        videos: {},
      },
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let result: Awaited<ReturnType<typeof restorePortableLogicalSnapshot>>;
    let recordedWarnCalls: unknown[][];
    try {
      result = await restorePortableLogicalSnapshot({
        logicalText,
        activeRoot: root,
        encryption,
        getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
      });
      recordedWarnCalls = [...warnSpy.mock.calls];
    } finally {
      warnSpy.mockRestore();
    }

    expect(result.success, JSON.stringify(result)).toBe(true);
    const missingWarnings = recordedWarnCalls.filter(
      ([message]) =>
        typeof message === "string" &&
        message.includes("Skipped missing prompt media source"),
    );
    expect(missingWarnings).toHaveLength(3);
    expect(JSON.stringify(missingWarnings)).not.toContain(root);

    const restoredImagePath = path.join(
      root,
      "data",
      "assets",
      "images",
      "intact.png",
    );
    expect(fs.readFileSync(restoredImagePath)).toEqual(presentImageBytes);
    expect(
      fs.existsSync(
        path.join(root, "data", "assets", "images", "lost-on-disk.png"),
      ),
    ).toBe(false);

    const graph = readPromptCanonicalGraph(path.join(root, "data"));
    expect(graph.snapshot.prompts).toHaveLength(3);

    const db = new DatabaseAdapter(path.join(root, "data", "prompthub.db"), {
      readOnly: true,
    });
    try {
      const integrityRows = db.pragma("integrity_check") as Array<{
        integrity_check: string;
      }>;
      expect(integrityRows).toEqual([
        {
          integrity_check: "ok",
        },
      ]);

      const promptDb = new PromptDB(db);
      expect(promptDb.getById("prompt-missing-only")?.images).toEqual([
        "lost-on-disk.png",
      ]);
      expect(promptDb.getById("prompt-present-only")?.images).toEqual([
        "intact.png",
      ]);
      expect(promptDb.getById("prompt-mixed-media")?.images).toEqual([
        "intact.png",
        "also-missing.png",
      ]);
      expect(promptDb.getById("prompt-mixed-media")?.videos).toEqual([
        "missing-clip.mp4",
      ]);
    } finally {
      db.close();
    }
  });

  it("restores a ZIP portable snapshot archive with missing media into a fresh sandbox and fails closed on tampered or unsafe media", async () => {
    const root = createActiveRoot();
    const presentBytes = Buffer.from("zip-archive-present-image", "utf8");
    const archivePath = createArchive(
      root,
      {
        version: 2,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [
          {
            ...prompt("zip-missing-prompt", "Zip Missing"),
            images: [
              "zip-missing.png",
            ],
          },
          {
            ...prompt("zip-intact-prompt", "Zip Intact"),
            images: [
              "zip-intact.png",
            ],
          },
        ],
        folders: [],
        versions: [
          {
            id: "zip-ver-1",
            promptId: "zip-missing-prompt",
            version: 1,
            userPrompt: "Zip Missing",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
          {
            id: "zip-ver-2",
            promptId: "zip-intact-prompt",
            version: 1,
            userPrompt: "Zip Intact",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
        ],
        images: {
          "zip-intact.png": presentBytes.toString("base64"),
        },
        videos: {},
      },
      {
        includeMedia: true,
      },
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let restoreResult: Awaited<ReturnType<typeof restorePortableSnapshotArchive>>;
    try {
      restoreResult = await restorePortableSnapshotArchive({
        archivePath,
        activeRoot: root,
        cacheRoot: path.join(root, "cache"),
        encryption,
        getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
      });
    } finally {
      warnSpy.mockRestore();
    }

    expect(restoreResult.success, JSON.stringify(restoreResult)).toBe(true);
    expect(
      fs.readFileSync(
        path.join(root, "data", "assets", "images", "zip-intact.png"),
      ),
    ).toEqual(presentBytes);

    const db = new DatabaseAdapter(path.join(root, "data", "prompthub.db"), {
      readOnly: true,
    });
    try {
      const promptDb = new PromptDB(db);
      expect(promptDb.getById("zip-missing-prompt")?.images).toEqual([
        "zip-missing.png",
      ]);
      expect(promptDb.getById("zip-intact-prompt")?.images).toEqual([
        "zip-intact.png",
      ]);
      expect(db.pragma("integrity_check")).toEqual([
        {
          integrity_check: "ok",
        },
      ]);
    } finally {
      db.close();
    }

    // 越界路径引用（../escape.png）仍必须严格 fail-closed 阻断且不破坏既有数据
    const traversalText = JSON.stringify({
      kind: "prompthub-export",
      exportedAt: "2026-08-11T00:00:00.000Z",
      scope: {
        prompts: true,
        folders: true,
        versions: true,
        images: true,
        videos: true,
        aiConfig: false,
        settings: false,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      },
      payload: {
        version: 2,
        exportedAt: "2026-08-11T00:00:00.000Z",
        prompts: [
          {
            ...prompt("bad-traversal", "Bad Traversal"),
            images: [
              "../escape.png",
            ],
          },
        ],
        folders: [],
        versions: [
          {
            id: "bad-traversal-v1",
            promptId: "bad-traversal",
            version: 1,
            userPrompt: "Bad Traversal",
            variables: [],
            createdAt: "2026-08-11T00:00:00.000Z",
          },
        ],
        images: {},
        videos: {},
      },
    });
    const traversalResult = await restorePortableLogicalSnapshot({
      logicalText: traversalText,
      activeRoot: root,
      encryption,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(traversalResult.success).toBe(false);
  });

  it("emits desensitized structured warnings when restoring a workspace ZIP with missing local media", async () => {
    const sourceRoot = createActiveRoot();
    const targetRoot = createActiveRoot();
    writeRuntimeLayoutState(sourceRoot, { identityRoot: sourceRoot });
    writeRuntimeLayoutState(targetRoot, { identityRoot: targetRoot });

    const presentBytes = Buffer.from("workspace-intact-image-bytes", "utf8");
    const sourceImagesDir = path.join(sourceRoot, "data", "assets", "images");
    fs.mkdirSync(sourceImagesDir, { recursive: true });
    fs.writeFileSync(path.join(sourceImagesDir, "ws-intact.png"), presentBytes);

    const sourceDb = new DatabaseAdapter(
      path.join(sourceRoot, "data", "prompthub.db"),
    );
    let mixedPromptId = "";
    try {
      const created = new PromptDB(sourceDb).create({
        title: "Workspace Mixed Media",
        userPrompt: "Workspace Mixed Media",
        images: ["ws-intact.png", "ws-lost-image.png"],
        videos: ["ws-lost-video.mp4"],
      });
      mixedPromptId = created.id;
    } finally {
      sourceDb.close();
    }

    const snapshotDir = path.join(sourceRoot, "workspace-snapshot-dir");
    createWorkspaceSnapshot({
      activeRoot: sourceRoot,
      destinationPath: snapshotDir,
      includeMedia: true,
    });

    const workspaceZipPath = path.join(targetRoot, "workspace-missing.zip");
    packDirectoryToZip(snapshotDir, workspaceZipPath);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let restoreResult: Awaited<ReturnType<typeof restorePortableSnapshotArchive>>;
    let recordedWarnCalls: unknown[][];
    try {
      restoreResult = await restorePortableSnapshotArchive({
        archivePath: workspaceZipPath,
        activeRoot: targetRoot,
        cacheRoot: path.join(targetRoot, "cache"),
        encryption,
        getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
      });
      recordedWarnCalls = [...warnSpy.mock.calls];
    } finally {
      warnSpy.mockRestore();
    }

    expect(restoreResult.success, JSON.stringify(restoreResult)).toBe(true);
    const missingWarnings = recordedWarnCalls.filter(
      ([message]) =>
        typeof message === "string" &&
        message.includes("Skipped missing prompt media source"),
    );
    expect(missingWarnings.map(([, payload]) => payload)).toEqual([
      {
        promptId: mixedPromptId,
        kind: "image",
        reference: "ws-lost-image.png",
        reason: PROMPT_MEDIA_SKIP_REASON_ENOENT,
      },
      {
        promptId: mixedPromptId,
        kind: "video",
        reference: "ws-lost-video.mp4",
        reason: PROMPT_MEDIA_SKIP_REASON_ENOENT,
      },
    ]);
    const serializedWarnings = JSON.stringify(missingWarnings);
    expect(serializedWarnings).not.toContain(sourceRoot);
    expect(serializedWarnings).not.toContain(targetRoot);

    expect(
      fs.readFileSync(
        path.join(targetRoot, "data", "assets", "images", "ws-intact.png"),
      ),
    ).toEqual(presentBytes);
    expect(
      fs.existsSync(
        path.join(targetRoot, "data", "assets", "images", "ws-lost-image.png"),
      ),
    ).toBe(false);
    const restoredDb = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      const restoredPrompt = new PromptDB(restoredDb).getById(mixedPromptId);
      expect(restoredPrompt?.images).toEqual([
        "ws-intact.png",
        "ws-lost-image.png",
      ]);
      expect(restoredPrompt?.videos).toEqual(["ws-lost-video.mp4"]);
    } finally {
      restoredDb.close();
    }
  });
});
