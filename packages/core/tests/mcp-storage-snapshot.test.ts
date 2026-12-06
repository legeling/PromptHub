import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  McpDB,
  MCP_SCHEMA_TABLES,
  DatabaseAdapter,
  copyMcpDatabaseState,
  initDatabase,
  closeDatabase,
  migrateMcpServerPaused,
} from "@prompthub/db";
import { exportMcpStorageFiles } from "../src/mcp-storage-file-snapshot";
import { configureRuntimePaths, resetRuntimePaths } from "../src/runtime-paths";
import { createMcpTestStorage } from "./helpers/mcp-storage";
import { CoreMcpLibraryService } from "../src/mcp-library";
import { initializeMcpStorage } from "../src/mcp-storage-migration";
import {
  exportMcpStorageSnapshot,
  restoreMcpStorageSnapshot,
  copyMcpHistoricalContents,
  readMcpStorageSnapshotLibrary,
} from "../src/mcp-storage-snapshot";

let root: string,
  storage: ReturnType<typeof createMcpTestStorage>,
  service: CoreMcpLibraryService;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-snapshot-test-"));
  configureRuntimePaths({ userDataPath: root });
  storage = createMcpTestStorage();
  service = new CoreMcpLibraryService(storage.options);
});
afterEach(() => {
  storage.dispose();
  resetRuntimePaths();
  fs.rmSync(root, { recursive: true, force: true });
});
function snapshot(): { image: string; historyRoot: string } {
  const image = path.join(root, "mcp-state.sqlite"),
    historyRoot = path.join(root, "snapshot-history");
  exportMcpStorageSnapshot(image, storage.options);
  const database = new DatabaseAdapter(image, { readOnly: true });
  try {
    copyMcpHistoricalContents(
      database,
      path.join(root, "data", "mcp"),
      historyRoot,
    );
  } finally {
    database.close();
  }
  return { image, historyRoot };
}
it("restores opaque credentials and SQL version metadata without copying unrelated domains", () => {
  const server = service.createServer({
    name: "Docs.API",
    command: "node",
    env: { TOKEN: "snapshot-test-value" },
  });
  service.createVersion(server.id, "Retained note");
  storage.database.run(
    "INSERT INTO settings (key,value) VALUES (?,?)",
    "retained",
    "unchanged",
  );
  const saved = snapshot();
  expect(readMcpStorageSnapshotLibrary(saved.image).servers[0].env).toEqual({
    TOKEN: "[REDACTED]",
  });
  service.updateServer(server.id, { args: ["changed.mjs"] });
  restoreMcpStorageSnapshot(saved.image, {
    ...storage.options,
    historyRoot: saved.historyRoot,
  });
  expect(service.read().servers[0].env).toEqual({
    TOKEN: "snapshot-test-value",
  });
  expect(
    service.listVersions(server.id).items.map((item) => item.version),
  ).toEqual([2, 1]);
  expect(service.getVersion(server.id, 2).note).toBe("Retained note");
  expect(
    storage.database.get(
      "SELECT value FROM settings WHERE key = ?",
      "retained",
    ),
  ).toEqual({ value: "unchanged" });
});
it("resolves immutable file collisions and rolls back a failed restore", () => {
  const server = service.createServer({ name: "collision", command: "node" });
  service.createVersion(server.id, "Archived version");
  const saved = snapshot();
  service.deleteVersion(server.id, 1);
  const oldPath = path.join(
    root,
    "data",
    "mcp",
    server.id,
    "versions",
    "000001.json",
  );
  fs.writeFileSync(oldPath, "unrelated collision bytes");
  const before = service.listVersions(server.id);
  expect(() =>
    restoreMcpStorageSnapshot(saved.image, {
      ...storage.options,
      historyRoot: saved.historyRoot,
      injectPublicationFailure() {
        throw new Error("restore fault");
      },
    }),
  ).toThrow(/restore fault/);
  expect(service.listVersions(server.id)).toEqual(before);
  expect(fs.readFileSync(oldPath, "utf8")).toBe("unrelated collision bytes");
  restoreMcpStorageSnapshot(saved.image, {
    ...storage.options,
    historyRoot: saved.historyRoot,
  });
  expect(
    new McpDB(storage.database).version(server.id, 1)?.contentPath,
  ).toMatch(/-[a-f0-9]{64}\.json$/);
  expect(service.getVersion(server.id, 1).server.command).toBe("node");
  initializeMcpStorage(storage.options);
  expect(fs.readFileSync(oldPath, "utf8")).toBe("unrelated collision bytes");
  expect(service.getVersion(server.id, 1).server.command).toBe("node");
});

