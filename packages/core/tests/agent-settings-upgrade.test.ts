import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSettingsRepository } from "../src/agent-management/agent-settings-repository";
import { writeCanonicalStorageAuthority } from "../src/canonical-storage-authority";
import {
  convertAgentSettingsV1,
  migrateAgentSettingsV1,
} from "../src/migrations/agent-settings-v1";

let root: string;
let database: DatabaseAdapter.Database;
const builtinIds = new Set(["codex"]);
function put(key: string, value: unknown): void {
  database
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
    .run(key, JSON.stringify(value));
}
function publishFileAuthority(): void {
  writeCanonicalStorageAuthority(root, {
    consistencyId: "a".repeat(64),
    operationId: "upgrade-test",
  });
}
function device(overrides: unknown): string {
  const file = path.join(root, "config/devices/agents.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      kind: "prompthub-agent-device-config",
      version: 1,
      deviceId: "previous-device",
      updatedAt: "2026-09-01T00:00:00.000Z",
      builtinAgentOverrides: overrides,
      customAgents: [],
      disabledPlatformIds: ["claude"],
      agentIdentityPreferences: {},
    }),
  );
  return file;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-agent-upgrade-"));
  database = new DatabaseAdapter(path.join(root, "test.db"));
  database.exec(SCHEMA);
});
afterEach(() => {
  database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Agent configuration upgrade and current repository", () => {
  it.each([
    [
      "omitted setting",
      "BEFORE INSERT ON settings WHEN NEW.key='customAgents' BEGIN SELECT RAISE(IGNORE); END",
    ],
    [
      "overwritten setting",
      "AFTER INSERT ON settings WHEN NEW.key='customAgents' BEGIN UPDATE settings SET value='[]' WHERE key=NEW.key; END",
    ],
    [
      "retained alias",
      "BEFORE DELETE ON settings WHEN OLD.key='customSkillScanPaths' BEGIN SELECT RAISE(IGNORE); END",
    ],
    [
      "missing completion",
      "BEFORE INSERT ON schema_migrations WHEN NEW.name='agent-settings-v1' BEGIN SELECT RAISE(IGNORE); END",
    ],
  ])(
    "rolls back a silently %s and verifies retry across two reopens",
    (_label, trigger) => {
      put("customSkillScanPaths", ["/old/agent"]);
      const sourceFile = device({});
      const original = fs.readFileSync(sourceFile);
      database.exec(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
      );
      database.exec(`CREATE TRIGGER fault ${trigger}`);
      expect(() => migrateAgentSettingsV1(database, root)).toThrow(
        /verify Agent migration/,
      );
      expect(database.all("SELECT key, value FROM settings")).toEqual([
        { key: "customSkillScanPaths", value: '["/old/agent"]' },
      ]);
      expect(
        database.get(
          "SELECT name FROM schema_migrations WHERE name='agent-settings-v1'",
        ),
      ).toBeNull();
      expect(fs.readFileSync(sourceFile)).toEqual(original);
      database.exec("DROP TRIGGER fault");
      migrateAgentSettingsV1(database, root);
      const marker = database.get(
        "SELECT * FROM schema_migrations WHERE name='agent-settings-v1'",
      );
      expect(marker).toBeTruthy();
      expect(fs.existsSync(sourceFile)).toBe(false);
      for (let reopen = 0; reopen < 2; reopen++) {
        database.close();
        database = new DatabaseAdapter(path.join(root, "test.db"));
        const writesBefore = database.get("SELECT total_changes() AS n");
        migrateAgentSettingsV1(database, root);
        expect(database.get("SELECT total_changes() AS n")).toEqual(
          writesBefore,
        );
        expect(
          database.get(
            "SELECT * FROM schema_migrations WHERE name='agent-settings-v1'",
          ),
        ).toEqual(marker);
        expect(
          new AgentSettingsRepository(database)
            .read()
            .customAgents.map((agent) => agent.rootPath),
        ).toEqual(["/old/agent"]);
      }
    },
  );

  it("retains issued completion time when a restored source requires conversion", () => {
    migrateAgentSettingsV1(database, root);
    database.exec(
      "UPDATE schema_migrations SET applied_at=123 WHERE name='agent-settings-v1'",
    );
    put("customSkillScanPaths", []);
    migrateAgentSettingsV1(database, root);
    expect(
      database.get(
        "SELECT applied_at FROM schema_migrations WHERE name='agent-settings-v1'",
      ),
    ).toEqual({ applied_at: 123 });
  });

  it("upgrades legacy roots, edits, clears and reopens without resurrecting aliases", () => {
    put("customPlatformRootPaths", { codex: path.join(root, "codex") });
    put("customAgentRootPaths", [path.join(root, "custom")]);
    migrateAgentSettingsV1(database, root);
    const repository = new AgentSettingsRepository(database);
    expect(repository.read().builtinAgentOverrides.codex.rootPath).toBe(
      path.join(root, "codex"),
    );
    expect(repository.read().customAgents[0].rootPath).toBe(
      path.join(root, "custom"),
    );
    repository.setBuiltinOverride(
      "codex",
      { rootPath: path.join(root, "changed") },
      builtinIds,
    );
    repository.resetBuiltinOverride("codex", builtinIds);
    database.close();
    database = new DatabaseAdapter(path.join(root, "test.db"));
    migrateAgentSettingsV1(database, root);
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides,
    ).toEqual({});
    expect(
      database
        .prepare("SELECT key FROM settings WHERE key IN (?, ?)")
        .all("customPlatformRootPaths", "customAgentRootPaths"),
    ).toEqual([]);
    expect(
      fs.readdirSync(path.join(root, "recovery/agent-settings-v1")),
    ).toHaveLength(1);
  });

  it.each(["database", "file without device"])(
    "preserves all four SQLite values in %s mode across reopen",
    (mode) => {
      if (mode === "database") device({ codex: { rootPath: "/stale" } });
      else publishFileAuthority();
      const cleared = {
        builtinAgentOverrides: {},
        customAgents: [],
        disabledPlatformIds: [],
        agentIdentityPreferences: { codex: { name: "codex", icon: "codex" } },
      };
      for (const [key, value] of Object.entries(cleared)) put(key, value);
      migrateAgentSettingsV1(database, root);
      expect(new AgentSettingsRepository(database).read()).toEqual(cleared);
      database.close();
      database = new DatabaseAdapter(path.join(root, "test.db"));
      migrateAgentSettingsV1(database, root);
      expect(new AgentSettingsRepository(database).read()).toEqual(cleared);
    },
  );

  it("keeps undecodable device bytes and database settings intact for recovery", () => {
    put("builtinAgentOverrides", {});
    const file = device({});
    const original = Buffer.from([0xff, 0x80]);
    fs.writeFileSync(file, original);
    expect(() => migrateAgentSettingsV1(database, root)).toThrow(/encoding/);
    expect(fs.readFileSync(file)).toEqual(original);
    expect(
      database.get(
        "SELECT value FROM settings WHERE key='builtinAgentOverrides'",
      ),
    ).toEqual({ value: "{}" });
  });

  it("imports the former device authority once and retains its original bytes for recovery", () => {
    publishFileAuthority();
    put("builtinAgentOverrides", {
      codex: { rootPath: path.join(root, "projection") },
    });
    const file = device({ codex: { rootPath: path.join(root, "authority") } });
    const original = fs.readFileSync(file, "utf8");
    migrateAgentSettingsV1(database, root);
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides.codex
        .rootPath,
    ).toBe(path.join(root, "authority"));
    expect(fs.existsSync(file)).toBe(false);
    const backups = fs.readdirSync(
      path.join(root, "recovery/agent-settings-v1"),
    );
    const saved = JSON.parse(
      fs.readFileSync(
        path.join(root, "recovery/agent-settings-v1", backups[0]),
        "utf8",
      ),
    );
    expect(saved.deviceDocument).toBe(original);
    new AgentSettingsRepository(database).resetBuiltinOverride(
      "codex",
      builtinIds,
    );
    migrateAgentSettingsV1(database, root);
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides,
    ).toEqual({});
  });

  it("processes an explicitly restored old device document even after a previous upgrade", () => {
    publishFileAuthority();
    migrateAgentSettingsV1(database, root);
    device({ codex: { rootPath: path.join(root, "restored") } });
    migrateAgentSettingsV1(database, root);
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides.codex
        .rootPath,
    ).toBe(path.join(root, "restored"));
  });

  it("preserves an ambiguous empty current value and old aliases without guessing", () => {
    put("builtinAgentOverrides", {});
    put("customPlatformRootPaths", { codex: path.join(root, "legacy") });
    expect(() => migrateAgentSettingsV1(database, root)).toThrow(/conflict/i);
    expect(
      database
        .prepare("SELECT value FROM settings WHERE key = ?")
        .get("customPlatformRootPaths"),
    ).toBeTruthy();
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides,
    ).toEqual({});
  });

  it("rolls back SQLite and the device file on a real database write failure, then retries", () => {
    publishFileAuthority();
    const file = device({ codex: { rootPath: path.join(root, "source") } });
    const original = fs.readFileSync(file, "utf8");
    database.exec(
      "CREATE TRIGGER reject_agent_settings BEFORE INSERT ON settings WHEN NEW.key = 'customAgents' BEGIN SELECT RAISE(ABORT, 'injected settings failure'); END;",
    );
    expect(() => migrateAgentSettingsV1(database, root)).toThrow(
      /injected settings failure/,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    expect(
      database
        .prepare("SELECT value FROM settings WHERE key = ?")
        .get("builtinAgentOverrides"),
    ).toBeNull();
    database.exec("DROP TRIGGER reject_agent_settings");
    migrateAgentSettingsV1(database, root);
    expect(
      new AgentSettingsRepository(database).read().builtinAgentOverrides.codex
        .rootPath,
    ).toBe(path.join(root, "source"));
  });

  it.each([
    [
      "customPlatformRootPaths",
      {},
      "customSkillPlatformPaths",
      { codex: "/legacy/skills" },
    ],
    ["customAgentRootPaths", [], "customSkillScanPaths", ["/legacy/skills"]],
    ["customAgents", null, "customAgentRootPaths", ["/legacy"]],
  ])(
    "preserves conflicting or malformed historical fields (%s)",
    (key, value, olderKey, olderValue) => {
      put(String(key), value);
      put(String(olderKey), olderValue);
      const before = database
        .prepare("SELECT key, value FROM settings ORDER BY key")
        .all();
      expect(() => migrateAgentSettingsV1(database, root)).toThrow();
      expect(
        database.prepare("SELECT key, value FROM settings ORDER BY key").all(),
      ).toEqual(before);
    },
  );

  it("rejects malformed current settings and unsafe inputs without changing existing data", () => {
    const repository = new AgentSettingsRepository(database);
    repository.setBuiltinOverride(
      "codex",
      { rootPath: path.join(root, "valid") },
      builtinIds,
    );
    expect(() =>
      repository.patch({
        builtinAgentOverrides: { codex: { rootPath: "bad\0path" } },
      }),
    ).toThrow();
    expect(repository.read().builtinAgentOverrides.codex.rootPath).toBe(
      path.join(root, "valid"),
    );
    database
      .prepare("UPDATE settings SET value = ? WHERE key = ?")
      .run("{broken", "builtinAgentOverrides");
    expect(() => repository.read()).toThrow(/builtinAgentOverrides/);
  });

  it("derives antigravity-cli rootDir accurately from legacy customSkillPlatformPaths without treating skills/ as CLI root", () => {
    const fromLegacyCliSkills = convertAgentSettingsV1({
      customSkillPlatformPaths: {
        "antigravity-cli": "~/.gemini/antigravity-cli/skills",
      },
    });
    expect(
      fromLegacyCliSkills.builtinAgentOverrides["antigravity-cli"]?.rootPath,
    ).toBe(path.join(os.homedir(), ".gemini", "antigravity-cli"));

    const fromCustomCliSkills = convertAgentSettingsV1({
      customSkillPlatformPaths: {
        "antigravity-cli": "/custom/agy/skills",
      },
    });
    expect(
      fromCustomCliSkills.builtinAgentOverrides["antigravity-cli"]?.rootPath,
    ).toBe("/custom/agy");

    const fromSharedConfigSkills = convertAgentSettingsV1({
      customSkillPlatformPaths: {
        "antigravity-cli": "~/.gemini/config/skills",
      },
    });
    expect(
      fromSharedConfigSkills.builtinAgentOverrides["antigravity-cli"]?.rootPath,
    ).toBe(path.join(os.homedir(), ".gemini", "antigravity-cli"));
  });
});
