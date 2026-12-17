import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CommunityShareCatalogKind } from "@prompthub/shared/types";

const LOCK_DIR_NAME = ".community-share-locks";
const STORE_LOCK_FILENAME = "community-shares.store.lock";
const LOCK_RECORD_VERSION = 1;
const MAX_LOCK_BYTES = 8 * 1024;
const DEFAULT_SYNC_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_ASYNC_LOCK_TIMEOUT_MS = 30_000;
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

/** 本地社区分享台账写入或锁操作异常时的远端回滚状态。 */
export type CommunityShareRollbackStatus =
  | "rolled_back"
  | "rollback_failed"
  | "not_applicable";

/** 本地社区分享台账异常的结构化上下文（严禁包含任何明文管理 Token）。 */
export interface CommunityShareLocalStoreErrorDetails {
  rollbackStatus?: CommunityShareRollbackStatus;
  remoteShareId?: string;
  remoteShareUrl?: string;
  remoteVersion?: number;
  cause?: unknown;
}

/**
 * 本地社区分享台账持久化或跨进程锁错误。
 * 与远端 HTTP 错误明确分离，便于 CLI 与桌面端向用户准确汇报本地存储故障与远端回滚结果。
 */
export class CommunityShareLocalStoreError extends Error {
  readonly code = "SHARE_LOCAL_STORE_ERROR";
  readonly rollbackStatus?: CommunityShareRollbackStatus;
  readonly remoteShareId?: string;
  readonly remoteShareUrl?: string;
  readonly remoteVersion?: number;

  constructor(
    message: string,
    details: CommunityShareLocalStoreErrorDetails = {},
  ) {
    super(message);
    this.name = "CommunityShareLocalStoreError";
    this.rollbackStatus = details.rollbackStatus;
    this.remoteShareId = details.remoteShareId;
    this.remoteShareUrl = details.remoteShareUrl;
    this.remoteVersion = details.remoteVersion;
    if (details.cause !== undefined) {
      this.cause = details.cause;
    }
  }
}

interface ShareLockRecord {
  version: typeof LOCK_RECORD_VERSION;
  scope: string;
  pid: number;
  hostname: string;
  leaseId: string;
  acquiredAt: string;
}

interface AcquiredLockHandle {
  readonly lockPath: string;
  readonly leaseId: string;
  readonly scope: string;
  tryRelease: () => boolean;
}

const inProcessActiveLocks = new Set<string>();
const retainedFailedLocks = new Map<string, AcquiredLockHandle>();

function sleepSyncMs(delayMs: number): void {
  Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, Math.max(1, Math.floor(delayMs)));
}

function sleepAsyncMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(1, Math.floor(delayMs)));
  });
}

function isErrnoCode(error: unknown, codes: string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && codes.includes(code);
}

function isProcessDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isErrnoCode(error, ["ESRCH"]);
  }
}

