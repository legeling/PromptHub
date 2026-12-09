import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  closeDatabase,
  CURRENT_DATABASE_SCHEMA_VERSION,
  DatabaseAdapter,
  initDatabase,
  PromptDB,
} from "@prompthub/db";
import { acquireDatabaseClientLease } from "@prompthub/db/database-client-lock";
import { afterEach, describe, expect, it } from "vitest";

import {
  readCanonicalStorageAuthority,
  writeCanonicalStorageAuthority,
} from "../src/canonical-storage-authority";
import {
  diagnoseCrossDeviceMigration,
  repairCrossDeviceMigration,
} from "../src/cross-device-migration";
import type { DeviceMasterKeyStore } from "../src/device-keyring";
import {
  resolveRuntimeStorageContext,
  writeRuntimeLayoutState,
} from "../src/runtime-storage-context";
import { CoreSettingsStore } from "../src/settings-store";
import { SettingsCredentialError } from "../src/settings-vault";

const FIXED_TEST_DATE = new Date("2026-12-09T16:45:00.000Z");
const EXPECTED_BACKUP_NAME = "vault.enc.unreadable-20261209T164500Z.bak";
const SAMPLE_CONSISTENCY_ID = "a".repeat(64);
const SAMPLE_IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const SECRET_AI_KEY = "sk-source-ai-key-fixture-1111";
const SECRET_PROVIDER_KEY = "sk-provider-key-fixture-2222";
const SECRET_MODEL_KEY = "sk-model-key-fixture-3333";
const SECRET_GITHUB_TOKEN = "fixture-github-token-444455556666";
const SECRET_WEBDAV_PASS = "webdav-secret-fixture-7777";
const SECRET_S3_KEY = "s3-secret-fixture-8888";
const SECRET_PROXY_PASS = "proxy-secret-fixture-9999";
const SECRET_SYNC_PASS = "sync-secret-fixture-0000";

/**
 * 构造内存隔离的主密钥存储（模拟不同设备的 OS 钥匙串）。
 *
 * @returns 内存实现的 `DeviceMasterKeyStore`
 * @throws {Error} 本函数不主动抛出异常
 */
function createMemoryKeyStore(): DeviceMasterKeyStore {
  const keys = new Map<string, Buffer>();
  return {
    read(keyId) {
      const existing = keys.get(keyId);
      if (!existing) {
        return null;
      }
      return Buffer.from(existing);
    },
    write(keyId, key) {
      keys.set(keyId, Buffer.from(key));
    },
  };
}

/**
 * 在源设备路径下构造包含 Prompt、版本历史、媒体文件、Skill 与布局/权威标记的完整工作区。
 *
 * @param roots - 用于 afterEach 统一清理的临时目录集合
 * @param options - 可选控制是否写入权威标记与设置凭据
 * @returns 源根目录、主密钥存储与样本数据摘要
 * @throws {Error} 当夹具创建失败时抛出异常
 */
