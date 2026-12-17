import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  CommunityShareCatalogKind,
  CommunityShareImportedSourceRecord,
  CommunityShareLocalRecord,
} from "@prompthub/shared/types";
import { getSecretsDir } from "../runtime-paths";
import {
  assertCommunityShareStoreWritable,
  CommunityShareLocalStoreError,
  withAsyncCommunityShareAssetLock,
  withSyncCommunityShareStoreLock,
} from "./store-lock";

const COMMUNITY_SHARES_FILENAME = "community-shares.json";
const STORE_SCHEMA_VERSION = 1;

interface StoredAuthoredShareRecord extends CommunityShareLocalRecord {
  token: string;
}

interface CommunityShareStoreFile {
  schemaVersion: 1;
  deviceId?: string;
  authored: StoredAuthoredShareRecord[];
  imported: CommunityShareImportedSourceRecord[];
}

/** 创建本地私有分享存储器的选项。 */
export interface CommunityShareLocalStoreOptions {
  secretsDir?: string;
}

/**
 * 本地 `0600` 社区分享私密存储接口。
 * 位于 `<userData>/secrets/community-shares.json`，天然被工作区快照与公开导出排除；
 * 面向渲染进程的查询方法强制剥离明文管理 Token。
 */
export interface CommunityShareLocalStore {
  getFilePath: () => string;
  assertWritable?: () => void;
  withAssetLock?: <T>(
    kind: CommunityShareCatalogKind,
    assetId: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  getOrCreateDeviceHash: () => string;
  listPublicRecords: () => CommunityShareLocalRecord[];
  getPublicRecordByShareId: (shareId: string) => CommunityShareLocalRecord | null;
  getPublicRecordByAsset: (
    kind: CommunityShareCatalogKind,
    assetId: string,
  ) => CommunityShareLocalRecord | null;
  getManagementToken: (shareId: string) => string | null;
  getManagementAuthContext: (
    shareId: string,
  ) => { token: string; serviceOrigin?: string } | null;
  upsertAuthoredRecord: (
    record: CommunityShareLocalRecord,
    token: string,
  ) => CommunityShareLocalRecord;
  updateAuthoredRecord: (
    shareId: string,
    patch: Partial<CommunityShareLocalRecord>,
  ) => CommunityShareLocalRecord | null;
  removeAuthoredRecord: (shareId: string) => boolean;
  listImportedSources: () => CommunityShareImportedSourceRecord[];
  findImportedSource: (
    kind: CommunityShareCatalogKind,
    shareId: string,
  ) => CommunityShareImportedSourceRecord | null;
  upsertImportedSource: (
    record: CommunityShareImportedSourceRecord,
  ) => CommunityShareImportedSourceRecord;
}

/**
 * 剥离单条存储记录中的明文管理 Token，返回可安全透传到渲染层的公开副本。
 *
 * @param entry - 磁盘上的完整记录（含 `token`）
 * @returns 不含 `token` 的 `CommunityShareLocalRecord`
 * @throws {Error} 本函数不主动抛出异常
 */
function stripManagementToken(
  entry: StoredAuthoredShareRecord,
): CommunityShareLocalRecord {
  const { token: _discarded, ...publicRecord } = entry;
  return { ...publicRecord };
}

/**
 * 构造空的持久化结构。
 *
 * @returns 空存储文件对象
 * @throws {Error} 本函数不主动抛出异常
 */
function emptyStoreFile(): CommunityShareStoreFile {
  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    authored: [],
    imported: [],
  };
}

/**
 * 读取并校验磁盘上的 `community-shares.json`。
 *
 * @param filePath - 目标文件绝对路径
 * @returns 结构化存储内容
 * @throws {Error} 当文件存在但 JSON 结构损坏或无法解析时抛出明确异常
 */
function readStoreFile(filePath: string): CommunityShareStoreFile {
  if (!fs.existsSync(filePath)) {
    return emptyStoreFile();
  }
  const raw = fs.readFileSync(filePath, "utf8");
  if (raw.trim().length === 0) {
    return emptyStoreFile();
  }
  const parsed = JSON.parse(raw) as Partial<CommunityShareStoreFile>;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray(parsed.authored) ||
    !Array.isArray(parsed.imported)
  ) {
    throw new Error(`Invalid community-shares store format at ${filePath}`);
  }
  let deviceId: string | undefined;
  if (typeof parsed.deviceId === "string") {
    deviceId = parsed.deviceId;
  }

  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    deviceId,
    authored: parsed.authored as StoredAuthoredShareRecord[],
    imported: parsed.imported as CommunityShareImportedSourceRecord[],
  };
}

