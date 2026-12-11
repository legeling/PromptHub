import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  DatabaseAdapter,
  FOLDER_HIDE_IN_ALL_SCHEMA_VERSION,
  FolderDB,
  PromptDB,
  closeDatabase,
  initDatabase,
  migrateFolderHideInAll,
} from "@prompthub/db";
import type { Folder } from "@prompthub/shared/types";
import {
  collectPromptCanonicalGraph,
  materializePromptCanonicalGraph,
  validatePromptCanonicalGraphSnapshot,
} from "../src/prompt-canonical-export";
import { readPromptCanonicalGraph } from "../src/prompt-canonical-import";
import { stagePromptSnapshotDatabase } from "../src/prompt-canonical-catalog";
import { PromptCausalSyncWorkspace } from "../src/causal-sync/prompt-workspace";
import { syncPayload } from "../src/causal-sync/payload";
import {
  folderTableRows,
  resolveFolderCreateArgs,
  resolveFolderCreateForWorkspace,
  resolveFolderUpdateArgs,
  resolveFolderUpdateForWorkspace,
} from "../src/cli/folder-utils";
import { CliError, EXIT_CODES } from "../src/cli/types";

const HISTORICAL_RUNTIME_DIR = fileURLToPath(
  new URL("./fixtures/historical-runtime/", import.meta.url),
);
const HISTORICAL_FIXTURE_NAMES = ["v0.5.9", "beta.1", "beta.2"] as const;
const EXTRACTION_TIMEOUT_MS = 10_000;
const EXTRACTION_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const TIMESTAMP_ISO = "2026-12-11T00:00:00.000Z";

const tempDirs: string[] = [];

interface HistoricalFixtureManifest {
  archive: {
    filename: string;
  };
  database: {
    relativePath: string;
  };
}

/**
 * 创建测试隔离临时目录并登记到清理队列。
 *
 * @param prefix - 临时目录前缀
 * @returns 创建完成的绝对路径
 * @throws {Error} 当临时目录创建失败时抛出系统异常
 */