it("migrates a real v0.6.3 database without paused column and exports MCP snapshot regardless of column order", () => {
  const legacyRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "mcp-v063-upgrade-"),
  );
  try {
    configureRuntimePaths({ userDataPath: legacyRoot });
    const dbPath = path.join(legacyRoot, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const legacyDb = initDatabase(dbPath);
    // 真实模拟 v0.6.3 存量库：重建不含 paused 列的 mcp_servers 表
    legacyDb.pragma("foreign_keys = OFF");
    legacyDb.exec(`
      DROP TABLE mcp_servers;
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT COLLATE BINARY NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('stdio', 'streamable-http', 'sse')),
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        is_favorite INTEGER NOT NULL CHECK(is_favorite IN (0, 1)),
        tags_json TEXT,
        notes TEXT,
        config_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        current_version INTEGER NOT NULL CHECK(current_version > 0),
        max_version INTEGER NOT NULL CHECK(max_version >= current_version),
        FOREIGN KEY(id, current_version) REFERENCES mcp_versions(server_id, version)
          ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
      );
    `);
    legacyDb.pragma("foreign_keys = ON");

    const columnsBefore = (
      legacyDb.pragma("table_info(mcp_servers)") as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columnsBefore).not.toContain("paused");

    // 执行 v10 迁移：ALTER TABLE ADD COLUMN 会把 paused 追加在表末尾
    migrateMcpServerPaused(legacyDb);
    const columnsAfter = (
      legacyDb.pragma("table_info(mcp_servers)") as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columnsAfter[columnsAfter.length - 1]).toBe("paused");

    const legacyOptions = {
      database: legacyDb,
      masterKeyStore: storage.options.masterKeyStore,
    };
    initializeMcpStorage(legacyOptions);
    const legacyService = new CoreMcpLibraryService(legacyOptions);
    const activeServer = legacyService.createServer({
      name: "legacy-active",
      displayName: "Legacy Active",
      command: "node",
      args: ["active.mjs"],
    });
    const pausedServer = legacyService.createServer({
      name: "legacy-paused",
      displayName: "Legacy Paused",
      command: "node",
      args: ["paused.mjs"],
    });
    legacyService.updateServer(pausedServer.id, { paused: true });

    // 1. 验证标准目标库（paused 位于末尾）可直接复制
    const standardTarget = new DatabaseAdapter(":memory:");
    try {
      standardTarget.pragma("foreign_keys = ON");
      standardTarget.exec(MCP_SCHEMA_TABLES);
      const counts = copyMcpDatabaseState(legacyDb, standardTarget);
      expect(counts.mcp_servers).toBe(2);
      const copied = new McpDB(standardTarget)
        .servers()
        .map((row) => row.server)
        .sort((left, right) => left.name.localeCompare(right.name));
      expect(copied.map((item) => [item.name, Boolean(item.paused)])).toEqual([
        ["legacy-active", false],
        ["legacy-paused", true],
      ]);
    } finally {
      standardTarget.close();
    }

    // 2. 验证即便目标表物理列顺序不同（paused 位于中间），copyMcpDatabaseState 仍能按列名精确迁移
    const reorderedTarget = new DatabaseAdapter(":memory:");
    try {
      reorderedTarget.pragma("foreign_keys = ON");
      reorderedTarget.exec(
        MCP_SCHEMA_TABLES.replace(
          "enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),",
          "enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),\n  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1)),",
        ).replace(
          "\n  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0, 1)),\n  FOREIGN KEY",
          "\n  FOREIGN KEY",
        ),
      );
      const counts = copyMcpDatabaseState(legacyDb, reorderedTarget);
      expect(counts.mcp_servers).toBe(2);
      const copied = new McpDB(reorderedTarget)
        .servers()
        .map((row) => row.server)
        .sort((left, right) => left.name.localeCompare(right.name));
      expect(copied.map((item) => [item.name, Boolean(item.paused)])).toEqual([
        ["legacy-active", false],
        ["legacy-paused", true],
      ]);
    } finally {
      reorderedTarget.close();
    }

    // 3. 验证真实选择性导出 exportMcpStorageFiles 与快照读取完整保留全部字段与 paused 状态
    const exportedFiles = exportMcpStorageFiles();
    const sqliteEntry = exportedFiles.find(
      (entry) => entry.relativePath === "mcp-state.sqlite",
    );
    expect(sqliteEntry).toBeDefined();
    const exportedImagePath = path.join(legacyRoot, "exported-mcp.sqlite");
    fs.writeFileSync(
      exportedImagePath,
      Buffer.from(sqliteEntry!.contentBase64, "base64"),
    );
    const snapshotLibrary = readMcpStorageSnapshotLibrary(exportedImagePath);
    const sortedServers = [...snapshotLibrary.servers].sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    expect(sortedServers).toHaveLength(2);
    expect(sortedServers[0]).toMatchObject({
      id: activeServer.id,
      name: "legacy-active",
      displayName: "Legacy Active",
      args: ["active.mjs"],
    });
    expect(Boolean(sortedServers[0].paused)).toBe(false);
    expect(sortedServers[1]).toMatchObject({
      id: pausedServer.id,
      name: "legacy-paused",
      displayName: "Legacy Paused",
      args: ["paused.mjs"],
      paused: true,
    });
  } finally {
    closeDatabase();
    configureRuntimePaths({ userDataPath: root });
    fs.rmSync(legacyRoot, { recursive: true, force: true });
  }
});
