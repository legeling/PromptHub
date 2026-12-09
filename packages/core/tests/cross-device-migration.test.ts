import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AgentProviderProfileDB,
  closeDatabase,
  CURRENT_DATABASE_SCHEMA_VERSION,
  DatabaseAdapter,
  initDatabase,
  McpDB,
  PromptDB,
} from "@prompthub/db";
import { acquireDatabaseClientLease } from "@prompthub/db/database-client-lock";
import { afterEach, describe, expect, it } from "vitest";

import { AgentProviderProfileService } from "../src/agent-management/agent-provider-profile-service";
import { createAgentSecretStore } from "../src/agent-management/agent-secret-store";
import {
  readCanonicalStorageAuthority,
  writeCanonicalStorageAuthority,
} from "../src/canonical-storage-authority";
import {
  diagnoseCrossDeviceMigration,
  repairCrossDeviceMigration,
} from "../src/cross-device-migration";
import type { DeviceMasterKeyStore } from "../src/device-keyring";
import { encryptMcpSecret } from "../src/mcp-credentials";
import {
  computeMcpSemanticDigest,
  extractMcpSecrets,
  MCP_SERVER_VERSION_RESOURCE_KIND,
} from "../src/mcp-resource-schema";
import {
  readMcpHistoricalDocument,
  readMcpSqliteLibrary,
} from "../src/mcp-storage";
import {
  LEGACY_LAYOUT_EPOCH,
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

    // 4. 活跃客户端锁护栏：诊断即返回 DATABASE_IN_USE 且修复拒绝执行
    const busyFixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const busyTarget = path.join(busyFixture.parentDir, "busy-machine");
    copyDirectoryToNewMachine(busyFixture.sourceRoot, busyTarget);
    const busyDbPath = path.join(busyTarget, "data", "prompthub.db");
    const lease = acquireDatabaseClientLease(busyDbPath);
    try {
      const busyDiagnostic = diagnoseCrossDeviceMigration({
        activeRoot: busyTarget,
        masterKeyStore: createMemoryKeyStore(),
      });
      expect(busyDiagnostic.canRepair).toBe(false);
      expect(busyDiagnostic.blockers).toContain("DATABASE_IN_USE");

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

  it("rolls back SQLite, vault.enc, agent-secrets.json, and both marker files byte-for-byte when final authority rebind fails", async () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: true,
      withSecrets: true,
    });
    const sourceEncryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc-a:${value}`, "utf8"),
      decryptString: (value: Buffer) => {
        const text = value.toString("utf8");
        if (!text.startsWith("enc-a:")) {
          throw new Error("wrong machine key");
        }
        return text.slice("enc-a:".length);
      },
    };
    const agentSecretsStore = createAgentSecretStore({
      userDataPath: fixture.sourceRoot,
      encryption: sourceEncryption,
    });
    await agentSecretsStore.write("agent-provider:profile-atomic", "secret-atomic-1");

    const dbSource = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
    );
    try {
      new AgentProviderProfileDB(dbSource).createProfileWithMappings(
        {
          platformId: "claude",
          name: "Atomic Profile",
          providerKind: "anthropic-compatible",
          protocol: "messages",
          endpoint: "https://api.example.invalid",
          config: {},
          secretRef: "agent-provider:profile-atomic",
          source: "manual",
        },
        [],
      );
    } finally {
      dbSource.close();
    }

    const targetRoot = path.join(fixture.parentDir, "machine-b-rollback");
    copyDirectoryToNewMachine(fixture.sourceRoot, targetRoot);

    const targetEncryption = {
      isEncryptionAvailable: () => true,
      decryptString: () => {
        throw new Error("cannot decrypt on machine B");
      },
    };

    const vaultBefore = fs.readFileSync(
      path.join(targetRoot, "secrets", "vault.enc"),
    );
    const agentBefore = fs.readFileSync(
      path.join(targetRoot, "agent-secrets.json"),
    );
    const layoutBefore = fs.readFileSync(
      path.join(targetRoot, "data", ".layout-state.json"),
    );
    const authorityBefore = fs.readFileSync(
      path.join(targetRoot, "data", ".authority-state.json"),
    );

    const failed = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: createMemoryKeyStore(),
      mcpMasterKeyStore: createMemoryKeyStore(),
      legacyEncryption: targetEncryption,
      now: FIXED_TEST_DATE,
      injectFailure: (stage) => {
        if (stage === "authority-rebind") {
          throw new Error("Simulated final authority write failure");
        }
      },
    });
    expect(failed.success).toBe(false);
    expect(failed.repaired).toBe(false);
    expect(failed.errorCode).toBe("REPAIR_FAILED");

    // 全部磁盘文件逐字节还原，且零 .bak 残留
    expect(fs.readFileSync(path.join(targetRoot, "secrets", "vault.enc"))).toEqual(
      vaultBefore,
    );
    expect(fs.readFileSync(path.join(targetRoot, "agent-secrets.json"))).toEqual(
      agentBefore,
    );
    expect(
      fs.readFileSync(path.join(targetRoot, "data", ".layout-state.json")),
    ).toEqual(layoutBefore);
    expect(
      fs.readFileSync(path.join(targetRoot, "data", ".authority-state.json")),
    ).toEqual(authorityBefore);
    expect(
      fs
        .readdirSync(path.join(targetRoot, "secrets"))
        .filter((name) => name.endsWith(".bak")),
    ).toEqual([]);
    expect(
      fs.readdirSync(targetRoot).filter((name) => name.endsWith(".bak")),
    ).toEqual([]);

    // SQLite 事务完整 ROLLBACK，settings 与 agent_provider_profiles 引用 100% 保持原样
    const dbCheck = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      const aiKeyRow = dbCheck.get(
        "SELECT value FROM settings WHERE key = 'aiApiKey'",
      ) as { value?: string } | null;
      expect(aiKeyRow?.value).toContain("secretRef");
      const profileRow = dbCheck.get(
        "SELECT secret_ref FROM agent_provider_profiles WHERE name = 'Atomic Profile'",
      ) as { secret_ref?: string | null } | null;
      expect(profileRow?.secret_ref).toBe("agent-provider:profile-atomic");
    } finally {
      dbCheck.close();
    }
  });

  it("blocks repair with ENCRYPTION_UNAVAILABLE or UNSUPPORTED_VAULT_VERSION without touching vault.enc or settings", () => {
    // 1. 本机钥匙串临时拒绝访问 -> ENCRYPTION_UNAVAILABLE blocker，严禁清空用户设置
    const lockedFixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const lockedVaultBefore = fs.readFileSync(
      path.join(lockedFixture.sourceRoot, "secrets", "vault.enc"),
    );
    const lockedKeyStore: DeviceMasterKeyStore = {
      read: () => {
        throw new Error("Keychain is locked by OS");
      },
      write: () => {
        throw new Error("Keychain is locked by OS");
      },
    };

    const lockedDiag = diagnoseCrossDeviceMigration({
      activeRoot: lockedFixture.sourceRoot,
      masterKeyStore: lockedKeyStore,
    });
    expect(lockedDiag.canRepair).toBe(false);
    expect(lockedDiag.blockers).toContain("ENCRYPTION_UNAVAILABLE");

    const lockedRepair = repairCrossDeviceMigration({
      activeRoot: lockedFixture.sourceRoot,
      masterKeyStore: lockedKeyStore,
      now: FIXED_TEST_DATE,
    });
    expect(lockedRepair.success).toBe(false);
    expect(lockedRepair.errorCode).toBe("ENCRYPTION_UNAVAILABLE");
    expect(
      fs.readFileSync(path.join(lockedFixture.sourceRoot, "secrets", "vault.enc")),
    ).toEqual(lockedVaultBefore);

    // 2. 更高版本 vault.enc (version: 99) -> UNSUPPORTED_VAULT_VERSION blocker，绝不降级覆盖
    const futureVaultFixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const futureVaultPath = path.join(
      futureVaultFixture.sourceRoot,
      "secrets",
      "vault.enc",
    );
    const futureVaultPayload = Buffer.from(
      JSON.stringify({
        kind: "prompthub-device-secret-vault",
        version: 99,
        keyId: "settings:future-device",
        payload: { iv: "AA==", authTag: "AA==", ciphertext: "AA==" },
      }),
      "utf8",
    );
    fs.writeFileSync(futureVaultPath, futureVaultPayload);

    const futureVaultDiag = diagnoseCrossDeviceMigration({
      activeRoot: futureVaultFixture.sourceRoot,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(futureVaultDiag.canRepair).toBe(false);
    expect(futureVaultDiag.blockers).toContain("UNSUPPORTED_VAULT_VERSION");

    const futureVaultRepair = repairCrossDeviceMigration({
      activeRoot: futureVaultFixture.sourceRoot,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(futureVaultRepair.success).toBe(false);
    expect(futureVaultRepair.errorCode).toBe("UNSUPPORTED_VAULT_VERSION");
    expect(fs.readFileSync(futureVaultPath)).toEqual(futureVaultPayload);
  });

  it("repairs MCP SQLite encrypted credentials and Agent agent-secrets.json end-to-end and unblocks Agent credential replace/clear", async () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const sourceMcpKeyStore = createMemoryKeyStore();
    const sourceEncryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`src:${value}`, "utf8"),
      decryptString: (value: Buffer) => {
        const raw = value.toString("utf8");
        if (!raw.startsWith("src:")) {
          throw new Error("cross-machine decrypt fail");
        }
        return raw.slice("src:".length);
      },
    };
    const targetEncryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`dst:${value}`, "utf8"),
      decryptString: (value: Buffer) => {
        const raw = value.toString("utf8");
        if (!raw.startsWith("dst:")) {
          throw new Error("cross-machine decrypt fail");
        }
        return raw.slice("dst:".length);
      },
    };

    // 1. 写入源机两版 MCP 加密凭据（含真实磁盘历史版本文件 000001.json 与 000002.json）与 Agent Provider 凭据
    const dbSource = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
    );
    let agentProfileId = "";
    try {
      const mcpDb = new McpDB(dbSource);
      mcpDb.putState({
        formatVersion: 1,
        deviceId: "device-source-a",
        keyId: "mcp:device-source-a",
        adoptedAt: "2026-12-09T00:00:00.000Z",
      });
      const mcpVersionsDir = path.join(
        fixture.sourceRoot,
        "data",
        "mcp",
        "mcp-server-1",
        "versions",
      );
      fs.mkdirSync(mcpVersionsDir, { recursive: true });

      const rawMcpV1 = {
        id: "mcp-server-1",
        name: "github-mcp",
        displayName: "GitHub MCP",
        transport: "stdio" as const,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github@1.0.0"],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: "source-mcp-secret-token-v1",
        },
        enabled: true,
        isFavorite: false,
        source: { type: "manual" as const },
        createdAt: 1733700000000,
        updatedAt: 1733700000000,
      };
      const rawMcpV2 = {
        ...rawMcpV1,
        args: ["-y", "@modelcontextprotocol/server-github@2.0.0"],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: "source-mcp-secret-token-v2",
        },
        updatedAt: 1733700060000,
      };
      const extractedV1 = extractMcpSecrets(rawMcpV1, 1);
      const extractedV2 = extractMcpSecrets(rawMcpV2, 2);
      const digestV1 = computeMcpSemanticDigest(
        extractedV1.server,
        extractedV1.references,
      );
      const digestV2 = computeMcpSemanticDigest(
        extractedV2.server,
        extractedV2.references,
      );
      const contentV1 = `${JSON.stringify(
        {
          kind: MCP_SERVER_VERSION_RESOURCE_KIND,
          schemaVersion: 1,
          version: 1,
          semanticDigest: digestV1,
          createdAt: "2026-12-09T00:00:00.000Z",
          note: "v1 initial",
          server: extractedV1.server,
          secretReferences: extractedV1.references,
        },
        null,
        2,
      )}\n`;
      const contentV2 = `${JSON.stringify(
        {
          kind: MCP_SERVER_VERSION_RESOURCE_KIND,
          schemaVersion: 1,
          version: 2,
          semanticDigest: digestV2,
          createdAt: "2026-12-09T00:01:00.000Z",
          note: "v2 upgraded",
          server: extractedV2.server,
          secretReferences: extractedV2.references,
        },
        null,
        2,
      )}\n`;
      fs.writeFileSync(path.join(mcpVersionsDir, "000001.json"), contentV1, "utf8");
      fs.writeFileSync(path.join(mcpVersionsDir, "000002.json"), contentV2, "utf8");
      const shaV1 = crypto.createHash("sha256").update(contentV1).digest("hex");
      const shaV2 = crypto.createHash("sha256").update(contentV2).digest("hex");

      mcpDb.transaction(() => {
        mcpDb.putServer({
          server: extractedV2.server,
          currentVersion: 2,
          maxVersion: 2,
        });
        for (const secret of [...extractedV1.secrets, ...extractedV2.secrets]) {
          mcpDb.putSecret(
            encryptMcpSecret(
              {
                ref: secret.ref,
                serverId: "mcp-server-1",
                keyId: "mcp:device-source-a",
              },
              secret.value,
              sourceMcpKeyStore,
              true,
            ),
          );
        }
        mcpDb.putVersion({
          serverId: "mcp-server-1",
          version: 1,
          createdAt: "2026-12-09T00:00:00.000Z",
          note: "v1 initial",
          semanticDigest: digestV1,
          contentSha256: shaV1,
          contentPath: "mcp-server-1/versions/000001.json",
          secretReferences: extractedV1.references,
        });
        mcpDb.putVersion({
          serverId: "mcp-server-1",
          version: 2,
          createdAt: "2026-12-09T00:01:00.000Z",
          note: "v2 upgraded",
          semanticDigest: digestV2,
          contentSha256: shaV2,
          contentPath: "mcp-server-1/versions/000002.json",
          secretReferences: extractedV2.references,
        });
      });

      const createdProfile = new AgentProviderProfileDB(
        dbSource,
      ).createProfileWithMappings(
        {
          platformId: "claude",
          name: "Cross-Machine Claude",
          providerKind: "anthropic-compatible",
          protocol: "messages",
          endpoint: "https://api.example.invalid",
          config: {},
          secretRef: "agent-provider:profile-cross",
          source: "manual",
        },
        [],
      );
      agentProfileId = createdProfile.id;
    } finally {
      dbSource.close();
    }

    const sourceAgentSecrets = createAgentSecretStore({
      userDataPath: fixture.sourceRoot,
      encryption: sourceEncryption,
    });
    await sourceAgentSecrets.write(
      "agent-provider:profile-cross",
      "source-agent-api-key",
    );

    // 2. 复制到新设备目录
    const targetRoot = path.join(fixture.parentDir, "machine-b-mcp-agent");
    copyDirectoryToNewMachine(fixture.sourceRoot, targetRoot);
    const targetSettingsKeys = createMemoryKeyStore();
    const targetMcpKeys = createMemoryKeyStore();
    const originalAgentSecretsBytes = fs.readFileSync(
      path.join(targetRoot, "agent-secrets.json"),
    );

    // 未修复前：MCP 读取必然因跨机缺主密钥报错；同时验证 AgentProviderProfileService 本身不会因旧密文不可解而死锁
    const dbCheckDeadlock = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
    );
    try {
      expect(() =>
        readMcpSqliteLibrary(
          { database: dbCheckDeadlock, masterKeyStore: targetMcpKeys },
          false,
        ),
      ).toThrow();
    } finally {
      dbCheckDeadlock.close();
    }

    // 3. 诊断命中 MCP_SECRETS_UNREADABLE 与 AGENT_SECRETS_UNREADABLE
    const diagnostic = diagnoseCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
    });
    expect(diagnostic.canRepair).toBe(true);
    expect(diagnostic.issues).toContain("MCP_SECRETS_UNREADABLE");
    expect(diagnostic.issues).toContain("AGENT_SECRETS_UNREADABLE");
    expect(diagnostic.credentialCategoriesToReenter).toContain("mcp_secrets");
    expect(diagnostic.credentialCategoriesToReenter).toContain(
      "agent_provider_keys",
    );

    // 3.5 注入后续阶段失败，验证 MCP 磁盘历史版本文件与 SQLite 元数据 100% 原子回滚
    const mcpHistoryRoot = path.join(targetRoot, "data", "mcp");
    const v1FilePath = path.join(mcpHistoryRoot, "mcp-server-1", "versions", "000001.json");
    const v2FilePath = path.join(mcpHistoryRoot, "mcp-server-1", "versions", "000002.json");
    const v1BytesBefore = fs.readFileSync(v1FilePath);
    const v2BytesBefore = fs.readFileSync(v2FilePath);

    const rolledBack = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
      now: FIXED_TEST_DATE,
      injectFailure: (stage) => {
        if (stage === "layout-rebind") {
          throw new Error("Simulated layout failure after MCP history sync");
        }
      },
    });
    expect(rolledBack.success).toBe(false);
    expect(rolledBack.errorCode).toBe("REPAIR_FAILED");
    expect(fs.readFileSync(v1FilePath)).toEqual(v1BytesBefore);
    expect(fs.readFileSync(v2FilePath)).toEqual(v2BytesBefore);

    // 3.6 漏拷 v1 历史文件：只读诊断直接阻断 MCP_HISTORY_INCOMPLETE，修复拒绝提交且 v1/v2 摘要与磁盘零改动
    const dbDigestBefore = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    const originalV1Digest = (
      dbDigestBefore.get(
        "SELECT semantic_digest FROM mcp_versions WHERE server_id = ? AND version = 1",
        "mcp-server-1",
      ) as { semantic_digest: string }
    ).semantic_digest;
    dbDigestBefore.close();

    fs.rmSync(v1FilePath);
    const missingV1Diag = diagnoseCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
    });
    expect(missingV1Diag.canRepair).toBe(false);
    expect(missingV1Diag.blockers).toContain("MCP_HISTORY_INCOMPLETE");
    expect(missingV1Diag.summaryCode).toBe("BLOCKED_STORAGE_ERROR");

    const missingV1Repair = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
      now: FIXED_TEST_DATE,
    });
    expect(missingV1Repair.success).toBe(false);
    expect(missingV1Repair.repaired).toBe(false);
    expect(missingV1Repair.errorCode).toBe("MCP_HISTORY_INCOMPLETE");
    expect(fs.readFileSync(v2FilePath)).toEqual(v2BytesBefore);

    // 补回原 v1 历史文件后恢复可修，同时验证若修复中途第 2 个历史文件消失（TOCTOU）亦严格 fail-closed 并完整回滚
    fs.writeFileSync(v1FilePath, v1BytesBefore);
    let syncStepCount = 0;
    const midFlightMissingRepair = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
      now: FIXED_TEST_DATE,
      injectFailure: (stage) => {
        if (stage === "mcp-history-sync") {
          syncStepCount += 1;
          if (syncStepCount === 2) {
            fs.rmSync(v2FilePath);
          }
        }
      },
    });
    expect(midFlightMissingRepair.success).toBe(false);
    expect(midFlightMissingRepair.repaired).toBe(false);
    expect(midFlightMissingRepair.errorCode).toBe("REPAIR_FAILED");
    expect(fs.readFileSync(v1FilePath)).toEqual(v1BytesBefore);

    const dbAfterRollback = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      const rolledBackV1 = dbAfterRollback.get(
        "SELECT semantic_digest FROM mcp_versions WHERE server_id = ? AND version = 1",
        "mcp-server-1",
      ) as { semantic_digest: string };
      expect(rolledBackV1.semantic_digest).toBe(originalV1Digest);
    } finally {
      dbAfterRollback.close();
    }
    fs.writeFileSync(v2FilePath, v2BytesBefore);

    // 4. 一键受控自愈
    const repaired = repairCrossDeviceMigration({
      activeRoot: targetRoot,
      masterKeyStore: targetSettingsKeys,
      mcpMasterKeyStore: targetMcpKeys,
      legacyEncryption: targetEncryption,
      now: FIXED_TEST_DATE,
    });
    expect(repaired.success).toBe(true);
    expect(repaired.repaired).toBe(true);
    expect(repaired.clearedMcpSecretCount).toBe(2);
    expect(repaired.clearedAgentSecretCount).toBe(1);
    expect(repaired.agentSecretsBackedUp).toBe(true);
    expect(repaired.agentSecretsBackupFileName).toBe(
      "agent-secrets.json.unreadable-20261209T164500Z.bak",
    );
    expect(repaired.diagnosticAfter?.detected).toBe(false);
    expect(repaired.diagnosticAfter?.summaryCode).toBe("HEALTHY");

    // 原 agent-secrets.json 完整备份在 .bak 文件中
    expect(
      fs.readFileSync(
        path.join(
          targetRoot,
          "agent-secrets.json.unreadable-20261209T164500Z.bak",
        ),
      ),
    ).toEqual(originalAgentSecretsBytes);

    // 5. 修复后实证：MCP 实际配置 100% 可读且保留全部非密钥结构；Agent Provider 可直接重填和清除新凭据
    const dbAfter = new DatabaseAdapter(
      path.join(targetRoot, "data", "prompthub.db"),
    );
    try {
      const mcpLibrary = readMcpSqliteLibrary(
        { database: dbAfter, masterKeyStore: targetMcpKeys },
        false,
      );
      expect(mcpLibrary.servers).toHaveLength(1);
      expect(mcpLibrary.servers[0]?.name).toBe("github-mcp");
      expect(mcpLibrary.servers[0]?.command).toBe("npx");
      expect(mcpLibrary.servers[0]?.args).toEqual([
        "-y",
        "@modelcontextprotocol/server-github@2.0.0",
      ]);
      expect(mcpLibrary.servers[0]?.env).toBeUndefined();

      // 走真实 mcp-history-files.ts 校验链路读取 v1 与 v2 历史版本：SHA-256 与 semanticDigest 100% 一致
      const mcpDbAfter = new McpDB(dbAfter);
      const v1MetaAfter = mcpDbAfter.version("mcp-server-1", 1);
      const v2MetaAfter = mcpDbAfter.version("mcp-server-1", 2);
      expect(v1MetaAfter).not.toBeNull();
      expect(v2MetaAfter).not.toBeNull();
      const v1DocAfter = readMcpHistoricalDocument(v1MetaAfter!, mcpHistoryRoot);
      const v2DocAfter = readMcpHistoricalDocument(v2MetaAfter!, mcpHistoryRoot);
      expect(v1DocAfter.server.args).toEqual([
        "-y",
        "@modelcontextprotocol/server-github@1.0.0",
      ]);
      expect(v1DocAfter.note).toBe("v1 initial");
      expect(v1DocAfter.secretReferences).toEqual({ env: {}, headers: {} });
      expect(v2DocAfter.server.args).toEqual([
        "-y",
        "@modelcontextprotocol/server-github@2.0.0",
      ]);
      expect(v2DocAfter.note).toBe("v2 upgraded");
      expect(v2DocAfter.secretReferences).toEqual({ env: {}, headers: {} });

      const profileDb = new AgentProviderProfileDB(dbAfter);
      const targetAgentSecrets = createAgentSecretStore({
        userDataPath: targetRoot,
        encryption: targetEncryption,
      });
      const profileService = new AgentProviderProfileService(
        profileDb,
        targetAgentSecrets,
      );
      const listed = await profileService.list();
      const targetProfile = listed.find((item) => item.id === agentProfileId);
      expect(targetProfile?.secretState).toBe("none");

      const replaced = await profileService.update({
        id: agentProfileId,
        expectedUpdatedAt: targetProfile!.updatedAt,
        profile: { name: "Cross-Machine Claude" },
        secretAction: "replace",
        secret: "sk-new-machine-agent-key",
      });
      expect(replaced.secretState).toBe("available");
      expect(
        await targetAgentSecrets.read(`agent-provider:${agentProfileId}`),
      ).toBe("sk-new-machine-agent-key");

      // 即使底层密文突然不可解密，replace/clear 也绝不因先读旧密文死锁
      fs.writeFileSync(
        path.join(targetRoot, "agent-secrets.json"),
        JSON.stringify({
          version: 1,
          secrets: {
            [`agent-provider:${agentProfileId}`]: Buffer.from(
              "src:unreadable-old-ciphertext",
              "utf8",
            ).toString("base64"),
          },
        }),
        "utf8",
      );
      const cleared = await profileService.update({
        id: agentProfileId,
        expectedUpdatedAt: replaced.updatedAt,
        profile: { name: "Cross-Machine Claude" },
        secretAction: "clear",
      });
      expect(cleared.secretState).toBe("none");
    } finally {
      dbAfter.close();
    }
  });

  it("supports epoch 0 root-level databases and converges broken settings schema into DATABASE_CORRUPT blocker", () => {
    // 1. epoch 0 根目录数据库（<activeRoot>/prompthub.db）不误报 DATABASE_MISSING
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-epoch0-"));
    roots.push(parentDir);
    const sourceEpoch0 = path.join(parentDir, "legacy-a");
    const targetEpoch0 = path.join(parentDir, "legacy-b");
    fs.mkdirSync(sourceEpoch0, { recursive: true });
    writeRuntimeLayoutState(sourceEpoch0, { layoutEpoch: LEGACY_LAYOUT_EPOCH });
    initDatabase(path.join(sourceEpoch0, "prompthub.db"));
    closeDatabase();
    copyDirectoryToNewMachine(sourceEpoch0, targetEpoch0);

    const epoch0Diag = diagnoseCrossDeviceMigration({
      activeRoot: targetEpoch0,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(epoch0Diag.databaseHealthy).toBe(true);
    expect(epoch0Diag.blockers).toEqual([]);
    expect(epoch0Diag.canRepair).toBe(true);
    expect(epoch0Diag.issues).toEqual(["LAYOUT_ROOT_IDENTITY_MISMATCH"]);

    const epoch0Repair = repairCrossDeviceMigration({
      activeRoot: targetEpoch0,
      masterKeyStore: createMemoryKeyStore(),
      now: FIXED_TEST_DATE,
    });
    expect(epoch0Repair.success).toBe(true);
    expect(epoch0Repair.reboundLayoutState).toBe(true);
    expect(resolveRuntimeStorageContext(targetEpoch0).layoutEpoch).toBe(
      LEGACY_LAYOUT_EPOCH,
    );

    // 2. settings 表缺列等 SQL schema 损坏：安全收敛为 DATABASE_CORRUPT blocker，不抛未捕获异常
    const brokenSchemaRoot = path.join(parentDir, "broken-schema");
    copyDirectoryToNewMachine(sourceEpoch0, brokenSchemaRoot);
    const brokenDb = new DatabaseAdapter(
      path.join(brokenSchemaRoot, "prompthub.db"),
    );
    try {
      brokenDb.exec("DROP TABLE settings; CREATE TABLE settings (broken_col INT);");
    } finally {
      brokenDb.close();
    }

    const brokenDiag = diagnoseCrossDeviceMigration({
      activeRoot: brokenSchemaRoot,
      masterKeyStore: createMemoryKeyStore(),
    });
    expect(brokenDiag.databaseHealthy).toBe(false);
    expect(brokenDiag.canRepair).toBe(false);
    expect(brokenDiag.blockers).toContain("DATABASE_CORRUPT");
  });

  it("blocks repair with SECRET_FILE_UNREADABLE on permission errors (chmod 000) without wiping valid settings or agent references", async () => {
    const fixture = createSourceMachineFixture(roots, {
      withAuthority: false,
      withSecrets: true,
    });
    const vaultPath = path.join(fixture.sourceRoot, "secrets", "vault.enc");
    const agentSecretsPath = path.join(fixture.sourceRoot, "agent-secrets.json");
    const mockEncryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`ok:${value}`, "utf8"),
      decryptString: (value: Buffer) => value.toString("utf8").slice("ok:".length),
    };
    await createAgentSecretStore({
      userDataPath: fixture.sourceRoot,
      encryption: mockEncryption,
    }).write("agent-provider:perm-profile", "agent-perm-secret");

    const dbSetup = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
    );
    try {
      new AgentProviderProfileDB(dbSetup).createProfileWithMappings(
        {
          platformId: "claude",
          name: "Perm Guard Profile",
          providerKind: "anthropic-compatible",
          protocol: "messages",
          endpoint: "https://api.example.invalid",
          config: {},
          secretRef: "agent-provider:perm-profile",
          source: "manual",
        },
        [],
      );
    } finally {
      dbSetup.close();
    }

    // 1. vault.enc 暂时无读权限 (chmod 000) -> SECRET_FILE_UNREADABLE 阻断，10 条有效设置零变动
    fs.chmodSync(vaultPath, 0o000);
    try {
      const vaultPermDiag = diagnoseCrossDeviceMigration({
        activeRoot: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
        legacyEncryption: mockEncryption,
      });
      expect(vaultPermDiag.canRepair).toBe(false);
      expect(vaultPermDiag.blockers).toContain("SECRET_FILE_UNREADABLE");
      expect(vaultPermDiag.issues).not.toContain("VAULT_UNREADABLE");

      const vaultPermRepair = repairCrossDeviceMigration({
        activeRoot: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
        legacyEncryption: mockEncryption,
        now: FIXED_TEST_DATE,
      });
      expect(vaultPermRepair.success).toBe(false);
      expect(vaultPermRepair.repaired).toBe(false);
      expect(vaultPermRepair.errorCode).toBe("SECRET_FILE_UNREADABLE");
    } finally {
      fs.chmodSync(vaultPath, 0o600);
    }

    // 2. agent-secrets.json 暂时无读权限 (chmod 000) -> SECRET_FILE_UNREADABLE 阻断
    fs.chmodSync(agentSecretsPath, 0o000);
    try {
      const agentPermDiag = diagnoseCrossDeviceMigration({
        activeRoot: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
        legacyEncryption: mockEncryption,
      });
      expect(agentPermDiag.canRepair).toBe(false);
      expect(agentPermDiag.blockers).toContain("SECRET_FILE_UNREADABLE");

      const agentPermRepair = repairCrossDeviceMigration({
        activeRoot: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
        legacyEncryption: mockEncryption,
        now: FIXED_TEST_DATE,
      });
      expect(agentPermRepair.success).toBe(false);
      expect(agentPermRepair.errorCode).toBe("SECRET_FILE_UNREADABLE");
    } finally {
      fs.chmodSync(agentSecretsPath, 0o600);
    }

    // 恢复权限后全部 10 条设置凭据与 Agent Provider 引用 100% 完好可读
    const dbVerify = new DatabaseAdapter(
      path.join(fixture.sourceRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      const restoredSettings = new CoreSettingsStore({
        database: dbVerify,
        rootPath: fixture.sourceRoot,
        masterKeyStore: fixture.sourceKeyStore,
      }).read();
      expect(restoredSettings.aiApiKey).toBe(SECRET_AI_KEY);
      expect(restoredSettings.githubToken).toBe(SECRET_GITHUB_TOKEN);
      expect(restoredSettings.webdavPassword).toBe(SECRET_WEBDAV_PASS);
      expect(restoredSettings.s3SecretAccessKey).toBe(SECRET_S3_KEY);
      const profileRow = dbVerify.get(
        "SELECT secret_ref FROM agent_provider_profiles WHERE name = 'Perm Guard Profile'",
      ) as { secret_ref?: string | null } | null;
      expect(profileRow?.secret_ref).toBe("agent-provider:perm-profile");
    } finally {
      dbVerify.close();
    }
  });
});