/**
 * 以原子临时文件与 POSIX `0600` 权限落盘 `community-shares.json`，防止并发损坏与同机权限泄露。
 *
 * @param filePath - 目标文件绝对路径
 * @param data - 完整存储对象
 * @throws {Error} 当目录创建、写入或权限设置失败时抛出异常
 */
function writeStoreFileAtomically(
  filePath: string,
  data: CommunityShareStoreFile,
): void {
  const dir = path.dirname(filePath);
  const tempPath = `${filePath}.tmp-${crypto.randomUUID()}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    fs.renameSync(tempPath, filePath);
    if (process.platform !== "win32") {
      fs.chmodSync(filePath, 0o600);
    }
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.rmSync(tempPath, { force: true });
      }
    } catch {
      // Ignore best-effort temp cleanup error after write failure.
    }
    if (error instanceof CommunityShareLocalStoreError) {
      throw error;
    }
    throw new CommunityShareLocalStoreError(
      `写入本地分享台账失败 (${filePath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * 创建本地私有社区分享存储实例（默认位于 `<userData>/secrets/community-shares.json`）。
 *
 * @param options - 可选自定义密钥目录（供单元测试隔离）
 * @returns `CommunityShareLocalStore` 实例
 * @throws {Error} 本函数不主动抛出异常
 */
export function createCommunityShareLocalStore(
  options: CommunityShareLocalStoreOptions = {},
): CommunityShareLocalStore {
  const resolveSecretsDir = (): string => {
    const baseDir = options.secretsDir ?? getSecretsDir();
    return path.resolve(baseDir);
  };
  const resolveFilePath = (): string => {
    return path.join(resolveSecretsDir(), COMMUNITY_SHARES_FILENAME);
  };

  return {
    getFilePath: () => resolveFilePath(),

    assertWritable: () => {
      assertCommunityShareStoreWritable(resolveSecretsDir(), resolveFilePath());
    },

    withAssetLock: <T>(
      kind: CommunityShareCatalogKind,
      assetId: string,
      fn: () => Promise<T>,
    ): Promise<T> => {
      return withAsyncCommunityShareAssetLock(
        resolveSecretsDir(),
        kind,
        assetId,
        fn,
      );
    },

    getOrCreateDeviceHash: () => {
      const filePath = resolveFilePath();
      const fastStore = readStoreFile(filePath);
      if (
        typeof fastStore.deviceId === "string" &&
        fastStore.deviceId.trim().length >= 16
      ) {
        return crypto
          .createHash("sha256")
          .update(`community-device:${fastStore.deviceId.trim()}`)
          .digest("hex");
      }
      const deviceId = withSyncCommunityShareStoreLock(resolveSecretsDir(), () => {
        const lockedStore = readStoreFile(filePath);
        if (
          typeof lockedStore.deviceId === "string" &&
          lockedStore.deviceId.trim().length >= 16
        ) {
          return lockedStore.deviceId.trim();
        }
        const generated = crypto.randomUUID();
        lockedStore.deviceId = generated;
        writeStoreFileAtomically(filePath, lockedStore);
        return generated;
      });
      return crypto
        .createHash("sha256")
        .update(`community-device:${deviceId}`)
        .digest("hex");
    },

    listPublicRecords: () => {
      const store = readStoreFile(resolveFilePath());
      return store.authored.map(stripManagementToken);
    },

    getPublicRecordByShareId: (shareId: string) => {
      const store = readStoreFile(resolveFilePath());
      const found = store.authored.find((item) => item.shareId === shareId);
      if (found === undefined) {
        return null;
      }
      return stripManagementToken(found);
    },

    getPublicRecordByAsset: (kind: CommunityShareCatalogKind, assetId: string) => {
      const store = readStoreFile(resolveFilePath());
      const found = store.authored.find(
        (item) => item.kind === kind && item.assetId === assetId,
      );
      if (found === undefined) {
        return null;
      }
      return stripManagementToken(found);
    },

    getManagementToken: (shareId: string) => {
      const store = readStoreFile(resolveFilePath());
      const found = store.authored.find((item) => item.shareId === shareId);
      if (found === undefined || found.token.trim().length === 0) {
        return null;
      }
      return found.token;
    },

    getManagementAuthContext: (shareId: string) => {
      const store = readStoreFile(resolveFilePath());
      const found = store.authored.find((item) => item.shareId === shareId);
      if (found === undefined || found.token.trim().length === 0) {
        return null;
      }
      let serviceOrigin = found.serviceOrigin;
      if (serviceOrigin === undefined && typeof found.shareUrl === "string") {
        try {
          serviceOrigin = new URL(found.shareUrl).origin;
        } catch {
          serviceOrigin = undefined;
        }
      }
      return {
        token: found.token,
        serviceOrigin,
      };
    },

    upsertAuthoredRecord: (
      record: CommunityShareLocalRecord,
      token: string,
    ) => {
      if (token.trim().length === 0) {
        throw new Error("Management token must be a non-empty string");
      }
      const filePath = resolveFilePath();
      const { hasPendingChanges: _transientPending, ...persistedRecord } = record;
      const storedEntry: StoredAuthoredShareRecord = {
        ...persistedRecord,
        token: token.trim(),
      };
      return withSyncCommunityShareStoreLock(resolveSecretsDir(), () => {
        const store = readStoreFile(filePath);
        const existingIndex = store.authored.findIndex(
          (item) => item.shareId === record.shareId,
        );
        if (existingIndex >= 0) {
          store.authored[existingIndex] = storedEntry;
        } else {
          store.authored.push(storedEntry);
        }
        writeStoreFileAtomically(filePath, store);
        return stripManagementToken(storedEntry);
      });
    },

    updateAuthoredRecord: (
      shareId: string,
      patch: Partial<CommunityShareLocalRecord>,
    ) => {
      const filePath = resolveFilePath();
      const { hasPendingChanges: _transientPending, ...persistedPatch } = patch;
      return withSyncCommunityShareStoreLock(resolveSecretsDir(), () => {
        const store = readStoreFile(filePath);
        const existingIndex = store.authored.findIndex(
          (item) => item.shareId === shareId,
        );
        if (existingIndex < 0) {
          return null;
        }
        const current = store.authored[existingIndex];
        const next: StoredAuthoredShareRecord = {
          ...current,
          ...persistedPatch,
          shareId: current.shareId,
          token: current.token,
        };
        store.authored[existingIndex] = next;
        writeStoreFileAtomically(filePath, store);
        return stripManagementToken(next);
      });
    },

    removeAuthoredRecord: (shareId: string) => {
      const filePath = resolveFilePath();
      return withSyncCommunityShareStoreLock(resolveSecretsDir(), () => {
        const store = readStoreFile(filePath);
        const before = store.authored.length;
        store.authored = store.authored.filter((item) => item.shareId !== shareId);
        if (store.authored.length === before) {
          return false;
        }
        writeStoreFileAtomically(filePath, store);
        return true;
      });
    },

    listImportedSources: () => {
      const store = readStoreFile(resolveFilePath());
      return store.imported.map((item) => ({ ...item }));
    },

    findImportedSource: (kind: CommunityShareCatalogKind, shareId: string) => {
      const store = readStoreFile(resolveFilePath());
      const found = store.imported.find(
        (item) => item.kind === kind && item.shareId === shareId,
      );
      if (found === undefined) {
        return null;
      }
      return { ...found };
    },

    upsertImportedSource: (record: CommunityShareImportedSourceRecord) => {
      const filePath = resolveFilePath();
      const copy = { ...record };
      return withSyncCommunityShareStoreLock(resolveSecretsDir(), () => {
        const store = readStoreFile(filePath);
        const index = store.imported.findIndex(
          (item) => item.kind === record.kind && item.shareId === record.shareId,
        );
        if (index >= 0) {
          store.imported[index] = copy;
        } else {
          store.imported.push(copy);
        }
        writeStoreFileAtomically(filePath, store);
        return copy;
      });
    },
  };
}