function inspectLockFile(
  lockPath: string,
): { record: ShareLockRecord; dev: number; ino: number } | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT"])) {
      return null;
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LOCK_BYTES) {
    return null;
  }
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ShareLockRecord>;
    if (
      parsed &&
      parsed.version === LOCK_RECORD_VERSION &&
      typeof parsed.scope === "string" &&
      typeof parsed.pid === "number" &&
      typeof parsed.hostname === "string" &&
      typeof parsed.leaseId === "string"
    ) {
      return {
        record: parsed as ShareLockRecord,
        dev: stat.dev,
        ino: stat.ino,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function ensureSafeDirectory(dirPath: string): void {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new CommunityShareLocalStoreError(
        `本地分享存储目录不安全（拒绝符号链接或非目录）: ${dirPath}`,
      );
    }
  } catch (error) {
    if (error instanceof CommunityShareLocalStoreError) {
      throw error;
    }
    throw new CommunityShareLocalStoreError(
      `本地分享存储目录不可访问或不可写 (${dirPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function mountLockAtomically(
  lockPath: string,
  scope: string,
  leaseId: string,
): boolean {
  const lockDir = path.dirname(lockPath);
  const tempPath = path.join(
    lockDir,
    `.tmp-${path.basename(lockPath)}-${process.pid}-${leaseId}`,
  );
  const payload: ShareLockRecord = {
    version: LOCK_RECORD_VERSION,
    scope,
    pid: process.pid,
    hostname: os.hostname(),
    leaseId,
    acquiredAt: new Date().toISOString(),
  };
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    try {
      fs.linkSync(tempPath, lockPath);
      return true;
    } catch (linkError) {
      if (isErrnoCode(linkError, ["EEXIST"])) {
        return false;
      }
      throw linkError;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Ignore best-effort temp cleanup failure.
    }
  }
}

function tryReclaimDeadLock(lockPath: string, scope: string): boolean {
  const inspected = inspectLockFile(lockPath);
  if (inspected === null) {
    return false;
  }
  if (
    inspected.record.hostname !== os.hostname() ||
    !isProcessDead(inspected.record.pid)
  ) {
    return false;
  }
  const gatePath = path.join(
    path.dirname(lockPath),
    `.reclaim-${inspected.record.leaseId}.lock`,
  );
  const gateLeaseId = crypto.randomUUID();
  let gateMounted = false;
  try {
    gateMounted = mountLockAtomically(gatePath, `${scope}:reclaim`, gateLeaseId);
    if (!gateMounted) {
      return false;
    }
    const rechecked = inspectLockFile(lockPath);
    if (
      rechecked !== null &&
      rechecked.record.leaseId === inspected.record.leaseId &&
      rechecked.dev === inspected.dev &&
      rechecked.ino === inspected.ino
    ) {
      fs.rmSync(lockPath, { force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (gateMounted) {
      try {
        const currentGate = inspectLockFile(gatePath);
        if (currentGate?.record.leaseId === gateLeaseId) {
          fs.rmSync(gatePath, { force: true });
        }
      } catch {
        // Ignore best-effort reclaim gate cleanup failure.
      }
    }
  }
}

function drainRetainedFailedLocks(): void {
  for (const [key, handle] of [...retainedFailedLocks.entries()]) {
    if (handle.tryRelease()) {
      retainedFailedLocks.delete(key);
    }
  }
}

function createLockHandle(
  lockPath: string,
  scope: string,
  leaseId: string,
): AcquiredLockHandle {
  let released = false;
  const handle: AcquiredLockHandle = {
    lockPath,
    leaseId,
    scope,
    tryRelease: () => {
      if (released) {
        return true;
      }
      try {
        const inspected = inspectLockFile(lockPath);
        if (inspected === null || inspected.record.leaseId === leaseId) {
          fs.rmSync(lockPath, { force: true });
        }
        released = true;
        inProcessActiveLocks.delete(lockPath);
        retainedFailedLocks.delete(`${lockPath}\u0000${leaseId}`);
        return true;
      } catch {
        retainedFailedLocks.set(`${lockPath}\u0000${leaseId}`, handle);
        return false;
      }
    },
  };
  return handle;
}

function tryAcquireOnce(
  lockPath: string,
  scope: string,
): AcquiredLockHandle | null {
  drainRetainedFailedLocks();
  if (inProcessActiveLocks.has(lockPath)) {
    return null;
  }
  const leaseId = crypto.randomUUID();
  let mounted: boolean;
  try {
    mounted = mountLockAtomically(lockPath, scope, leaseId);
  } catch (error) {
    throw new CommunityShareLocalStoreError(
      `无法创建本地分享锁文件 (${lockPath}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (mounted) {
    inProcessActiveLocks.add(lockPath);
    return createLockHandle(lockPath, scope, leaseId);
  }
  if (tryReclaimDeadLock(lockPath, scope)) {
    try {
      if (mountLockAtomically(lockPath, scope, leaseId)) {
        inProcessActiveLocks.add(lockPath);
        return createLockHandle(lockPath, scope, leaseId);
      }
    } catch (error) {
      throw new CommunityShareLocalStoreError(
        `无法创建本地分享锁文件 (${lockPath}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return null;
}

/**
 * 校验本地分享台账目录及台账文件当前真实可写，避免在只读目录上先完成远端公开投稿后再因落盘失败遗留孤立条目。
 *
 * @param secretsDir - `secrets` 目录绝对路径
 * @param storeFilePath - `community-shares.json` 绝对路径
 * @throws {CommunityShareLocalStoreError} 当目录或文件不可写、或命中符号链接时抛出异常
 */
export function assertCommunityShareStoreWritable(
  secretsDir: string,
  storeFilePath: string,
): void {
  const resolvedSecretsDir = path.resolve(secretsDir);
  ensureSafeDirectory(resolvedSecretsDir);

  if (fs.existsSync(storeFilePath)) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(storeFilePath);
    } catch (error) {
      throw new CommunityShareLocalStoreError(
        `无法访问本地分享台账 (${storeFilePath}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CommunityShareLocalStoreError(
        `本地分享台账路径不安全（拒绝符号链接或非普通文件）: ${storeFilePath}`,
      );
    }
    try {
      fs.accessSync(storeFilePath, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      throw new CommunityShareLocalStoreError(
        `本地分享台账不可读写 (${storeFilePath}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  const probePath = path.join(
    resolvedSecretsDir,
    `.community-shares-write-probe-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(probePath, "1", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.rmSync(probePath, { force: true });
  } catch (error) {
    try {
      if (fs.existsSync(probePath)) {
        fs.rmSync(probePath, { force: true });
      }
    } catch {
      // Ignore cleanup failure after write probe error.
    }
    throw new CommunityShareLocalStoreError(
      `本地分享台账目录不可写 (${resolvedSecretsDir}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/**
 * 在跨进程互斥锁保护下同步执行 `community-shares.json` 的读取-修改-原子写回，防止并发进程互相覆盖台账记录。
 *
 * @param secretsDir - `secrets` 目录绝对路径
 * @param fn - 在锁内执行的同步回调
 * @param timeoutMs - 获取锁超时毫秒数
 * @returns 回调返回值
 * @throws {CommunityShareLocalStoreError} 当锁目录不可写或等待超时时抛出异常
 */
export function withSyncCommunityShareStoreLock<T>(
  secretsDir: string,
  fn: () => T,
  timeoutMs = DEFAULT_SYNC_LOCK_TIMEOUT_MS,
): T {
  const lockDir = path.join(path.resolve(secretsDir), LOCK_DIR_NAME);
  ensureSafeDirectory(lockDir);
  const lockPath = path.join(lockDir, STORE_LOCK_FILENAME);
  const deadline = Date.now() + timeoutMs;

  let handle: AcquiredLockHandle | null = null;
  let attempt = 0;
  while (handle === null) {
    handle = tryAcquireOnce(lockPath, "store");
    if (handle !== null) {
      break;
    }
    if (Date.now() >= deadline) {
      throw new CommunityShareLocalStoreError(
        `等待本地分享台账写锁超时（${timeoutMs}ms），请确认无其他 PromptHub 进程卡死后重试`,
      );
    }
    attempt += 1;
    sleepSyncMs(Math.min(50, 8 + attempt * 4 + (attempt % 5)));
  }

  try {
    return fn();
  } finally {
    handle.tryRelease();
  }
}

/**
 * 为指定资产 `(kind, assetId)` 获取跨进程异步发布互斥锁，防止同一资产被多个进程并发重复公开或并发更新冲突。
 *
 * @param secretsDir - `secrets` 目录绝对路径
 * @param kind - 社区分享资产类别
 * @param assetId - 本地资产标识
 * @param fn - 在资产互斥锁保护下执行的异步回调
 * @param timeoutMs - 获取锁超时毫秒数
 * @returns 回调返回值
 * @throws {CommunityShareLocalStoreError} 当锁目录不可写或等待超时时抛出异常
 */
export async function withAsyncCommunityShareAssetLock<T>(
  secretsDir: string,
  kind: CommunityShareCatalogKind,
  assetId: string,
  fn: () => Promise<T>,
  timeoutMs = DEFAULT_ASYNC_LOCK_TIMEOUT_MS,
): Promise<T> {
  const lockDir = path.join(path.resolve(secretsDir), LOCK_DIR_NAME);
  ensureSafeDirectory(lockDir);
  const digest = crypto
    .createHash("sha256")
    .update(`${kind}\u0000${assetId}`)
    .digest("hex")
    .slice(0, 32);
  const lockPath = path.join(lockDir, `asset-${digest}.lock`);
  const scope = `asset:${kind}:${digest}`;
  const deadline = Date.now() + timeoutMs;

  let handle: AcquiredLockHandle | null = null;
  let attempt = 0;
  while (handle === null) {
    handle = tryAcquireOnce(lockPath, scope);
    if (handle !== null) {
      break;
    }
    if (Date.now() >= deadline) {
      throw new CommunityShareLocalStoreError(
        `同一资产的分享操作正在由另一进程执行，等待互斥锁超时（${timeoutMs}ms），请稍后重试`,
      );
    }
    attempt += 1;
    await sleepAsyncMs(Math.min(80, 15 + attempt * 5 + (attempt % 7)));
  }

  try {
    return await fn();
  } finally {
    handle.tryRelease();
  }
}