function createSourceMachineFixture(
  roots: string[],
  options: {
    withAuthority?: boolean;
    withSecrets?: boolean;
  } = {},
): {
  parentDir: string;
  sourceRoot: string;
  sourceKeyStore: DeviceMasterKeyStore;
} {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-cross-device-"));
  roots.push(parentDir);

  const sourceRoot = path.join(parentDir, "machine-a");
  fs.mkdirSync(path.join(sourceRoot, "data", "assets", "images"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(sourceRoot, "data", "skills", "writer", "files"), {
    recursive: true,
  });

  writeRuntimeLayoutState(sourceRoot);
  if (options.withAuthority === true) {
    writeCanonicalStorageAuthority(sourceRoot, {
      consistencyId: SAMPLE_CONSISTENCY_ID,
      operationId: "op-origin-authority",
      now: FIXED_TEST_DATE,
    });
  }

  const dbPath = path.join(sourceRoot, "data", "prompthub.db");
  const db = initDatabase(dbPath);
  const promptDb = new PromptDB(db);
  promptDb.insertPromptDirect({
    id: "prompt-keep-1",
    title: "跨机迁移必保留提示词",
    userPrompt: "Keep every prompt and image intact",
    variables: [],
    tags: ["migration"],
    images: ["hero.png"],
    videos: [],
    isFavorite: true,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 7,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  promptDb.insertVersionDirect({
    id: "prompt-keep-1-v1",
    promptId: "prompt-keep-1",
    version: 1,
    userPrompt: "Keep every prompt and image intact",
    variables: [],
    createdAt: "2026-12-09T00:00:00.000Z",
  });

  const sourceKeyStore = createMemoryKeyStore();
  if (options.withSecrets === true) {
    const settingsStore = new CoreSettingsStore({
      database: db,
      rootPath: sourceRoot,
      masterKeyStore: sourceKeyStore,
    });
    settingsStore.replaceRendererSettings({
      themeMode: "dark",
      language: "zh-CN",
      aiApiKey: SECRET_AI_KEY,
      githubToken: SECRET_GITHUB_TOKEN,
      webdavPassword: SECRET_WEBDAV_PASS,
      s3SecretAccessKey: SECRET_S3_KEY,
      aiProviders: [
        {
          id: "openai-main",
          name: "OpenAI Main",
          baseUrl: "https://api.openai.com/v1",
          apiKey: SECRET_PROVIDER_KEY,
        },
      ],
      aiModels: [
        {
          id: "gpt-image-1",
          name: "GPT Image 1",
          providerId: "openai-main",
          apiKey: SECRET_MODEL_KEY,
        },
      ],
      networkProxy: {
        enabled: true,
        host: "127.0.0.1",
        port: 7890,
        username: "proxy-user",
        password: SECRET_PROXY_PASS,
      },
      sync: {
        provider: "webdav",
        username: "sync-user",
        password: SECRET_SYNC_PASS,
      },
    });
  }

  closeDatabase();
  fs.writeFileSync(
    path.join(sourceRoot, "data", "assets", "images", "hero.png"),
    SAMPLE_IMAGE_BYTES,
  );
  fs.writeFileSync(
    path.join(sourceRoot, "data", "skills", "writer", "files", "SKILL.md"),
    "# Writer Skill\n",
    "utf8",
  );

  return { parentDir, sourceRoot, sourceKeyStore };
}

/**
 * 将源目录完整复制到新路径以真实模拟用户手动拷贝 `%APPDATA%\PromptHub`。
 *
 * @param sourceRoot - 源机器目录
 * @param targetRoot - 新机器目标目录
 * @throws {Error} 复制失败时抛出异常
 */
function copyDirectoryToNewMachine(sourceRoot: string, targetRoot: string): void {
  fs.cpSync(sourceRoot, targetRoot, { recursive: true });
}

describe("cross-device directory migration diagnosis and repair (BACKLOG-20 Slice 2A)", () => {
  const roots: string[] = [];

  afterEach(() => {
    closeDatabase();
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("diagnoses and repairs standalone rootIdentity mismatches while preserving prompts, media, and consistencyId", () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: true,
      withSecrets: false,
    });
    const targetRoot = path.join(fixture.parentDir, "machine-b");
    copyDirectoryToNewMachine(fixture.sourceRoot, targetRoot);

    expect(() => resolveRuntimeStorageContext(targetRoot)).toThrow(
      /root identity mismatch/i,
    );
    expect(() => readCanonicalStorageAuthority(targetRoot)).toThrow(
      /root identity mismatch/i,
    );

    const layoutBefore = fs.readFileSync(
      path.join(targetRoot, "data", ".layout-state.json"),
      "utf8",
    );
    const authorityBefore = fs.readFileSync(
      path.join(targetRoot, "data", ".authority-state.json"),
      "utf8",
    );

    // 默认诊断严格只读，绝不静默改写任何文件。
    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(diagnostic.detected).toBe(true);
    expect(diagnostic.canRepair).toBe(true);
    expect(diagnostic.summaryCode).toBe("REPAIRABLE_CROSS_DEVICE_MIGRATION");
    expect(diagnostic.issues).toEqual([
      "LAYOUT_ROOT_IDENTITY_MISMATCH",
      "AUTHORITY_ROOT_IDENTITY_MISMATCH",
    ]);
    expect(diagnostic.blockers).toEqual([]);
    expect(diagnostic.danglingReferenceCount).toBe(0);
    expect(diagnostic.databaseHealthy).toBe(true);
    expect(
      fs.readFileSync(path.join(targetRoot, "data", ".layout-state.json"), "utf8"),
    ).toBe(layoutBefore);
    expect(
      fs.readFileSync(
        path.join(targetRoot, "data", ".authority-state.json"),
        "utf8",
      ),
    ).toBe(authorityBefore);

    // 显式触发受控自愈
    const repaired = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(repaired.success).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(repaired.needsRestart).toBe(true);
    expect(repaired.reboundLayoutState).toBe(true);
    expect(repaired.reboundAuthorityState).toBe(true);
    expect(repaired.vaultBackedUp).toBe(false);
    expect(repaired.clearedReferenceCount).toBe(0);
    expect(repaired.diagnosticAfter?.detected).toBe(false);
    expect(repaired.diagnosticAfter?.summaryCode).toBe("HEALTHY");

    // 修复后上下文与权威标记立即合法可读，且原 consistencyId 与业务数据 100% 完好
    const context = resolveRuntimeStorageContext(targetRoot);
    expect(context.localAuthority).toBe("canonical-files");
    const authority = readCanonicalStorageAuthority(targetRoot);
    expect(authority?.consistencyId).toBe(SAMPLE_CONSISTENCY_ID);

    const db = new DatabaseAdapter(path.join(targetRoot, "data", "prompthub.db"), {
      readOnly: true,
    });
    try {
      expect(new PromptDB(db).getById("prompt-keep-1")?.title).toBe(
        "跨机迁移必保留提示词",
      );
    } finally {
      db.close();
    }
    expect(
      fs.readFileSync(path.join(targetRoot, "data", "assets", "images", "hero.png")),
    ).toEqual(SAMPLE_IMAGE_BYTES);

    // 重复调用具备幂等性
    const secondRun = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(secondRun.success).toBe(true);
    expect(secondRun.repaired).toBe(false);
    expect(secondRun.errorCode).toBe("NOTHING_TO_REPAIR");
  });

  it("backs up unreadable cross-device vault.enc to .bak, clears dangling refs in transaction, and restores settings readability", () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: true,
      withSecrets: true,
    });
    const targetRoot = path.join(fixture.parentDir, "machine-b-new-user");
    copyDirectoryToNewMachine(fixture.sourceRoot, targetRoot);

    const originalVaultBytes = fs.readFileSync(
      path.join(targetRoot, "secrets", "vault.enc"),
    );
    const targetKeyStore = createMemoryKeyStore();

    // 模拟在无源机钥匙串的新设备上直接读取设置 -> 必然抛 SettingsCredentialError
    const dbBefore = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
    );
    try {
      const storeBefore = new CoreSettingsStore({
        database: dbBefore,
        rootPath: targetRoot,
        masterKeyStore: targetKeyStore,
      });
      expect(() => storeBefore.read()).toThrow(SettingsCredentialError);
    } finally {
      dbBefore.close();
    }

    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetKeyStore,
    });
    expect(diagnostic.detected).toBe(true);
    expect(diagnostic.canRepair).toBe(true);
    expect(diagnostic.issues).toEqual([
      "LAYOUT_ROOT_IDENTITY_MISMATCH",
      "AUTHORITY_ROOT_IDENTITY_MISMATCH",
      "VAULT_UNREADABLE",
      "DANGLING_SECRET_REFERENCES",
    ]);
    // 4 扁平凭据 + 1 provider apiKeyRef + 1 model apiKeyRef + 2 networkProxy refs + 2 sync refs = 10
    expect(diagnostic.danglingReferenceCount).toBe(10);
    expect(diagnostic.credentialCategoriesToReenter).toEqual([
      "ai_provider_keys",
      "github_token",
      "network_proxy",
      "s3_sync",
      "sync_connection",
      "webdav_sync",
    ]);
    // 严格脱敏：诊断结果不得包含任何凭据明文或本机绝对路径
    const serializedDiagnostic = JSON.stringify(diagnostic);
    expect(serializedDiagnostic).not.toContain(targetRoot);
    expect(serializedDiagnostic).not.toContain(SECRET_AI_KEY);
    expect(serializedDiagnostic).not.toContain(SECRET_PROVIDER_KEY);
    expect(serializedDiagnostic).not.toContain(SECRET_GITHUB_TOKEN);

    const repaired = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetKeyStore,
      now: FIXED_TEST_DATE,
    });
    expect(repaired.success).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(repaired.vaultBackedUp).toBe(true);
    expect(repaired.vaultBackupFileName).toBe(EXPECTED_BACKUP_NAME);
    expect(repaired.clearedReferenceCount).toBe(10);
    expect(repaired.reboundLayoutState).toBe(true);
    expect(repaired.reboundAuthorityState).toBe(true);
    expect(repaired.diagnosticAfter?.detected).toBe(false);

    // 旧 vault.enc 完整保留在同目录 .bak 备份中
    const backupFilePath = path.join(
      targetRoot,
      "secrets",
      EXPECTED_BACKUP_NAME,
    );
    expect(fs.readFileSync(backupFilePath)).toEqual(originalVaultBytes);

    // 修复后在新设备上正常打开 CoreSettingsStore，保留全部非密钥设置与业务结构，且可重新写入新 API Key
    const dbAfter = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
    );
    try {
      const storeAfter = new CoreSettingsStore({
        database: dbAfter,
        rootPath: targetRoot,
        masterKeyStore: targetKeyStore,
      });
      const settings = storeAfter.read();
      expect(settings.themeMode).toBe("dark");
      expect(settings.language).toBe("zh-CN");
      expect(settings.aiApiKey).toBeUndefined();
      expect(settings.githubToken).toBeUndefined();
      expect(settings.aiProviders).toEqual([
        {
          id: "openai-main",
          name: "OpenAI Main",
          baseUrl: "https://api.openai.com/v1",
        },
      ]);
      expect(settings.aiModels).toEqual([
        {
          id: "gpt-image-1",
          name: "GPT Image 1",
          providerId: "openai-main",
        },
      ]);
      expect(settings.networkProxy).toEqual({
        enabled: true,
        host: "127.0.0.1",
        port: 7890,
      });
      expect(settings.sync).toEqual({ provider: "webdav" });

      // 新机器上重新填写新 API Key 可正常加解密持久化
      storeAfter.patchSettings({ aiApiKey: "sk-new-machine-key-5555" });
      expect(storeAfter.read().aiApiKey).toBe("sk-new-machine-key-5555");

      // Prompt、版本与媒体 100% 完好
      const promptDb = new PromptDB(dbAfter);
      expect(promptDb.getById("prompt-keep-1")?.title).toBe(
        "跨机迁移必保留提示词",
      );
      expect(
        dbAfter.all(
          "SELECT id FROM prompt_versions WHERE prompt_id = ?",
          "prompt-keep-1",
        ),
      ).toHaveLength(1);
    } finally {
      dbAfter.close();
    }
    expect(
      fs.readFileSync(path.join(targetRoot, "data", "assets", "images", "hero.png")),
    ).toEqual(SAMPLE_IMAGE_BYTES);
    expect(
      fs.readFileSync(
        path.join(targetRoot, "data", "skills", "writer", "files", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# Writer Skill\n");
  });

  it("detects and clears dangling secret references after user manually deletes vault.enc", () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });

    // 用户手动删除 secrets/vault.enc，复现第 3 道启动卡死门槛
    fs.rmSync(path.join(fixture.sourceRoot, "secrets", "vault.enc"));

    const dbBefore = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
    );
    try {
      const storeBefore = new CoreSettingsStore({
        database: dbBefore,
        rootPath: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
      });
      expect(() => storeBefore.read()).toThrow(
        /Missing settings secret reference/,
      );
    } finally {
      dbBefore.close();
    }

    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: fixture.sourceRoot,
      masterKeyStore: fixture.sourceKeyStore,
    });
    expect(diagnostic.detected).toBe(true);
    expect(diagnostic.canRepair).toBe(true);
    expect(diagnostic.vaultPresent).toBe(false);
    expect(diagnostic.vaultReadable).toBe(true);
    expect(diagnostic.issues).toEqual(["DANGLING_SECRET_REFERENCES"]);
    expect(diagnostic.danglingReferenceCount).toBe(10);

    const repaired = repairCrossDeviceMigration({
      activeRoot: fixture.sourceRoot,
      masterKeyStore: fixture.sourceKeyStore,
      now: FIXED_TEST_DATE,
    });
    expect(repaired.success).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(repaired.vaultBackedUp).toBe(false);
    expect(repaired.clearedReferenceCount).toBe(10);

    const dbAfter = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
    );
    try {
      const storeAfter = new CoreSettingsStore({
        database: dbAfter,
        rootPath: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
      });
      expect(storeAfter.read().themeMode).toBe("dark");
    } finally {
      dbAfter.close();
    }
  });

  it("handles unreadable legacy v1 DPAPI/safeStorage vault.enc files cleanly", () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const vaultPath = path.join(fixture.sourceRoot, "secrets", "vault.enc");
    fs.writeFileSync(
      vaultPath,
      JSON.stringify({
        kind: "prompthub-device-secret-vault",
        version: 1,
        secrets: {
          "renderer:aiApiKey": Buffer.from("dpapi-encrypted-blob").toString("base64"),
        },
      }),
      "utf8",
    );

    const failingLegacyEncryption = {
      isEncryptionAvailable: () => true,
      decryptString: () => {
        throw new Error("DPAPI decryption failed on different machine");
      },
    };

    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: fixture.sourceRoot,
      masterKeyStore: createMemoryKeyStore(),
      legacyEncryption: failingLegacyEncryption,
    });
    expect(diagnostic.canRepair).toBe(true);
    expect(diagnostic.issues).toContain("VAULT_UNREADABLE");
    expect(diagnostic.issues).toContain("DANGLING_SECRET_REFERENCES");

    const repaired = repairCrossDeviceMigration({
      activeRoot: fixture.sourceRoot,
      masterKeyStore: createMemoryKeyStore(),
      legacyEncryption: failingLegacyEncryption,
      now: FIXED_TEST_DATE,
    });
    expect(repaired.success).toBe(true);
    expect(repaired.vaultBackedUp).toBe(true);
    expect(repaired.vaultBackupFileName).toBe(EXPECTED_BACKUP_NAME);
  });

  it("refuses repair when SQLite database is genuinely corrupt, uses a newer schema, has unsafe symlinks, or is actively locked", () => {
    // 1. 真正损坏的 SQLite 数据库：绝不误判为可自愈或篡改任何文件
    const corruptFixture = createSourceMachineFixture(roots, {
      withAuthority: true,
      withSecrets: true,
    });
    const corruptTarget = path.join(corruptFixture.parentDir, "corrupt-machine");
    copyDirectoryToNewMachine(corruptFixture.sourceRoot, corruptTarget);
    const corruptDbPath = path.join(corruptTarget, "data", "prompthub.db");
    const garbageBytes = crypto.randomBytes(8192);
    fs.writeFileSync(corruptDbPath, garbageBytes);
    const corruptVaultBefore = fs.readFileSync(
      path.join(corruptTarget, "secrets", "vault.enc"),
    );

    const corruptDiagnostic = diagnoseCrossDeviceMigration({
      activeRoot: corruptTarget,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(corruptDiagnostic.databaseHealthy).toBe(false);
    expect(corruptDiagnostic.canRepair).toBe(false);
    expect(corruptDiagnostic.blockers).toContain("DATABASE_CORRUPT");
    expect(corruptDiagnostic.summaryCode).toBe("BLOCKED_DATABASE_ERROR");

    const corruptRepair = repairCrossDeviceMigration({
      activeRoot: corruptTarget,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(corruptRepair.success).toBe(false);
    expect(corruptRepair.repaired).toBe(false);
    expect(corruptRepair.errorCode).toBe("DATABASE_CORRUPT");
    expect(fs.readFileSync(corruptDbPath)).toEqual(garbageBytes);
    expect(
      fs.readFileSync(path.join(corruptTarget, "secrets", "vault.enc")),
    ).toEqual(corruptVaultBefore);

    // 2. 不支持的未来数据库 schema 版本：绝不误修
    const futureFixture = createSourceMachineFixture(roots, {
      withAuthority: true,
      withSecrets: false,
    });
    const futureTarget = path.join(futureFixture.parentDir, "future-machine");
    copyDirectoryToNewMachine(futureFixture.sourceRoot, futureTarget);
    const futureDb = new DatabaseAdapter(
      path.join(futureTarget, "data", "prompthub.db"),
    );
    try {
      futureDb.pragma(`user_version = ${CURRENT_DATABASE_SCHEMA_VERSION + 1}`);
    } finally {
      futureDb.close();
    }

    const futureDiagnostic = diagnoseCrossDeviceMigration({
      activeRoot: futureTarget,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(futureDiagnostic.canRepair).toBe(false);
    expect(futureDiagnostic.blockers).toContain("DATABASE_NEWER_SCHEMA");

    const futureRepair = repairCrossDeviceMigration({
      activeRoot: futureTarget,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(futureRepair.success).toBe(false);
    expect(futureRepair.errorCode).toBe("DATABASE_NEWER_SCHEMA");

    // 3. 符号链接逃逸护栏：拒绝修复
    const symlinkFixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const decoyFile = path.join(symlinkFixture.parentDir, "outside.enc");
    fs.writeFileSync(decoyFile, "{}");
    const symlinkVault = path.join(
      symlinkFixture.sourceRoot,
      "secrets",
      "vault.enc",
    );
    fs.rmSync(symlinkVault);
    fs.symlinkSync(decoyFile, symlinkVault);

    const symlinkDiagnostic = diagnoseCrossDeviceMigration({
      activeRoot: symlinkFixture.sourceRoot,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(symlinkDiagnostic.canRepair).toBe(false);
    expect(symlinkDiagnostic.blockers).toContain("UNSAFE_STORAGE_PATH");

    // 4. 活跃客户端锁护栏：另一进程占用数据库时拒绝修复
    const busyFixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const busyTarget = path.join(busyFixture.parentDir, "busy-machine");
    copyDirectoryToNewMachine(busyFixture.sourceRoot, busyTarget);
    const busyDbPath = path.join(busyTarget, "data", "prompthub.db");
    const lease = acquireDatabaseClientLease(busyDbPath);
    try {
      const busyRepair = repairCrossDeviceMigration({
        activeRoot: busyTarget,
        masterKeyStore: createMemoryKeyStore(),
        now: FIXED_TEST_DATE,
      });
      expect(busyRepair.success).toBe(false);
      expect(busyRepair.errorCode).toBe("DATABASE_IN_USE");
    } finally {
      lease.release();
    }
  });
});
