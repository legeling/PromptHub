/**
 * Tests for settings IPC helpers used by the main process on startup.
 *
 * Issue #115: when the user enables "minimize on launch" in settings, the
 * value must be persisted to the SQLite `settings` table so the main process
 * can read it before the window is shown. Previously the value lived only in
 * the renderer's localStorage (zustand persist), which is invisible to main.
 */

import {
  DEFAULT_LAUNCH_AT_STARTUP,
  DEFAULT_MINIMIZE_ON_LAUNCH,
} from "@prompthub/shared/types";
import {
  SCHEMA_TABLES,
  SCHEMA_INDEXES,
} from "../../../src/main/database/schema";
import DatabaseAdapter from "../../../src/main/database/sqlite";
import {
  getLaunchAtStartupSetting,
  getMinimizeOnLaunchSetting,
} from "../../../src/main/settings/settings-readers";

describe("startup settings readers (issues #44 & #115)", () => {
  let rawDb: DatabaseAdapter.Database;

  beforeEach(() => {
    rawDb = new DatabaseAdapter(":memory:");
    rawDb.pragma("journal_mode = WAL");
    rawDb.pragma("foreign_keys = ON");
    rawDb.exec(SCHEMA_TABLES);
    rawDb.exec(SCHEMA_INDEXES);
  });

  afterEach(() => {
    rawDb.close();
  });

  const writeSetting = (key: string, value: unknown) => {
    rawDb
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(key, JSON.stringify(value));
  };

  it("matches shared defaults when settings have never been written", () => {
    expect(getLaunchAtStartupSetting(rawDb)).toBe(DEFAULT_LAUNCH_AT_STARTUP);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(DEFAULT_MINIMIZE_ON_LAUNCH);
  });

  it("returns true when the renderer has persisted true", () => {
    writeSetting("launchAtStartup", true);
    writeSetting("minimizeOnLaunch", true);
    expect(getLaunchAtStartupSetting(rawDb)).toBe(true);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(true);
  });

  it("returns false when the renderer has persisted false", () => {
    writeSetting("launchAtStartup", false);
    writeSetting("minimizeOnLaunch", false);
    expect(getLaunchAtStartupSetting(rawDb)).toBe(false);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(false);
  });

  it("returns false for non-boolean persisted values (defensive)", () => {
    // Defensive: the column stores JSON-encoded text; a corrupted row should
    // not cause the window to silently stay hidden or auto-launch unexpectedly.
    writeSetting("launchAtStartup", "yes");
    writeSetting("minimizeOnLaunch", "maybe");
    expect(getLaunchAtStartupSetting(rawDb)).toBe(false);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(false);
  });

  it("survives malformed JSON values without throwing", () => {
    rawDb
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run("launchAtStartup", "{not-json");
    rawDb
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run("minimizeOnLaunch", "{not-json");
    expect(getLaunchAtStartupSetting(rawDb)).toBe(false);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(false);
  });

  it("is independent from other setting keys", () => {
    writeSetting("launchAtStartup", true);
    writeSetting("minimizeOnLaunch", false);
    writeSetting("autoSave", false);
    expect(getLaunchAtStartupSetting(rawDb)).toBe(true);
    expect(getMinimizeOnLaunchSetting(rawDb)).toBe(false);
  });
});