function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeDatabase();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("folders.hide_in_all 数据库迁移、契约与多链路兼容 (GH #74)", () => {
  it("幂等迁移缺少 hide_in_all 列的旧 folders 表并保持存量默认为 false", () => {
    const tempDir = createTempDir("prompthub-folder-hide-v11-");
    const db = new DatabaseAdapter(path.join(tempDir, "legacy-folders.db"));
    try {
      db.exec(`
        CREATE TABLE folders (
          id TEXT PRIMARY KEY,
          owner_user_id TEXT,
          visibility TEXT NOT NULL DEFAULT 'private',
          name TEXT NOT NULL,
          icon TEXT,
          parent_id TEXT,
          sort_order INTEGER DEFAULT 0,
          is_private INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER
        );
        INSERT INTO folders (
          id, name, sort_order, is_private, created_at, updated_at
        ) VALUES (
          'folder-legacy', 'Archive', 0, 0, 1700000000000, 1700000000000
        );
      `);

      migrateFolderHideInAll(db);
      migrateFolderHideInAll(db);

      const columns = db
        .prepare("PRAGMA table_info(folders)")
        .all() as Array<{ name: string }>;
      expect(columns.some((col) => col.name === "hide_in_all")).toBe(true);

      const folderDb = new FolderDB(db);
      const migrated = folderDb.getById("folder-legacy");
      expect(migrated?.hideInAll).toBe(false);
      expect(FOLDER_HIDE_IN_ALL_SCHEMA_VERSION).toBe(11);
      expect(CURRENT_DATABASE_SCHEMA_VERSION).toBe(
        FOLDER_HIDE_IN_ALL_SCHEMA_VERSION,
      );
    } finally {
      db.close();
    }
  });

  for (const fixtureName of HISTORICAL_FIXTURE_NAMES) {
    it(`平滑幂等升级历史运行库夹具 ${fixtureName} 并保留存量文件夹 hideInAll=false`, () => {
      const manifestPath = path.join(
        HISTORICAL_RUNTIME_DIR,
        `${fixtureName}.json`,
      );
      const manifest = JSON.parse(
        fs.readFileSync(manifestPath, "utf8"),
      ) as HistoricalFixtureManifest;
      const archiveBytes = fs.readFileSync(
        path.join(HISTORICAL_RUNTIME_DIR, manifest.archive.filename),
      );
      const extractedDir = createTempDir(
        `prompthub-historical-${fixtureName}-`,
      );
      const extracted = spawnSync("tar", ["-xzf", "-", "-C", extractedDir], {
        input: archiveBytes,
        timeout: EXTRACTION_TIMEOUT_MS,
        maxBuffer: EXTRACTION_MAX_BUFFER_BYTES,
      });
      expect(extracted.status, extracted.stderr.toString()).toBe(0);

      const dbPath = path.join(extractedDir, manifest.database.relativePath);
      const upgraded = initDatabase(dbPath);
      const folderDb = new FolderDB(upgraded);
      const folders = folderDb.getAll();
      expect(folders.length).toBeGreaterThanOrEqual(1);
      for (const folder of folders) {
        expect(folder.hideInAll).toBe(false);
      }

      const targetId = folders[0].id;
      const updated = folderDb.update(targetId, { hideInAll: true });
      expect(updated?.hideInAll).toBe(true);
      closeDatabase();

      const reopened = initDatabase(dbPath);
      const reopenedFolder = new FolderDB(reopened).getById(targetId);
      expect(reopenedFolder?.hideInAll).toBe(true);
      expect(reopened.pragma("user_version")).toEqual([
        { user_version: CURRENT_DATABASE_SCHEMA_VERSION },
      ]);
      closeDatabase();
    });
  }

  it("canonical graph 导出、重建与旧快照向后兼容完整保留 hideInAll", () => {
    const tempDir = createTempDir("prompthub-folder-hide-canonical-");
    const dbPath = path.join(tempDir, "source.db");
    const db = initDatabase(dbPath);
    const folderDb = new FolderDB(db);
    const promptDb = new PromptDB(db);

    const hiddenFolder = folderDb.create({
      name: "Archived",
      hideInAll: true,
    });
    const visibleFolder = folderDb.create({
      name: "Active",
    });
    expect(hiddenFolder.hideInAll).toBe(true);
    expect(visibleFolder.hideInAll).toBe(false);

    const snapshot = collectPromptCanonicalGraph(promptDb, folderDb, db);
    const canonicalDir = path.join(tempDir, "canonical");
    materializePromptCanonicalGraph(canonicalDir, snapshot, {
      createdAt: TIMESTAMP_ISO,
    });
    const imported = readPromptCanonicalGraph(canonicalDir);
    const importedHidden = imported.snapshot.folders.find(
      (folder) => folder.id === hiddenFolder.id,
    );
    expect(importedHidden?.hideInAll).toBe(true);

    const rebuiltDbPath = path.join(tempDir, "rebuilt.db");
    stagePromptSnapshotDatabase(
      {
        prompts: [],
        promptVersions: [],
        folders: [
          {
            id: "legacy-folder-no-flag",
            name: "Legacy Folder",
            order: 0,
            isPrivate: false,
            createdAt: TIMESTAMP_ISO,
            updatedAt: TIMESTAMP_ISO,
          },
          {
            id: "new-folder-hidden",
            name: "Hidden Folder",
            order: 1,
            isPrivate: false,
            hideInAll: true,
            createdAt: TIMESTAMP_ISO,
            updatedAt: TIMESTAMP_ISO,
          },
        ],
        promptRelations: [],
        outputFormatItems: [],
      },
      rebuiltDbPath,
      TIMESTAMP_ISO,
    );

    const rebuiltDb = new DatabaseAdapter(rebuiltDbPath, { readOnly: true });
    try {
      const rebuiltFolders = new FolderDB(rebuiltDb);
      expect(rebuiltFolders.getById("legacy-folder-no-flag")?.hideInAll).toBe(
        false,
      );
      expect(rebuiltFolders.getById("new-folder-hidden")?.hideInAll).toBe(true);
    } finally {
      rebuiltDb.close();
    }

    const malformedFolder = {
      id: "bad-hide-flag",
      name: "Malformed",
      order: 0,
      hideInAll: "yes",
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    } as unknown as Folder;

    expect(() => {
      validatePromptCanonicalGraphSnapshot({
        prompts: [],
        promptVersions: [],
        folders: [malformedFolder],
        promptRelations: [],
        outputFormatItems: [],
      });
    }).toThrow("hideInAll flag is invalid");
  });

  it("因果同步工作区无损同步 hideInAll 并兼容不含该字段的历史远端载荷", () => {
    const sourceDir = createTempDir("prompthub-sync-hide-src-");
    const targetDir = createTempDir("prompthub-sync-hide-dst-");
    const sourceDb = initDatabase(path.join(sourceDir, "prompthub.db"));
    const sourceFolders = new FolderDB(sourceDb);
    const created = sourceFolders.create({
      name: "Muted Folder",
      hideInAll: true,
    });

    const sourceWorkspace = new PromptCausalSyncWorkspace(sourceDb, sourceDir);
    const captured = sourceWorkspace.capture();
    closeDatabase();

    const targetDb = initDatabase(path.join(targetDir, "prompthub.db"));
    const targetWorkspace = new PromptCausalSyncWorkspace(targetDb, targetDir);
    targetWorkspace.prepareApplication(captured).apply();
    expect(new FolderDB(targetDb).getById(created.id)?.hideInAll).toBe(true);

    const legacyFolderPayload = syncPayload("folder", "legacy-remote-folder", {
      id: "legacy-remote-folder",
      visibility: "private",
      name: "Legacy Remote",
      order: 0,
      isPrivate: false,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    });
    targetWorkspace.prepareApplication([legacyFolderPayload]).apply();
    expect(
      new FolderDB(targetDb).getById("legacy-remote-folder")?.hideInAll,
    ).toBe(false);

    // 混版本因果同步：同 ID 已有 hideInAll=true，旧端省略 hideInAll 改名后应保留 true，显式 false 才清除
    targetWorkspace.prepareApplication(captured).apply();
    const legacyRenameOfHiddenPayload = syncPayload("folder", created.id, {
      id: created.id,
      visibility: "private",
      name: "Muted Folder Renamed By Legacy",
      order: created.order,
      isPrivate: false,
      createdAt: created.createdAt,
      updatedAt: TIMESTAMP_ISO,
    });
    targetWorkspace.prepareApplication([legacyRenameOfHiddenPayload]).apply();
    const preservedHidden = new FolderDB(targetDb).getById(created.id);
    expect(preservedHidden?.name).toBe("Muted Folder Renamed By Legacy");
    expect(preservedHidden?.hideInAll).toBe(true);

    const explicitClearPayload = syncPayload("folder", created.id, {
      id: created.id,
      visibility: "private",
      name: "Muted Folder Unhidden",
      order: created.order,
      isPrivate: false,
      hideInAll: false,
      createdAt: created.createdAt,
      updatedAt: TIMESTAMP_ISO,
    });
    targetWorkspace.prepareApplication([explicitClearPayload]).apply();
    expect(new FolderDB(targetDb).getById(created.id)?.hideInAll).toBe(false);
    closeDatabase();
  });

  it("CLI 文件夹参数解析与表格投影支持 --hide-in-all / --show-in-all 并拒绝互斥标志", () => {
    expect(
      resolveFolderCreateArgs(["--name", "Muted", "--hide-in-all"]),
    ).toMatchObject({
      name: "Muted",
      hideInAll: true,
    });
    expect(
      resolveFolderUpdateArgs(["--show-in-all"]),
    ).toEqual({
      hideInAll: false,
    });
    expect(() => {
      resolveFolderCreateArgs([
        "--name",
        "Conflict",
        "--hide-in-all",
        "--show-in-all",
      ]);
    }).toThrow("不能同时指定");

    const rows = folderTableRows([
      {
        id: "f-1",
        name: "Muted",
        order: 0,
        isPrivate: false,
        hideInAll: true,
        createdAt: TIMESTAMP_ISO,
        updatedAt: TIMESTAMP_ISO,
      },
    ]);
    expect(rows[0]).toMatchObject({
      id: "f-1",
      hideInAll: true,
    });
  });

  it("CLI 文件夹参数解析层显式拒绝 --private 与 --hide-in-all 组合", () => {
    let createError: unknown;
    try {
      resolveFolderCreateArgs([
        "--name",
        "SecretHidden",
        "--private",
        "--hide-in-all",
      ]);
    } catch (error) {
      createError = error;
    }

    expect(createError).toBeInstanceOf(CliError);
    expect(createError).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: EXIT_CODES.USAGE,
    });
    expect((createError as CliError).message).toContain("--private");
    expect((createError as CliError).message).toContain("--hide-in-all");

    let updateError: unknown;
    try {
      resolveFolderUpdateArgs(["--private", "--hide-in-all"]);
    } catch (error) {
      updateError = error;
    }

    expect(updateError).toBeInstanceOf(CliError);
    expect(updateError).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: EXIT_CODES.USAGE,
    });

    expect(
      resolveFolderCreateArgs([
        "--name",
        "SecretExplicitVisible",
        "--private",
        "--show-in-all",
      ]),
    ).toMatchObject({
      name: "SecretExplicitVisible",
      isPrivate: true,
      hideInAll: false,
    });

    expect(
      resolveFolderUpdateArgs(["--public", "--hide-in-all"]),
    ).toEqual({
      isPrivate: false,
      hideInAll: true,
    });
  });

  it("CLI 文件夹创建与更新对齐桌面端私密作用域与 hideInAll 互斥口径", () => {
    const privateRoot: Folder = {
      id: "private-root",
      name: "Secret Root",
      order: 0,
      isPrivate: true,
      hideInAll: false,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    };
    const privateChild: Folder = {
      id: "private-child",
      name: "Secret Child",
      parentId: privateRoot.id,
      order: 1,
      isPrivate: false,
      hideInAll: false,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    };
    const hiddenNormal: Folder = {
      id: "hidden-normal",
      name: "Muted Folder",
      order: 2,
      isPrivate: false,
      hideInAll: true,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    };
    const workspaceFolders: Folder[] = [
      privateRoot,
      privateChild,
      hiddenNormal,
    ];

    expect(() => {
      resolveFolderCreateForWorkspace(
        {
          name: "Sub Under Secret",
          parentId: privateChild.id,
          hideInAll: true,
        },
        workspaceFolders,
      );
    }).toThrow(CliError);

    expect(
      resolveFolderCreateForWorkspace(
        {
          name: "Sub Under Secret Normal",
          parentId: privateChild.id,
        },
        workspaceFolders,
      ),
    ).toEqual({
      name: "Sub Under Secret Normal",
      parentId: privateChild.id,
    });

    let privateUpdateError: unknown;
    try {
      resolveFolderUpdateForWorkspace(
        privateRoot,
        { hideInAll: true },
        workspaceFolders,
      );
    } catch (error) {
      privateUpdateError = error;
    }

    expect(privateUpdateError).toBeInstanceOf(CliError);
    expect(privateUpdateError).toMatchObject({
      code: "USAGE_ERROR",
      exitCode: EXIT_CODES.USAGE,
    });
    expect((privateUpdateError as CliError).message).toContain("--public");

    expect(() => {
      resolveFolderUpdateForWorkspace(
        privateChild,
        { hideInAll: true },
        workspaceFolders,
      );
    }).toThrow(CliError);

    expect(
      resolveFolderUpdateForWorkspace(
        privateRoot,
        {
          isPrivate: false,
          hideInAll: true,
        },
        workspaceFolders,
      ),
    ).toEqual({
      isPrivate: false,
      hideInAll: true,
    });

    expect(
      resolveFolderUpdateForWorkspace(
        hiddenNormal,
        { isPrivate: true },
        workspaceFolders,
      ),
    ).toEqual({
      isPrivate: true,
      hideInAll: false,
    });

    expect(
      resolveFolderUpdateForWorkspace(
        hiddenNormal,
        { parentId: privateRoot.id },
        workspaceFolders,
      ),
    ).toEqual({
      parentId: privateRoot.id,
      hideInAll: false,
    });

    expect(() => {
      resolveFolderUpdateForWorkspace(
        hiddenNormal,
        {
          parentId: privateRoot.id,
          hideInAll: true,
        },
        workspaceFolders,
      );
    }).toThrow(CliError);
  });
});
