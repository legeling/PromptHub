import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DatabaseAdapter,
  FolderDB,
  PromptDB,
  PromptOutputFormatDB,
  PromptRelationDB,
  closeDatabase,
  initDatabase,
} from "@prompthub/db";
import type { Folder, Prompt, PromptVersion } from "@prompthub/shared/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  collectPromptCanonicalGraph,
  materializePromptCanonicalGraph,
  PROMPT_MEDIA_SKIP_REASON_ENOENT,
  resolveManagedPromptMediaSource,
  type MissingPromptMediaWarning,
  type PromptCanonicalGraphSnapshot,
} from "../src/prompt-canonical-export";
import {
  calculatePromptCanonicalGraphHash,
  stagePromptCanonicalDatabase,
} from "../src/prompt-canonical-catalog";
import { readPromptCanonicalGraph } from "../src/prompt-canonical-import";
import { readResourceBundle } from "../src/resource-bundle";

const roots: string[] = [];

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-graph-"));
  roots.push(root);
  return root;
}

function prompt(id: string, folderId: string | null = null): Prompt {
  return {
    id,
    title: `Prompt ${id}`,
    promptType: "text",
    systemPrompt: null,
    userPrompt: `Body ${id}`,
    variables: [],
    tags: ["Shared", id],
    folderId,
    parentId: null,
    order: 0,
    images: [`${id}.png`],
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

function version(promptId: string): PromptVersion {
  return {
    id: `version-${promptId}`,
    promptId,
    version: 1,
    systemPrompt: null,
    userPrompt: `Body ${promptId}`,
    variables: [],
    createdAt: "2026-08-11T00:00:00.000Z",
  };
}

function folder(): Folder {
  return {
    id: "folder-1",
    name: "Release",
    order: 0,
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("prompt canonical export", () => {
  it("collects the real SQLite graph and publishes a complete deterministic shadow tree", () => {
    const root = createRoot();
    const db = initDatabase(path.join(root, "prompthub.db"));
    const promptDb = new PromptDB(db);
    const folderDb = new FolderDB(db);
    folderDb.insertFolderDirect(folder());
    promptDb.insertPromptDirect(prompt("prompt-1", "folder-1"));
    promptDb.insertPromptDirect(prompt("prompt-2"));
    promptDb.insertVersionDirect(version("prompt-1"));
    promptDb.insertVersionDirect(version("prompt-2"));
    new PromptRelationDB(db).insertRelationDirect({
      id: "relation-1",
      sourcePromptId: "prompt-1",
      targetPromptId: "prompt-2",
      kind: "depends_on",
      note: "ordered",
      createdAt: "2026-08-11T00:00:00.000Z",
      updatedAt: "2026-08-11T00:00:00.000Z",
    });
    new PromptOutputFormatDB(db).insertItemDirect({
      id: "format-1",
      sourcePromptId: "prompt-1",
      targetPromptId: "prompt-2",
      sortOrder: 0,
      createdAt: "2026-08-11T00:00:00.000Z",
      updatedAt: "2026-08-11T00:00:00.000Z",
    });

    const snapshot = collectPromptCanonicalGraph(promptDb, folderDb, db);
    const target = path.join(root, "canonical-data");
    const manifest = materializePromptCanonicalGraph(target, snapshot, {
      createdAt: "2026-08-11T02:00:00.000Z",
    });

    expect(manifest.counts).toEqual({
      prompts: 2,
      promptVersions: 2,
      folders: 1,
      tags: 3,
      relations: 1,
      outputFormatItems: 1,
    });
    expect(manifest.files.map((file) => file.path)).toEqual(
      [...manifest.files.map((file) => file.path)].sort(),
    );
    expect(
      readResourceBundle(path.join(target, "prompts", "prompt-1"), {
        expectedResourceType: "prompt",
        expectedResourceId: "prompt-1",
      }).payloadFileCount,
    ).toBe(2);
    expect(
      JSON.parse(
        fs.readFileSync(path.join(target, "folders", "folder-1.json"), "utf8"),
      ),
    ).toMatchObject({ kind: "prompthub-folder-resource", folder: folder() });
    expect(fs.readdirSync(path.join(target, "tags"))).toHaveLength(3);
    expect(fs.existsSync(path.join(target, ".sources"))).toBe(false);

    const restored = readPromptCanonicalGraph(target);
    expect(restored.snapshot.prompts.map((item) => item.id).sort()).toEqual([
      "prompt-1",
      "prompt-2",
    ]);
    expect(restored.snapshot.promptVersions).toHaveLength(2);
    expect(restored.snapshot.promptRelations).toHaveLength(1);
    expect(restored.snapshot.outputFormatItems).toHaveLength(1);

    const rebuiltPath = path.join(root, "rebuilt.db");
    const rebuilt = stagePromptCanonicalDatabase(target, rebuiltPath);
    expect(rebuilt.counts).toEqual(manifest.counts);
    expect(rebuilt.graphHash).toBe(
      calculatePromptCanonicalGraphHash(restored.snapshot),
    );
    const rebuiltDb = new DatabaseAdapter(rebuiltPath, { readOnly: true });
    try {
      const rebuiltSnapshot = collectPromptCanonicalGraph(
        new PromptDB(rebuiltDb),
        new FolderDB(rebuiltDb),
        rebuiltDb,
      );
      expect(calculatePromptCanonicalGraphHash(rebuiltSnapshot)).toBe(
        rebuilt.graphHash,
      );
    } finally {
      rebuiltDb.close();
    }
  });

  it("rebuilds folders and prompts parent-first when canonical ids sort children first", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    const parentFolder: Folder = {
      ...folder(),
      id: "z-parent-folder",
      name: "Parent",
    };
    const childFolder: Folder = {
      ...folder(),
      id: "a-child-folder",
      name: "Child",
      parentId: parentFolder.id,
    };
    const parentPrompt = prompt("z-parent-prompt", parentFolder.id);
    const childPrompt = {
      ...prompt("a-child-prompt", childFolder.id),
      parentId: parentPrompt.id,
    };

    materializePromptCanonicalGraph(target, {
      prompts: [parentPrompt, childPrompt],
      promptVersions: [version(parentPrompt.id), version(childPrompt.id)],
      folders: [parentFolder, childFolder],
      promptRelations: [],
      outputFormatItems: [],
    });

    const rebuiltPath = path.join(root, "parent-first.db");
    expect(() =>
      stagePromptCanonicalDatabase(target, rebuiltPath),
    ).not.toThrow();

    const rebuiltDb = new DatabaseAdapter(rebuiltPath, { readOnly: true });
    try {
      const rebuilt = collectPromptCanonicalGraph(
        new PromptDB(rebuiltDb),
        new FolderDB(rebuiltDb),
        rebuiltDb,
      );
      expect(
        rebuilt.folders.find((item) => item.id === childFolder.id)?.parentId,
      ).toBe(parentFolder.id);
      expect(
        rebuilt.prompts.find((item) => item.id === childPrompt.id)?.parentId,
      ).toBe(parentPrompt.id);
    } finally {
      rebuiltDb.close();
    }
  });

  it("rejects broken graph references before writing and cleans failed stages", () => {
    const root = createRoot();
    const snapshot: PromptCanonicalGraphSnapshot = {
      prompts: [prompt("prompt-1", "missing-folder")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    };
    const target = path.join(root, "canonical-data");
    expect(() => materializePromptCanonicalGraph(target, snapshot)).toThrow(
      /missing folder/u,
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(
      fs.readdirSync(root).filter((entry) => entry.includes(".stage-")),
    ).toEqual([]);
  });

  it("round-trips resource ids that require cross-platform directory encoding", () => {
    const root = createRoot();
    const id = "custom:提示*one";
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt(id)],
      promptVersions: [version(id)],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });

    expect(fs.readdirSync(path.join(target, "prompts"))).toEqual([
      "custom%3A%E6%8F%90%E7%A4%BA%2Aone",
    ]);
    expect(readPromptCanonicalGraph(target).snapshot.prompts[0].id).toBe(id);
  });

  it("stores Prompt media as verified content-addressed objects", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    const imagePath = path.join(root, "cover.png");
    fs.writeFileSync(imagePath, "image bytes", "utf8");
    materializePromptCanonicalGraph(
      target,
      {
        prompts: [prompt("prompt-media")],
        promptVersions: [version("prompt-media")],
        folders: [],
        promptRelations: [],
        outputFormatItems: [],
      },
      { resolveMediaSource: () => imagePath },
    );

    const bundlePath = path.join(target, "prompts", "prompt-media");
    const document = JSON.parse(
      fs.readFileSync(path.join(bundlePath, "prompt.json"), "utf8"),
    );
    expect(document.mediaObjects).toEqual([
      expect.objectContaining({
        kind: "image",
        reference: "prompt-media.png",
        byteSize: 11,
      }),
    ]);
    expect(readPromptCanonicalGraph(target).snapshot.prompts[0].id).toBe(
      "prompt-media",
    );
    const hash = document.mediaObjects[0].sha256;
    const objectPath = path.join(
      target,
      "assets",
      "objects",
      "sha256",
      hash.slice(0, 2),
      hash,
    );
    fs.writeFileSync(objectPath, "tampered", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /canonical graph file size mismatch|content-addressed object/u,
    );
  });

  it("never overwrites an existing target and rejects dangling graph edges", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep.txt"), "keep", "utf8");
    const snapshot: PromptCanonicalGraphSnapshot = {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [
        {
          id: "relation-1",
          sourcePromptId: "prompt-1",
          targetPromptId: "missing",
          kind: "next_step",
          createdAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      ],
      outputFormatItems: [],
    };
    expect(() => materializePromptCanonicalGraph(target, snapshot)).toThrow(
      /already exists/u,
    );
    expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("keep");

    fs.rmSync(target, { recursive: true });
    expect(() => materializePromptCanonicalGraph(target, snapshot)).toThrow(
      /missing target Prompt/u,
    );
  });

  it("fails closed when a declared record is tampered with", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    fs.appendFileSync(
      path.join(target, "prompts", "prompt-1", "prompt.json"),
      " ",
    );

    expect(() => readPromptCanonicalGraph(target)).toThrow(/size mismatch/u);
  });

  it("ignores validated runtime database coordination directories", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const clientsPath = path.join(target, "prompthub.db.clients");
    fs.mkdirSync(clientsPath);
    fs.writeFileSync(
      path.join(clientsPath, "4242.json"),
      `${JSON.stringify({ pid: 4242, registeredAt: "2026-08-12T00:00:00.000Z" })}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(target, "prompthub.db.lock"));
    const migrationIntentPath = path.join(
      target,
      "prompthub.db.migration-intent.json",
    );
    fs.writeFileSync(migrationIntentPath, "{}\n", "utf8");

    expect(readPromptCanonicalGraph(target).snapshot.prompts).toHaveLength(1);

    fs.rmSync(clientsPath, { recursive: true });
    fs.writeFileSync(clientsPath, "not a directory", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /database coordination path is invalid/u,
    );

    fs.rmSync(clientsPath);
    fs.rmSync(migrationIntentPath);
    fs.mkdirSync(migrationIntentPath);
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /database migration intent path is invalid/u,
    );
  });

  it("ignores the validated legacy Prompt version workspace", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const versionRoot = path.join(target, ".versions");
    fs.mkdirSync(path.join(versionRoot, "prompt-1"), { recursive: true });
    fs.writeFileSync(
      path.join(versionRoot, "prompt-1", "0001.md"),
      "# Legacy Prompt snapshot\n",
      "utf8",
    );

    expect(readPromptCanonicalGraph(target).snapshot.prompts).toHaveLength(1);

    fs.rmSync(versionRoot, { recursive: true });
    fs.writeFileSync(versionRoot, "not a directory", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /canonical graph Prompt version workspace path is invalid/u,
    );
  });

  it("preserves trash without treating recovery files as active graph records", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [], promptVersions: [], folders: [],
      promptRelations: [], outputFormatItems: [],
    });
    const trash = path.join(target, ".trash");
    fs.mkdirSync(trash);
    const recoveryPath = path.join(trash, "deleted-prompt.md");
    const recoveryBytes = Buffer.from("# Recoverable body\n\0after");
    fs.writeFileSync(recoveryPath, recoveryBytes);
    expect(readPromptCanonicalGraph(target).snapshot.prompts).toEqual([]);
    expect(fs.readFileSync(recoveryPath)).toEqual(recoveryBytes);

    fs.rmSync(trash, { recursive: true });
    fs.writeFileSync(trash, "not a directory");
    expect(() => readPromptCanonicalGraph(target)).toThrow(/trash.*invalid/iu);
    fs.rmSync(trash);
    fs.symlinkSync(root, trash, "dir");
    expect(() => readPromptCanonicalGraph(target)).toThrow(/symlink/u);
  });

  it("ignores the validated Agent appearance workspace", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const appearanceRoot = path.join(target, "agent-appearance");
    fs.mkdirSync(path.join(appearanceRoot, "themes", "codex"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(appearanceRoot, "themes", "codex", ".dream-skin-bundled-v1"),
      "seeded\n",
      "utf8",
    );

    expect(readPromptCanonicalGraph(target).snapshot.prompts).toHaveLength(1);

    fs.rmSync(appearanceRoot, { recursive: true });
    fs.writeFileSync(appearanceRoot, "not a directory", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /canonical graph Agent appearance workspace path is invalid/u,
    );
  });

  it("fails closed on undeclared files, catalog count tampering, and unsafe roots", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    fs.writeFileSync(path.join(target, "undeclared.txt"), "surprise", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(/inventory count/u);
    fs.rmSync(path.join(target, "undeclared.txt"));

    const catalogPath = path.join(target, "catalog.json");
    const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    catalog.counts.prompts = 2;
    fs.writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`, "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(/domain counts/u);

    expect(() =>
      readPromptCanonicalGraph(path.join(root, "missing")),
    ).toThrow();
  });

  it("does not publish a catalog when local ownership or the destination is invalid", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    const owned = prompt("prompt-1");
    owned.ownerUserId = "server-user";
    materializePromptCanonicalGraph(target, {
      prompts: [owned],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const databasePath = path.join(root, "rebuilt.db");
    expect(() => stagePromptCanonicalDatabase(target, databasePath)).toThrow(
      /server-owned user reference/u,
    );
    expect(fs.existsSync(databasePath)).toBe(false);

    fs.writeFileSync(databasePath, "keep", "utf8");
    expect(() => stagePromptCanonicalDatabase(target, databasePath)).toThrow(
      /already exists/u,
    );
    expect(fs.readFileSync(databasePath, "utf8")).toBe("keep");
  });

  it("normalizes optional catalog values and deterministic graph ordering", () => {
    const root = createRoot();
    const firstPrompt = {
      ...prompt("prompt-1", "folder-1"),
      promptType: undefined,
      order: undefined,
      images: undefined,
      videos: undefined,
      version: 2,
      currentVersion: 2,
    };
    const secondVersion: PromptVersion = {
      ...version("prompt-1"),
      id: "version-prompt-1-2",
      version: 2,
      userPrompt: "Body prompt-1 v2",
      systemPrompt: "System",
      systemPromptEn: "System EN",
      userPromptEn: "Body EN",
      note: "note",
      aiResponse: "response",
    };
    const secondFolder: Folder = {
      ...folder(),
      id: "folder-2",
      name: "Second",
      visibility: "private",
      icon: "folder",
      parentId: "folder-1",
      isPrivate: true,
    };
    const sparseFolder = {
      ...folder(),
      visibility: undefined,
      icon: undefined,
      parentId: undefined,
      order: 0,
      isPrivate: undefined,
    } as unknown as Folder;
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-2"), firstPrompt],
      promptVersions: [version("prompt-2"), secondVersion, version("prompt-1")],
      folders: [secondFolder, sparseFolder],
      promptRelations: [
        {
          id: "relation-2",
          sourcePromptId: "prompt-2",
          targetPromptId: "prompt-1",
          kind: "related_to",
          note: "linked",
          createdAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
        {
          id: "relation-1",
          sourcePromptId: "prompt-1",
          targetPromptId: "prompt-2",
          kind: "depends_on",
          createdAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      ],
      outputFormatItems: [
        {
          id: "format-2",
          sourcePromptId: "prompt-2",
          targetPromptId: "prompt-1",
          sortOrder: 1,
          createdAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
        {
          id: "format-1",
          sourcePromptId: "prompt-1",
          targetPromptId: "prompt-2",
          sortOrder: 0,
          createdAt: "2026-08-11T00:00:00.000Z",
          updatedAt: "2026-08-11T00:00:00.000Z",
        },
      ],
    });

    expect(
      stagePromptCanonicalDatabase(target, path.join(root, "normalized.db"))
        .counts,
    ).toEqual({
      prompts: 2,
      promptVersions: 3,
      folders: 2,
      tags: 3,
      relations: 2,
      outputFormatItems: 2,
    });
  });

  it("cleans catalog stages after quick-check, hash, and destination race failures", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const originalPragma = DatabaseAdapter.prototype.pragma;
    for (const [index, result] of [
      [],
      [undefined],
      [{ quick_check: "not ok" }],
    ].entries()) {
      vi.spyOn(DatabaseAdapter.prototype, "pragma").mockImplementation(
        function (this: InstanceType<typeof DatabaseAdapter>, pragma: string) {
          if (pragma === "quick_check") return result as never;
          return originalPragma.call(this, pragma);
        },
      );
      const databasePath = path.join(root, `quick-check-${index}.db`);
      expect(() => stagePromptCanonicalDatabase(target, databasePath)).toThrow(
        /quick_check/,
      );
      expect(fs.existsSync(databasePath)).toBe(false);
      vi.restoreAllMocks();
    }

    vi.spyOn(PromptDB.prototype, "getAll").mockReturnValue([]);
    const hashPath = path.join(root, "hash.db");
    expect(() => stagePromptCanonicalDatabase(target, hashPath)).toThrow(
      /does not match source graph/,
    );
    expect(fs.existsSync(hashPath)).toBe(false);
    vi.restoreAllMocks();

    const racePath = path.join(root, "race.db");
    const originalExists = fs.existsSync.bind(fs);
    let raceChecks = 0;
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) => {
      if (path.resolve(String(candidate)) === racePath) {
        raceChecks += 1;
        return raceChecks > 1;
      }
      return originalExists(candidate);
    });
    expect(() => stagePromptCanonicalDatabase(target, racePath)).toThrow(
      /destination already exists/,
    );
    expect(originalExists(racePath)).toBe(false);
  });

  it("uses a bounded sibling stage for long UUID-bearing catalog destinations", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });
    const destinationBasename = `catalog-${"a".repeat(96)}-123e4567-e89b-12d3-a456-426614174000.db`;
    const databasePath = path.join(root, destinationBasename);
    const originalRename = fs.renameSync.bind(fs);
    let stagedPath: string | undefined;
    vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      stagedPath = String(source);
      return originalRename(source, destination);
    });

    expect(
      stagePromptCanonicalDatabase(target, databasePath).databasePath,
    ).toBe(databasePath);
    expect(stagedPath).toBeDefined();
    expect(path.dirname(stagedPath!)).toBe(path.dirname(databasePath));
    expect(path.basename(stagedPath!).length).toBeLessThanOrEqual(64);
    expect(path.basename(stagedPath!)).not.toContain(destinationBasename);
  });

  it("allows rule prior quarantine files alongside the canonical Prompt graph while rejecting unknown root files", () => {
    const root = createRoot();
    const target = path.join(root, "canonical-data");
    materializePromptCanonicalGraph(target, {
      prompts: [prompt("prompt-1")],
      promptVersions: [version("prompt-1")],
      folders: [],
      promptRelations: [],
      outputFormatItems: [],
    });

    const quarantineDir = path.join(target, ".rule-prior-quarantine");
    fs.mkdirSync(quarantineDir, { recursive: true });
    fs.writeFileSync(
      path.join(quarantineDir, "deadbeef-1700000000000-1-uuid.prior"),
      "# preserved prior rule content\n",
      "utf8",
    );

    const validDatabasePath = path.join(root, "with-quarantine.db");
    expect(
      stagePromptCanonicalDatabase(target, validDatabasePath).databasePath,
    ).toBe(validDatabasePath);

    fs.writeFileSync(path.join(target, "unexpected.txt"), "stray", "utf8");
    const invalidDatabasePath = path.join(root, "with-stray.db");
    expect(() =>
      stagePromptCanonicalDatabase(target, invalidDatabasePath),
    ).toThrow(/canonical graph file inventory count mismatch: unexpected\.txt/);
  });

  it("skips only confirmed ENOENT prompt media while preserving references, intact objects, warnings, and tamper checks", () => {
    const root = createRoot();
    const dataRoot = path.join(root, "data");
    const imagesDir = path.join(dataRoot, "assets", "images");
    const videosDir = path.join(dataRoot, "assets", "videos");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videosDir, { recursive: true });

    const presentBytes = Buffer.from("verified-png-payload", "utf8");
    fs.writeFileSync(path.join(imagesDir, "ok.png"), presentBytes);

    const missingOnlyPrompt: Prompt = {
      ...prompt("prompt-missing"),
      images: [
        "missing-only.png",
      ],
      videos: [],
    };
    const mixedPrompt: Prompt = {
      ...prompt("prompt-mixed"),
      images: [
        "ok.png",
        "gone.png",
      ],
      videos: [
        "gone.mp4",
      ],
    };

    const warnings: MissingPromptMediaWarning[] = [];
    const target = path.join(root, "canonical-with-missing");
    materializePromptCanonicalGraph(
      target,
      {
        prompts: [
          missingOnlyPrompt,
          mixedPrompt,
        ],
        promptVersions: [
          version("prompt-missing"),
          version("prompt-mixed"),
        ],
        folders: [],
        promptRelations: [],
        outputFormatItems: [],
      },
      {
        resolveMediaSource: (_prompt, kind, reference) => {
          let mediaDir = videosDir;
          if (kind === "image") {
            mediaDir = imagesDir;
          }
          return resolveManagedPromptMediaSource(mediaDir, reference, {
            boundaryRoot: dataRoot,
          });
        },
        onMissingMedia: (warning) => {
          warnings.push(warning);
        },
      },
    );

    expect(warnings).toEqual([
      {
        promptId: "prompt-missing",
        kind: "image",
        reference: "missing-only.png",
        reason: PROMPT_MEDIA_SKIP_REASON_ENOENT,
      },
      {
        promptId: "prompt-mixed",
        kind: "image",
        reference: "gone.png",
        reason: PROMPT_MEDIA_SKIP_REASON_ENOENT,
      },
      {
        promptId: "prompt-mixed",
        kind: "video",
        reference: "gone.mp4",
        reason: PROMPT_MEDIA_SKIP_REASON_ENOENT,
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain(root);

    const parsedGraph = readPromptCanonicalGraph(target);
    expect(parsedGraph.snapshot.prompts).toHaveLength(2);
    const restoredMixed = parsedGraph.snapshot.prompts.find(
      (item) => item.id === "prompt-mixed",
    );
    const restoredMissing = parsedGraph.snapshot.prompts.find(
      (item) => item.id === "prompt-missing",
    );
    expect(restoredMissing?.images).toEqual([
      "missing-only.png",
    ]);
    expect(restoredMixed?.images).toEqual([
      "ok.png",
      "gone.png",
    ]);
    expect(restoredMixed?.videos).toEqual([
      "gone.mp4",
    ]);
    expect(parsedGraph.mediaObjects).toHaveLength(1);
    expect(parsedGraph.mediaObjects[0].reference).toBe("ok.png");
    expect(parsedGraph.mediaObjects[0].byteSize).toBe(presentBytes.length);

    // 篡改正常对象的校验字节仍必须严格 fail-closed 拦截
    const hash = parsedGraph.mediaObjects[0].sha256;
    const objectPath = path.join(
      target,
      "assets",
      "objects",
      "sha256",
      hash.slice(0, 2),
      hash,
    );
    fs.writeFileSync(objectPath, "corrupted-bytes", "utf8");
    expect(() => readPromptCanonicalGraph(target)).toThrow(
      /canonical graph file size mismatch|canonical graph file hash mismatch|content-addressed/u,
    );
  });

  it("fails closed on symlinks, dangling symlinks, directories, traversal, symlinked parents, and EACCES", () => {
    const root = createRoot();
    const dataRoot = path.join(root, "data");
    const imagesDir = path.join(dataRoot, "assets", "images");
    fs.mkdirSync(imagesDir, { recursive: true });

    const outsideFile = path.join(root, "outside.png");
    fs.writeFileSync(outsideFile, "secret", "utf8");

    // 1. 活符号链接必须阻断
    const liveLink = path.join(imagesDir, "live-link.png");
    fs.symlinkSync(outsideFile, liveLink);
    expect(() =>
      resolveManagedPromptMediaSource(imagesDir, "live-link.png", {
        boundaryRoot: dataRoot,
      }),
    ).toThrow(/regular file/u);

    // 2. 悬空/断链符号链接同样必须阻断（不可误判为 ENOENT 跳过）
    const brokenLink = path.join(imagesDir, "broken-link.png");
    fs.symlinkSync(path.join(root, "does-not-exist.png"), brokenLink);
    expect(() =>
      resolveManagedPromptMediaSource(imagesDir, "broken-link.png", {
        boundaryRoot: dataRoot,
      }),
    ).toThrow(/regular file/u);
    expect(() =>
      materializePromptCanonicalGraph(
        path.join(root, "canonical-broken-link"),
        {
          prompts: [
            {
              ...prompt("prompt-broken-link"),
              images: [
                "broken-link.png",
              ],
            },
          ],
          promptVersions: [
            version("prompt-broken-link"),
          ],
          folders: [],
          promptRelations: [],
          outputFormatItems: [],
        },
        {
          resolveMediaSource: () => brokenLink,
        },
      ),
    ).toThrow(/regular file/u);

    // 3. 目录伪装为图片文件必须阻断
    const dirAsImage = path.join(imagesDir, "dir-image.png");
    fs.mkdirSync(dirAsImage);
    expect(() =>
      resolveManagedPromptMediaSource(imagesDir, "dir-image.png", {
        boundaryRoot: dataRoot,
      }),
    ).toThrow(/regular file/u);

    // 4. 越界路径穿越必须阻断
    expect(() =>
      resolveManagedPromptMediaSource(imagesDir, "../outside.png", {
        boundaryRoot: dataRoot,
      }),
    ).toThrow(/unsafe media reference/u);

    // 5. 软链父目录即使指向不存在文件也必须阻断（防止软链目录逃逸被误判为 ENOENT）
    const symlinkSubdir = path.join(imagesDir, "escape-dir");
    fs.symlinkSync(path.join(root, "nonexistent-target-dir"), symlinkSubdir);
    expect(() =>
      resolveManagedPromptMediaSource(imagesDir, "escape-dir/ghost.png", {
        boundaryRoot: dataRoot,
      }),
    ).toThrow(/directory is unsafe/u);

    // 6. 权限拒绝（EACCES）必须阻断而非跳过
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const lockedFile = path.join(imagesDir, "locked.png");
      fs.writeFileSync(lockedFile, "private-bytes", "utf8");
      fs.chmodSync(lockedFile, 0o000);
      try {
        expect(() =>
          materializePromptCanonicalGraph(
            path.join(root, "canonical-locked-file"),
            {
              prompts: [
                {
                  ...prompt("prompt-locked"),
                  images: [
                    "locked.png",
                  ],
                },
              ],
              promptVersions: [
                version("prompt-locked"),
              ],
              folders: [],
              promptRelations: [],
              outputFormatItems: [],
            },
            {
              resolveMediaSource: (_prompt, _kind, reference) =>
                resolveManagedPromptMediaSource(imagesDir, reference, {
                  boundaryRoot: dataRoot,
                }),
            },
          ),
        ).toThrow();
      } finally {
        fs.chmodSync(lockedFile, 0o600);
      }

      const lockedDir = path.join(imagesDir, "locked-dir");
      fs.mkdirSync(lockedDir);
      fs.writeFileSync(path.join(lockedDir, "nested.png"), "bytes", "utf8");
      fs.chmodSync(lockedDir, 0o000);
      try {
        expect(() =>
          resolveManagedPromptMediaSource(imagesDir, "locked-dir/nested.png", {
            boundaryRoot: dataRoot,
          }),
        ).toThrow();
      } finally {
        fs.chmodSync(lockedDir, 0o700);
      }
    }
  });
});
