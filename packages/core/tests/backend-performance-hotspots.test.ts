import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeDatabase,
  DatabaseAdapter,
  initDatabase,
  McpDB,
  PluginDB,
  SCHEMA,
} from "@prompthub/db";
import type { PluginLibraryEntry } from "@prompthub/shared/types/plugin";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";
import { emptyPluginInventory } from "../src/plugin-library/shared";
import { PluginLibraryStorage } from "../src/plugin-library/storage";
import { PluginStorage, pluginFilesPath } from "../src/plugin-storage";
import { SkillStorageDB } from "../src/skill-storage";
import {
  configureRuntimePaths,
  getDatabasePath,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { CoreMcpLibraryService } from "../src/mcp-library";
import { readMcpSqliteLibrary, writeMcpSqliteLibrary } from "../src/mcp-storage";
import { RuleStorageDB } from "../src/rule-storage";
import { createRulesWorkspaceService } from "../src/rules-workspace";
import {
  writeCanonicalStorageAuthority,
  writeRuntimeLayoutState,
} from "../src";
import { createMcpTestStorage } from "./helpers/mcp-storage";

const tempRoots: string[] = [];
const openDatabases: DatabaseAdapter[] = [];
const PLUGIN_SANDBOX_PREFIX = "ph-perf-plugin-";
const PLUGIN_COLLISION_GUARD_PREFIX = "ph-perf-plugin-1-collision-";

/**
 * 判断候选文件路径是否位于指定目录边界内（含目录自身），
 * 避免因 `mkdtempSync` 随机后缀恰好拼出 `plugin-1` 导致子串匹配误报。
 *
 * @param candidatePath - 待检查的文件或目录路径
 * @param targetDir - 目标目录边界路径
 * @returns 候选路径等于或位于目标目录内时返回 `true`
 * @throws {never} 本函数仅做路径规范化与相对路径计算，不主动抛出异常
 */
function isPathInsideDirectory(
  candidatePath: string,
  targetDir: string,
): boolean {
  const normalizedTarget = path.resolve(targetDir);
  const normalizedCandidate = path.resolve(candidatePath);
  const relativePath = path.relative(normalizedTarget, normalizedCandidate);
  if (relativePath === "") {
    return true;
  }
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`)) {
    return false;
  }
  return !path.isAbsolute(relativePath);
}

function createSandbox(prefix: string): {
  root: string;
  database: DatabaseAdapter;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  const database = new DatabaseAdapter(path.join(root, "data", "prompthub.db"));
  openDatabases.push(database);
  database.exec(SCHEMA);
  database.pragma("foreign_keys = ON");
  return { root, database };
}

function makePluginFixture(
  root: string,
  index: number,
): PluginLibraryEntry {
  const packageDir = path.join(root, "seed-plugins", `plugin-${index}`);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "manifest.json"),
    JSON.stringify({ name: `plugin-${index}`, version: "1.0.0" }),
    "utf8",
  );
  const now = 1_760_000_000_000 + index;
  return {
    id: `plugin-${index}`,
    name: `plugin-${index}`,
    displayName: `Plugin ${index}`,
    trustLevel: "custom",
    inventory: emptyPluginInventory(),
    classification: "bundle",
    source: { kind: "local", url: packageDir },
    localPackagePath: packageDir,
    installedAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  for (const database of openDatabases.splice(0)) {
    try {
      database.close();
    } catch {
      // already closed
    }
  }
  resetRuntimePaths();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("BACKLOG-16 backend performance hotspots", () => {
  it("P0-1 & P1-4: creates a single Plugin version and reads single-plugin history without touching unrelated plugins", () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), PLUGIN_SANDBOX_PREFIX)),
    );
    tempRoots.push(root);
    configureRuntimePaths({ userDataPath: root });
    const database = initDatabase(getDatabasePath());

    const storage = new PluginLibraryStorage();
    const seeded: PluginLibraryEntry[] = [];
    for (let index = 0; index < 8; index += 1) {
      seeded.push(makePluginFixture(root, index));
    }
    const owner = new PluginStorage(database, root);
    owner.writeLibraryDelta(seeded);
    for (let index = 0; index < seeded.length; index += 1) {
      storage.createPluginVersion(seeded[index].id, `seed-${index}`);
    }

    const untouchedDir = pluginFilesPath(root, "plugin-1");
    const untouchedCurrentMtime = fs.statSync(
      path.join(untouchedDir, "current", "manifest.json"),
    ).mtimeMs;

    const runSpy = vi.spyOn(database, "run");
    const writeFileSpy = vi.spyOn(fs, "writeFileSync");

    const created = storage.createPluginVersion("plugin-0", "incremental");
    expect(created.version).toBe(2);
    expect(created.pluginId).toBe("plugin-0");

    const sqlStatements = runSpy.mock.calls.map((call) => String(call[0]));
    expect(
      sqlStatements.some((sql) => sql.includes("DELETE FROM plugin_versions")),
    ).toBe(false);
    expect(
      sqlStatements.filter((sql) => sql.includes("INSERT INTO plugins")).length,
    ).toBe(0);
    expect(
      sqlStatements.filter((sql) => sql.includes("INSERT INTO plugin_versions"))
        .length,
    ).toBe(1);

    const writtenPaths = writeFileSpy.mock.calls.map((call) => String(call[0]));
    expect(
      writtenPaths.some((filePath) =>
        isPathInsideDirectory(filePath, untouchedDir),
      ),
    ).toBe(false);
    expect(
      fs.statSync(path.join(untouchedDir, "current", "manifest.json")).mtimeMs,
    ).toBe(untouchedCurrentMtime);

    // P1-4: reading one plugin's versions filters by plugin_id in SQL and opens 0 files from unrelated plugins.
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const allSpy = vi.spyOn(database, "all");
    const targetVersions = storage.getPluginVersions("plugin-0");
    expect(targetVersions).toHaveLength(2);
    expect(
      allSpy.mock.calls.some((call) =>
        String(call[0]).includes("WHERE plugin_id = ?"),
      ),
    ).toBe(true);
    const readPaths = readFileSpy.mock.calls.map((call) => String(call[0]));
    expect(
      readPaths.some((filePath) =>
        isPathInsideDirectory(filePath, untouchedDir),
      ),
    ).toBe(false);

    // Rollback integrity: injected SQL failure leaves plugin_versions and disk snapshots untouched.
    database.exec(
      "CREATE TRIGGER fail_version_insert BEFORE INSERT ON plugin_versions BEGIN SELECT RAISE(ABORT, 'injected version failure'); END;",
    );
    expect(() => storage.createPluginVersion("plugin-0", "should-fail")).toThrow(
      "injected version failure",
    );
    database.exec("DROP TRIGGER fail_version_insert");
    expect(new PluginDB(database).versionsByPlugin("plugin-0")).toHaveLength(2);
    expect(
      fs.existsSync(
        path.join(pluginFilesPath(root, "plugin-0"), "versions", "3"),
      ),
    ).toBe(false);
  });

  it("P0-1 regression: boundary path assertions stay stable even when temp root itself contains plugin-1", () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), PLUGIN_COLLISION_GUARD_PREFIX)),
    );
    tempRoots.push(root);
    expect(root.includes("plugin-1")).toBe(true);

    configureRuntimePaths({ userDataPath: root });
    const database = initDatabase(getDatabasePath());

    const storage = new PluginLibraryStorage();
    const seeded = [makePluginFixture(root, 0), makePluginFixture(root, 1)];
    const owner = new PluginStorage(database, root);
    owner.writeLibraryDelta(seeded);
    storage.createPluginVersion("plugin-0", "seed-0");
    storage.createPluginVersion("plugin-1", "seed-1");

    const untouchedDir = pluginFilesPath(root, "plugin-1");
    const siblingPrefixDir = pluginFilesPath(root, "plugin-10");
    expect(
      isPathInsideDirectory(
        path.join(untouchedDir, "current", "manifest.json"),
        untouchedDir,
      ),
    ).toBe(true);
    expect(
      isPathInsideDirectory(
        path.join(siblingPrefixDir, "current", "manifest.json"),
        untouchedDir,
      ),
    ).toBe(false);

    const writeFileSpy = vi.spyOn(fs, "writeFileSync");
    const readFileSpy = vi.spyOn(fs, "readFileSync");

    const created = storage.createPluginVersion("plugin-0", "incremental");
    expect(created.version).toBe(2);
    expect(storage.getPluginVersions("plugin-0")).toHaveLength(2);

    const writtenPaths = writeFileSpy.mock.calls.map((call) => String(call[0]));
    const readPaths = readFileSpy.mock.calls.map((call) => String(call[0]));
    expect(writtenPaths.length).toBeGreaterThan(0);
    expect(
      writtenPaths.some((filePath) =>
        isPathInsideDirectory(filePath, untouchedDir),
      ),
    ).toBe(false);
    expect(
      readPaths.some((filePath) =>
        isPathInsideDirectory(filePath, untouchedDir),
      ),
    ).toBe(false);
  });

  it("P0-2: Skill metadata list opens zero entrypoint files while getById still validates and hydrates body", () => {
    const { root, database } = createSandbox("ph-perf-skill-");
    configureRuntimePaths({ userDataPath: root });
    const skillsRoot = path.join(root, "data", "skills");
    const skillDb = new SkillStorageDB(database, {
      rootPath: root,
      skillsRoot,
      allowLinkedPackages: true,
    });

    const ids: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const created = skillDb.create({
        name: `skill-${index}`,
        description: `Description ${index}`,
        protocol_type: "skill",
        content: `# Skill ${index}\nBody text ${index}`,
        is_favorite: false,
      });
      ids.push(created.id);
    }

    const openSpy = vi.spyOn(fs, "openSync");
    const metadataList = skillDb.getAllMetadata();
    expect(metadataList).toHaveLength(10);
    expect(openSpy).not.toHaveBeenCalled();
    for (const item of metadataList) {
      expect(item.content).toBeUndefined();
      expect(item.instructions).toBeUndefined();
      expect(item.local_repo_path).toBeTruthy();
    }

    const detail = skillDb.getById(ids[0]);
    expect(detail?.content).toContain("Body text 0");
    expect(detail?.instructions).toContain("Body text 0");
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Missing SKILL.md still preserves metadata without throwing on detail read.
    const missingEntrypointPath = path.join(
      detail!.local_repo_path!,
      "SKILL.md",
    );
    fs.unlinkSync(missingEntrypointPath);
    const missingDetail = skillDb.getById(ids[0]);
    expect(missingDetail?.id).toBe(ids[0]);
    expect(missingDetail?.content).toBeUndefined();
  });

  it("P0-3: MCP library read uses one consistent snapshot with constant SQL queries and preserves redaction and concurrency checks", () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-perf-mcp-")),
    );
    tempRoots.push(root);
    configureRuntimePaths({ userDataPath: root });
    const mcpStorage = createMcpTestStorage();
    writeRuntimeLayoutState(root);
    writeCanonicalStorageAuthority(root, {
      consistencyId: "c".repeat(64),
      operationId: "perf-mcp",
    });
    const service = new CoreMcpLibraryService(mcpStorage.options);

    const createdIds: string[] = [];
    for (let index = 0; index < 25; index += 1) {
      const created = service.createServer({
        name: `server-${index}`,
        command: "npx",
        args: ["-y", `pkg-${index}`],
        env: {
          API_KEY: `secret-token-${index}`,
          PUBLIC_MODE: "1",
        },
      });
      createdIds.push(created.id);
    }
    const existingLib = readMcpSqliteLibrary(mcpStorage.options, false);
    writeMcpSqliteLibrary(
      {
        ...existingLib,
        bindings: [
          {
            id: "binding-codex",
            target: "codex",
            scope: "global",
            path: "/Users/test/.codex/config.toml",
            enabled: true,
            serverIds: [createdIds[0], createdIds[1]],
            createdAt: 1_760_000_000_000,
            updatedAt: 1_760_000_000_000,
          },
        ],
      },
      mcpStorage.options,
    );

    const allSpy = vi.spyOn(mcpStorage.database, "all");
    const getSpy = vi.spyOn(mcpStorage.database, "get");

    const redactedLibrary = readMcpSqliteLibrary(mcpStorage.options, true);
    expect(redactedLibrary.servers).toHaveLength(25);
    expect(redactedLibrary.bindings).toHaveLength(1);
    expect(redactedLibrary.servers[0].env?.API_KEY).toBe(MCP_REDACTED_VALUE);
    expect(redactedLibrary.servers[0].env?.PUBLIC_MODE).toBe(MCP_REDACTED_VALUE);
    expect(
      allSpy.mock.calls.length + getSpy.mock.calls.length,
    ).toBeLessThanOrEqual(8);

    allSpy.mockClear();
    getSpy.mockClear();
    const fullLibrary = readMcpSqliteLibrary(mcpStorage.options, false);
    const serverZero = fullLibrary.servers.find(
      (entry) => entry.name === "server-0",
    );
    expect(serverZero?.env?.API_KEY).toBe("secret-token-0");
    expect(serverZero?.env?.PUBLIC_MODE).toBe("1");
    expect(
      allSpy.mock.calls.length + getSpy.mock.calls.length,
    ).toBeLessThanOrEqual(9);

    // Optimistic concurrency check on READ_REVISION remains active.
    const staleSnapshot = readMcpSqliteLibrary(mcpStorage.options, false);
    new McpDB(mcpStorage.database).setServerPausedFlag(
      createdIds[0],
      true,
      Date.now() + 1000,
    );
    expect(() =>
      writeMcpSqliteLibrary(staleSnapshot, mcpStorage.options),
    ).toThrow(/changed in another process/i);
  });

  it("P1-5: Rules project scan avoids per-row getById and readRuleContent avoids duplicate target reads", async () => {
    const { root, database } = createSandbox("ph-perf-rules-");
    const rulesDir = path.join(root, "data", "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    const ruleDb = new RuleStorageDB(database, {
      rootPath: root,
      rulesRoot: rulesDir,
      ownerUserId: "local",
    });
    const service = createRulesWorkspaceService({
      getRulesDir: () => rulesDir,
      createRuleDb: () => ruleDb,
      getPlatformGlobalRulePath: (platform) =>
        path.join(root, "global-rules", platform.id, "AGENTS.md"),
      getPlatformRootDir: (platform) =>
        path.join(root, "global-rules", platform.id),
    });

    const projectRuleIds: Array<`project:${string}`> = [];
    for (let index = 0; index < 15; index += 1) {
      const projectDir = path.join(root, "projects", `proj-${index}`);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, "AGENTS.md"),
        `# Project ${index}\n`,
        "utf8",
      );
      const created = await service.createProjectRule({
        id: `proj-${index}`,
        name: `Project ${index}`,
        rootPath: projectDir,
      });
      projectRuleIds.push(created.id as `project:${string}`);
    }

    // Warm global rules once so steady-state scan measures steady-state queries.
    await service.scanRuleDescriptors();

    const getByIdSpy = vi.spyOn(ruleDb, "getById");
    const getAllSpy = vi.spyOn(ruleDb, "getAll");
    const descriptors = await service.scanRuleDescriptors();
    const projectDescriptors = descriptors.filter(
      (item) => item.group === "workspace",
    );
    expect(projectDescriptors).toHaveLength(15);
    expect(getAllSpy).toHaveBeenCalledTimes(1);
    expect(getByIdSpy).toHaveBeenCalledTimes(0);

    // Mutate one project target file externally; readRuleContent reads target once and updates status.
    const modifiedTargetPath = path.join(
      root,
      "projects",
      "proj-0",
      "AGENTS.md",
    );
    fs.writeFileSync(modifiedTargetPath, "# Externally edited\n", "utf8");
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const detail = await service.readRuleContent(projectRuleIds[0]);
    expect(detail.syncStatus).toBe("out-of-sync");
    expect(detail.targetContent).toBe("# Externally edited\n");
    const targetReads = readFileSpy.mock.calls.filter(
      (call) => String(call[0]) === modifiedTargetPath,
    );
    expect(targetReads).toHaveLength(1);
  });
});
