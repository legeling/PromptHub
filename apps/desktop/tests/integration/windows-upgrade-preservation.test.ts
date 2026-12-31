/** @vitest-environment node */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertUpgradeDataRestored,
  getDataPathStatus,
  isSamePlatformPath,
  isPathWritable,
  readConfiguredDataPath,
  resolveInitialUserDataPath,
  writeConfiguredDataPath,
} from "../../src/main/data-path";
import {
  createUpgradeDataSnapshot,
  listUpgradeBackups,
} from "../../src/main/services/upgrade-backup";

const DATABASE_NAME = "prompthub.db";
const FROM_VERSION = "0.7.2";
const TO_VERSION = "0.7.3";
const SEED_PROMPT = "original prompt";
const SEED_SKILL = "original skill";

/**
 * 用产品表结构在独立目录写入可重开验证的两类资产。
 * @throws SQLite 初始化或持久化失败时抛出。
 */
function seedDatabase(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  const database = new DatabaseAdapter(path.join(directory, DATABASE_NAME));
  try {
    database.exec("BEGIN");
    database.exec(SCHEMA);
    database
      .prepare(
        "INSERT INTO prompts(id,title,user_prompt,created_at,updated_at) VALUES ('p','test',?,1,1)",
      )
      .run(SEED_PROMPT);
    database
      .prepare(
        "INSERT INTO skills(id,name,content,created_at,updated_at) VALUES ('s','test',?,1,1)",
      )
      .run(SEED_SKILL);
    database.exec("COMMIT");
  } finally {
    database.close();
  }
}

/**
 * 只读重开，避免查询时创建一个同名空库掩盖丢失。
 * @throws 数据库不可读或内容与原始资产不一致时抛出。
 */
function assertAssets(directory: string): void {
  const database = new DatabaseAdapter(path.join(directory, DATABASE_NAME), {
    readOnly: true,
  });
  try {
    expect(database.prepare("SELECT user_prompt FROM prompts").all()).toEqual([
      { user_prompt: SEED_PROMPT },
    ]);
    expect(database.prepare("SELECT content FROM skills").all()).toEqual([
      { content: SEED_SKILL },
    ]);
  } finally {
    database.close();
  }
}

describe("Windows upgrade data selection", () => {
  let root: string;
  let appData: string;
  let defaultRoot: string;
  let install: string;
  let historical: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-upgrade-tree-"));
    appData = path.join(root, "AppData");
    defaultRoot = path.join(appData, "PromptHub");
    install = path.join(root, "PromptHub");
    historical = path.join(install, "data");
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.stubEnv("APPDATA", appData);
    vi.stubEnv("XDG_CONFIG_HOME", appData);
    expect(os.homedir()).toBe(root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, {
      force: true,
      recursive: true,
    });
  });

  /**
   * 仅把 Windows 可执行文件目录映射到宿主临时盘，选库和文件检查走实际实现。
   * @throws 启动选库失败时透传。
   */
  function select(checkWritable = isPathWritable): string {
    return resolveInitialUserDataPath(
      {
        appDataPath: appData,
        defaultUserDataPath: defaultRoot,
        exePath: path.join(install, "PromptHub.exe"),
        isPackaged: true,
        platform: "win32",
      },
      {
        parkedPathExists: (name) =>
          fs.existsSync(name.replaceAll("\\", path.sep)),
        getInstallScopedDataPath: () => historical,
        isPathWritable: checkWritable,
      },
    );
  }

  it.each([".", "data"])(
    "keeps %s database over empty default logs",
    (layout) => {
      seedDatabase(path.join(historical, layout));
      fs.mkdirSync(path.join(defaultRoot, "logs"), { recursive: true });
      expect(select()).toBe(historical);
      assertAssets(path.join(select(), layout));
      expect(fs.readdirSync(defaultRoot)).toEqual(["logs"]);
    },
  );

  it("keeps a valid explicit root ahead of both databases", () => {
    const external = path.join(root, "external");
    seedDatabase(external);
    seedDatabase(defaultRoot);
    seedDatabase(historical);
    writeConfiguredDataPath(appData, external);
    expect(select()).toBe(external);
  });

  it("does not let a pointer to the logs-only default hide a database", () => {
    fs.mkdirSync(path.join(defaultRoot, "logs"), { recursive: true });
    writeConfiguredDataPath(appData, defaultRoot);
    seedDatabase(historical);
    expect(select()).toBe(historical);
    expect(getDataPathStatus(appData, historical).needsRestart).toBe(false);
  });

  it("stops before choosing a stale install database when the pointer names a linked default", () => {
    const actual = path.join(root, "actual");
    seedDatabase(actual);
    seedDatabase(historical);
    fs.mkdirSync(appData);
    fs.symlinkSync(actual, defaultRoot, "junction");
    writeConfiguredDataPath(appData, defaultRoot);

    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
    expect(readConfiguredDataPath(appData)).toBe(defaultRoot);
    assertAssets(actual);
    assertAssets(historical);
  });

  it("preserves an explicitly selected IndexedDB migration source", () => {
    fs.mkdirSync(path.join(defaultRoot, "IndexedDB"), { recursive: true });
    writeConfiguredDataPath(appData, defaultRoot);
    seedDatabase(historical);
    expect(select()).toBe(defaultRoot);
    assertAssets(historical);
  });

  it("stops if the historical database cannot be written", () => {
    seedDatabase(historical);
    expect(() => select(() => false)).toThrow("DATA_ROOT_UNAVAILABLE");
    expect(fs.existsSync(defaultRoot)).toBe(false);
    assertAssets(historical);
  });

  it("refuses a file or a junction as an explicit data root", () => {
    seedDatabase(defaultRoot);
    const pointer = path.join(root, "invalid");
    writeConfiguredDataPath(appData, pointer);
    fs.writeFileSync(pointer, "unrelated");
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
    fs.unlinkSync(pointer);
    fs.symlinkSync(root, pointer, "junction");
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
  });

  it("keeps the real default database when both databases exist", () => {
    seedDatabase(defaultRoot);
    seedDatabase(historical);
    expect(select()).toBe(defaultRoot);
    assertAssets(historical);
  });

  it("does not downgrade to an older copy when the preferred file needs recovery", () => {
    const data = path.join(defaultRoot, "data");
    fs.mkdirSync(data, { recursive: true });
    const damaged = path.join(data, DATABASE_NAME);
    fs.writeFileSync(damaged, "damaged database");
    seedDatabase(historical);
    expect(select()).toBe(defaultRoot);
    expect(fs.readFileSync(damaged, "utf8")).toBe("damaged database");
    assertAssets(historical);
  });

  it("does not recreate or rewrite a missing configured volume", () => {
    const unavailable = path.join(root, "offline");
    writeConfiguredDataPath(appData, unavailable);
    seedDatabase(historical);
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
    seedDatabase(defaultRoot);
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
    assertAssets(historical);
    assertAssets(defaultRoot);
    expect(readConfiguredDataPath(appData)).toBe(unavailable);
    expect(fs.existsSync(unavailable)).toBe(false);
    expect(getDataPathStatus(appData, defaultRoot).needsRestart).toBe(false);
    fs.mkdirSync(unavailable);
    expect(getDataPathStatus(appData, defaultRoot).needsRestart).toBe(true);
    expect(
      getDataPathStatus(appData, unavailable.toUpperCase(), "win32")
        .needsRestart,
    ).toBe(false);
  });

  it.each(["Local Storage", "config", "backups", "logs"])(
    "blocks an offline pointer despite %s",
    (marker) => {
      const missing = path.join(root, "offline");
      writeConfiguredDataPath(appData, missing);
      fs.mkdirSync(path.join(defaultRoot, marker));
      expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
      expect(readConfiguredDataPath(appData)).toBe(missing);
      expect(fs.existsSync(missing)).toBe(false);
      expect(fs.existsSync(path.join(defaultRoot, "data"))).toBe(false);
    },
  );

  it("blocks a read-only explicit root without opening a stale database", () => {
    const external = path.join(root, "volume");
    seedDatabase(external);
    seedDatabase(defaultRoot);
    writeConfiguredDataPath(appData, external);
    expect(() => select(() => false)).toThrow("DATA_ROOT_UNAVAILABLE");
    expect(readConfiguredDataPath(appData)).toBe(external);
    assertAssets(external);
  });

  it.each(["not json", "{}", "null", '{"dataPath":"relative"}'])(
    "rejects an invalid pointer %s",
    (content) => {
      seedDatabase(defaultRoot);
      const file = path.join(defaultRoot, "data-path.json");
      fs.writeFileSync(file, content);
      expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    },
  );

  it("distinguishes missing configuration from a non-readable pointer", () => {
    expect(readConfiguredDataPath(appData)).toBeNull();
    fs.mkdirSync(path.join(defaultRoot, "data-path.json"), { recursive: true });
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
  });

  it.each(["EBUSY", "EACCES"])(
    "blocks startup when reading the pointer fails with %s",
    (code) => {
      seedDatabase(defaultRoot);
      const external = path.join(root, "external");
      writeConfiguredDataPath(appData, external);
      const failure = vi
        .spyOn(fs, "readFileSync")
        .mockImplementationOnce(() => {
          throw Object.assign(new Error(code), { code });
        });
      try {
        expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
        expect(failure).toHaveBeenCalledWith(
          path.join(defaultRoot, "data-path.json"),
          "utf8",
        );
      } finally {
        failure.mockRestore();
      }
      expect(readConfiguredDataPath(appData)).toBe(external);
      assertAssets(defaultRoot);
    },
  );

  it("checks actual Windows create permission and cleans up the probe", () => {
    fs.mkdirSync(defaultRoot, { recursive: true });
    expect(isPathWritable(defaultRoot, "win32")).toBe(true);
    expect(fs.readdirSync(defaultRoot)).toEqual([]);
    const original = fs.openSync;
    const spy = vi
      .spyOn(fs, "openSync")
      .mockImplementation((file, flags, mode) => {
        if (flags === "wx") {
          throw Object.assign(new Error("Access denied"), { code: "EACCES" });
        }
        return original(file, flags, mode);
      });
    try {
      expect(isPathWritable(defaultRoot, "win32")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("compares Windows roots case-insensitively and checks the correct sibling", () => {
    expect(
      isSamePlatformPath("D:/Apps/PromptHub/", "d:\\apps\\prompthub", "win32"),
    ).toBe(true);
    expect(isSamePlatformPath("fixture/a", "fixture/A", "darwin")).toBe(false);
    assertUpgradeDataRestored(
      "D:/Apps/PromptHub/PromptHub.exe",
      "win32",
      true,
      (file) => {
        expect(file).toBe("D:\\Apps\\PromptHub.prompthub-upgrade-data");
        return false;
      },
    );
    fs.mkdirSync(path.join(defaultRoot, "logs"), { recursive: true });
    seedDatabase(historical);
    writeConfiguredDataPath(appData, defaultRoot.toUpperCase());
    expect(select()).toBe(historical);
    expect(getDataPathStatus(appData, historical, "win32").needsRestart).toBe(
      false,
    );
  });

  it("stops instead of creating a new library when the only volume is missing", () => {
    writeConfiguredDataPath(appData, path.join(root, "offline"));
    expect(select).toThrow("DATA_ROOT_UNAVAILABLE");
    expect(fs.readdirSync(defaultRoot)).toEqual(["data-path.json"]);
  });

  it("does not replace a fresh default by install logs", () => {
    fs.mkdirSync(path.join(historical, "logs"), { recursive: true });
    expect(select()).toBe(defaultRoot);
    expect(fs.existsSync(defaultRoot)).toBe(false);
  });

  it("preserves the database and managed snapshot across an install tree replacement", async () => {
    const databaseRoot = path.join(historical, "data");
    seedDatabase(databaseRoot);
    const snapshot = await createUpgradeDataSnapshot(historical, {
      fromVersion: FROM_VERSION,
      toVersion: TO_VERSION,
    });
    const parked = install + ".prompthub-upgrade-data";
    // 模拟同卷目录改名及旧卸载器移除安装树，NSIS 本身须在 Windows 验收。
    fs.renameSync(historical, parked);
    expect(select).toThrow("UPGRADE_DATA_PENDING");
    fs.rmSync(install, { recursive: true });
    assertAssets(path.join(parked, "data"));
    fs.mkdirSync(install);
    fs.renameSync(parked, historical);
    fs.mkdirSync(path.join(defaultRoot, "logs"), { recursive: true });
    expect(select()).toBe(historical);
    assertAssets(databaseRoot);
    const backups = await listUpgradeBackups(select());
    expect(backups.map((entry) => entry.backupId)).toEqual([snapshot.backupId]);
    assertAssets(path.join(snapshot.backupPath, "data"));
  });
});
