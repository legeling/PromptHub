import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCK_KIND = "prompthub-canonical-entry-publication-lock";
const RECLAIM_GATE_KIND = "prompthub-canonical-entry-publication-reclaim";
const LOCK_VERSION = 1;
const MAX_LOCK_BYTES = 16 * 1024;
const MAX_RECLAIM_ATTEMPTS = 8;
const MAX_RECLAIM_DEPTH = 6;
const OPERATION_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const LEASE_ID_PATTERN = /^[a-f0-9-]{36}$/u;

export type PublicationProcessLiveness = "alive" | "dead" | "unknown";

export interface CanonicalPublicationLockRecord {
  kind: typeof LOCK_KIND;
  version: typeof LOCK_VERSION;
  operationKey: string;
  rootPath: string;
  pid: number;
  leaseId: string;
  hostname: string;
  acquiredAt: string;
}

export interface CanonicalPublicationLockReleaseResult {
  released: boolean;
  error?: unknown;
}

export interface CanonicalPublicationLock {
  readonly lockPath: string;
  readonly leaseId: string;
  release: () => void;
  tryRelease: () => CanonicalPublicationLockReleaseResult;
}

export interface AcquireCanonicalPublicationLockOptions {
  rootPath: string;
  operationKey: string;
  pid?: number;
  hostname?: string;
  probeProcessLiveness?: (pid: number) => PublicationProcessLiveness;
}

interface ReclaimGateRecord {
  kind: typeof RECLAIM_GATE_KIND;
  version: typeof LOCK_VERSION;
  operationKey: string;
  rootPath: string;
  staleLeaseId: string;
  pid: number;
  leaseId: string;
  hostname: string;
  acquiredAt: string;
}

type LeaseRecord = CanonicalPublicationLockRecord | ReclaimGateRecord;

interface InspectedLeaseFile {
  record: LeaseRecord;
  stat: fs.Stats;
}

interface RetainedOrphanTempFile {
  readonly filePath: string;
  readonly expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND;
  readonly rootPath: string;
  readonly operationKey: string;
  readonly leaseId: string;
  readonly expectedStaleLeaseId?: string;
}

const retainedFailedLeases = new Map<
  string,
  Map<string, CanonicalPublicationLock>
>();
const retainedOrphanTempFiles = new Map<
  string,
  Map<string, RetainedOrphanTempFile>
>();
const activeDrainScopes = new Set<string>();

function publicationScopeKey(rootPath: string, operationKey: string): string {
  return `${path.resolve(rootPath)}\u0000${operationKey}`;
}

function registerRetainedLease(
  scopeKey: string,
  lock: CanonicalPublicationLock,
): void {
  let bucket = retainedFailedLeases.get(scopeKey);
  if (!bucket) {
    bucket = new Map();
    retainedFailedLeases.set(scopeKey, bucket);
  }
  bucket.set(`${lock.lockPath}\u0000${lock.leaseId}`, lock);
}

function unregisterRetainedLease(
  scopeKey: string,
  lock: CanonicalPublicationLock,
): void {
  const bucket = retainedFailedLeases.get(scopeKey);
  if (!bucket) return;
  bucket.delete(`${lock.lockPath}\u0000${lock.leaseId}`);
  if (bucket.size === 0) {
    retainedFailedLeases.delete(scopeKey);
  }
}

function registerRetainedOrphanTemp(
  scopeKey: string,
  entry: RetainedOrphanTempFile,
): void {
  let bucket = retainedOrphanTempFiles.get(scopeKey);
  if (!bucket) {
    bucket = new Map();
    retainedOrphanTempFiles.set(scopeKey, bucket);
  }
  bucket.set(`${entry.filePath}\u0000${entry.leaseId}`, entry);
}

function unregisterRetainedOrphanTemp(
  scopeKey: string,
  entry: RetainedOrphanTempFile,
): void {
  const bucket = retainedOrphanTempFiles.get(scopeKey);
  if (!bucket) return;
  bucket.delete(`${entry.filePath}\u0000${entry.leaseId}`);
  if (bucket.size === 0) {
    retainedOrphanTempFiles.delete(scopeKey);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 校验发布操作键格式（仅允许小写字母、数字与连字符，长度 1-64）。
 *
 * @param value - 待校验的 `operationKey`
 * @throws {Error} 当格式不合法时抛出明确错误
 */
export function assertPublicationOperationKey(value: string): void {
  if (!OPERATION_KEY_PATTERN.test(value)) {
    throw new Error("Canonical entry publication operation key is invalid");
  }
}

/**
 * 校验候选路径归属于 `rootPath` 内且根目录及已存在祖先目录均为非软链目录。
 *
 * @param rootPath - 活动存储根目录
 * @param candidatePath - 待校验的目标路径
 * @returns 规范化绝对路径
 * @throws {Error} 当路径越界或命中符号链接/非目录祖先时抛出异常
 */
export function assertOwnedPublicationPath(
  rootPath: string,
  candidatePath: string,
): string {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Canonical entry publication path escapes its root");
  }
  const rootStats = fs.lstatSync(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error("Canonical entry publication root path is unsafe");
  }
  let cursor = root;
  for (const segment of relative.split(path.sep).slice(0, -1)) {
    cursor = path.join(cursor, segment);
    if (!fs.existsSync(cursor)) break;
    const stats = fs.lstatSync(cursor);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error("Canonical entry publication parent path is unsafe");
    }
  }
  return candidate;
}

/**
 * 将目录元数据刷新落盘（在 Windows 不支持目录 `fsync` 时安全兼容）。
 *
 * @param directoryPath - 目标目录路径
 * @throws {Error} 在 POSIX 上目录 `fsync` 失败时向上抛出原始错误
 */
export function flushPublicationDirectory(directoryPath: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(directoryPath, "r");
    fs.fsyncSync(descriptor);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows does not expose directory handles through Node's fs.openSync.
    if (
      process.platform !== "win32" ||
      !["EPERM", "EACCES", "EINVAL", "EISDIR", "ENOTSUP"].includes(code ?? "")
    ) {
      throw error;
    }
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

/**
 * 解析并校验指定 `(rootPath, operationKey)` 的跨进程发布锁绝对路径。
 *
 * @param rootPath - 存储根目录
 * @param operationKey - 发布操作键
 * @returns 锁文件绝对路径 `data/operations/journals/<operationKey>-publication.lock`
 * @throws {Error} 当操作键非法或目录祖先不安全时抛出异常
 */
export function canonicalPublicationLockPath(
  rootPath: string,
  operationKey: string,
): string {
  assertPublicationOperationKey(operationKey);
  return assertOwnedPublicationPath(
    rootPath,
    path.join(
      path.resolve(rootPath),
      "data",
      "operations",
      "journals",
      `${operationKey}-publication.lock`,
    ),
  );
}

/**
 * 使用 `lstatSync` 检查路径是否存在（能够感知悬空符号链接，避免 `existsSync` 漏检）。
 *
 * @param targetPath - 待探测路径
 * @returns 存在（含悬空符号链接）返回 `true`，仅 `ENOENT` 返回 `false`
 * @throws {Error} 遇到非 `ENOENT` 文件系统错误时向上抛出
 */
export function publicationPathExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function defaultProbeProcessLiveness(pid: number): PublicationProcessLiveness {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return "dead";
    }
    if (code === "EPERM") {
      return "alive";
    }
    return "unknown";
  }
}

function parseLeaseRecord(
  raw: unknown,
  expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND,
  rootPath: string,
  operationKey: string,
  expectedStaleLeaseId?: string,
): LeaseRecord {
  const resolvedRoot = path.resolve(rootPath);
  const label = expectedKind === LOCK_KIND ? "lock" : "reclaim gate";
  if (
    !isRecord(raw) ||
    raw.kind !== expectedKind ||
    raw.version !== LOCK_VERSION ||
    raw.operationKey !== operationKey ||
    raw.rootPath !== resolvedRoot ||
    !Number.isSafeInteger(raw.pid) ||
    Number(raw.pid) <= 0 ||
    typeof raw.leaseId !== "string" ||
    !LEASE_ID_PATTERN.test(raw.leaseId) ||
    typeof raw.hostname !== "string" ||
    raw.hostname.trim().length === 0 ||
    typeof raw.acquiredAt !== "string" ||
    raw.acquiredAt.trim().length === 0
  ) {
    throw new Error(`Canonical entry publication ${label} is invalid`);
  }

  if (expectedKind === RECLAIM_GATE_KIND) {
    if (
      typeof raw.staleLeaseId !== "string" ||
      !LEASE_ID_PATTERN.test(raw.staleLeaseId) ||
      (expectedStaleLeaseId !== undefined &&
        raw.staleLeaseId !== expectedStaleLeaseId)
    ) {
      throw new Error(`Canonical entry publication ${label} is invalid`);
    }
    return {
      kind: RECLAIM_GATE_KIND,
      version: LOCK_VERSION,
      operationKey: raw.operationKey,
      rootPath: raw.rootPath,
      staleLeaseId: raw.staleLeaseId,
      pid: Number(raw.pid),
      leaseId: raw.leaseId,
      hostname: raw.hostname,
      acquiredAt: raw.acquiredAt,
    };
  }

  return {
    kind: LOCK_KIND,
    version: LOCK_VERSION,
    operationKey: raw.operationKey,
    rootPath: raw.rootPath,
    pid: Number(raw.pid),
    leaseId: raw.leaseId,
    hostname: raw.hostname,
    acquiredAt: raw.acquiredAt,
  };
}

function readRegularBoundedJson(
  filePath: string,
  errorLabel: "lock" | "reclaim gate",
): { parsed: unknown; stat: fs.Stats } | null {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Canonical entry publication ${errorLabel} path is unsafe`);
  }
  if (lstat.size > MAX_LOCK_BYTES) {
    throw new Error(
      `Canonical entry publication ${errorLabel} limit exceeded`,
    );
  }

  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new Error(
        `Canonical entry publication ${errorLabel} path is unsafe`,
      );
    }
    throw error;
  }

  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) {
      throw new Error(
        `Canonical entry publication ${errorLabel} path is unsafe`,
      );
    }
    if (stat.size > MAX_LOCK_BYTES) {
      throw new Error(
        `Canonical entry publication ${errorLabel} limit exceeded`,
      );
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset <= stat.size) {
      const read = fs.readSync(
        descriptor,
        buffer,
        offset,
        buffer.length - offset,
        null,
      );
      if (read === 0) break;
      offset += read;
      if (offset > MAX_LOCK_BYTES) {
        throw new Error(
          `Canonical entry publication ${errorLabel} limit exceeded`,
        );
      }
    }
    const text = buffer.subarray(0, offset).toString("utf8");
    try {
      return { parsed: JSON.parse(text) as unknown, stat };
    } catch (error) {
      throw new Error(`Canonical entry publication ${errorLabel} is invalid`, {
        cause: error,
      });
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

function inspectLeaseFile(
  filePath: string,
  expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND,
  rootPath: string,
  operationKey: string,
  expectedStaleLeaseId?: string,
): InspectedLeaseFile | null {
  const label = expectedKind === LOCK_KIND ? "lock" : "reclaim gate";
  const loaded = readRegularBoundedJson(filePath, label);
  if (!loaded) return null;
  return {
    record: parseLeaseRecord(
      loaded.parsed,
      expectedKind,
      rootPath,
      operationKey,
      expectedStaleLeaseId,
    ),
    stat: loaded.stat,
  };
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

function unlinkOwnedLeaseFile(
  filePath: string,
  expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND,
  rootPath: string,
  operationKey: string,
  leaseId: string,
  expectedStaleLeaseId?: string,
): void {
  const current = inspectLeaseFile(
    filePath,
    expectedKind,
    rootPath,
    operationKey,
    expectedStaleLeaseId,
  );
  if (!current || current.record.leaseId !== leaseId) {
    return;
  }
  unlinkIfExists(filePath);
}

function unlinkUnwrittenRegularTempFile(filePath: string): void {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return;
  }
  unlinkIfExists(filePath);
}

/**
 * 尽力重试释放本进程先前因目录只读或临时 I/O 失败而未能解链的自有锁、回收闸门与孤立临时文件。
 *
 * 仅对本进程已结束使用并触发过释放（或抢锁失败后残留）的条目按 `leaseId` 核验归属后清理，
 * 绝不触碰仍处于活跃持有状态的租约或其他进程的锁文件。
 *
 * @param rootPath - 存储根目录
 * @param operationKey - 发布操作键
 */
export function drainRetainedPublicationArtifacts(
  rootPath: string,
  operationKey: string,
): void {
  const scopeKey = publicationScopeKey(rootPath, operationKey);
  if (activeDrainScopes.has(scopeKey)) return;
  activeDrainScopes.add(scopeKey);
  try {
    const leases = retainedFailedLeases.get(scopeKey);
    if (leases) {
      for (const retained of [...leases.values()]) {
        retained.tryRelease();
      }
    }

    const orphans = retainedOrphanTempFiles.get(scopeKey);
    if (orphans) {
      const flushedDirs = new Set<string>();
      for (const entry of [...orphans.values()]) {
        try {
          unlinkOwnedLeaseFile(
            entry.filePath,
            entry.expectedKind,
            entry.rootPath,
            entry.operationKey,
            entry.leaseId,
            entry.expectedStaleLeaseId,
          );
          unregisterRetainedOrphanTemp(scopeKey, entry);
          flushedDirs.add(path.dirname(entry.filePath));
        } catch {
          // Still unreadable or unwritable; keep registered for the next retry.
        }
      }
      for (const directory of flushedDirs) {
        try {
          flushPublicationDirectory(directory);
        } catch {
          // Best-effort directory flush after orphan temp cleanup.
        }
      }
    }
  } finally {
    activeDrainScopes.delete(scopeKey);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function cleanupDeadPublicationTempFiles(
  lockDirectory: string,
  rootPath: string,
  operationKey: string,
  hostname: string,
  probeProcessLiveness: (pid: number) => PublicationProcessLiveness,
): void {
  const escapedKey = escapeRegExp(operationKey);
  const lockTempPattern = new RegExp(
    `^\\.${escapedKey}-publication\\.lock\\.[a-f0-9-]{36}\\.tmp$`,
    "u",
  );
  const gateTempPattern = new RegExp(
    `^\\.${escapedKey}-publication\\.reclaim-[a-f0-9-]{36}\\.lock\\.[a-f0-9-]{36}\\.tmp$`,
    "u",
  );

  let entries: string[];
  try {
    entries = fs.readdirSync(lockDirectory);
  } catch {
    return;
  }

  for (const name of entries) {
    let expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND | null = null;
    if (lockTempPattern.test(name)) {
      expectedKind = LOCK_KIND;
    } else if (gateTempPattern.test(name)) {
      expectedKind = RECLAIM_GATE_KIND;
    }
    if (expectedKind === null) continue;

    const candidatePath = path.join(lockDirectory, name);
    try {
      const inspected = inspectLeaseFile(
        candidatePath,
        expectedKind,
        rootPath,
        operationKey,
      );
      if (!inspected) continue;
      if (inspected.record.hostname !== hostname) continue;
      if (probeProcessLiveness(inspected.record.pid) !== "dead") continue;
      unlinkIfExists(candidatePath);
    } catch {
      // Never remove unreadable, symlinked, or malformed temp files.
    }
  }
}

interface AcquireLeasePathParams {
  targetPath: string;
  lockDirectory: string;
  rootPath: string;
  operationKey: string;
  expectedKind: typeof LOCK_KIND | typeof RECLAIM_GATE_KIND;
  expectedStaleLeaseId?: string;
  pid: number;
  hostname: string;
  probeProcessLiveness: (pid: number) => PublicationProcessLiveness;
  depth: number;
}

function acquireLeasePath(
  params: AcquireLeasePathParams,
): CanonicalPublicationLock {
  const {
    targetPath,
    lockDirectory,
    rootPath,
    operationKey,
    expectedKind,
    expectedStaleLeaseId,
    pid,
    hostname,
    probeProcessLiveness,
    depth,
  } = params;

  const leaseId = crypto.randomUUID();
  const acquiredAt = new Date().toISOString();
  const record: LeaseRecord =
    expectedKind === RECLAIM_GATE_KIND
      ? {
          kind: RECLAIM_GATE_KIND,
          version: LOCK_VERSION,
          operationKey,
          rootPath,
          staleLeaseId: expectedStaleLeaseId!,
          pid,
          leaseId,
          hostname,
          acquiredAt,
        }
      : {
          kind: LOCK_KIND,
          version: LOCK_VERSION,
          operationKey,
          rootPath,
          pid,
          leaseId,
          hostname,
          acquiredAt,
        };
  const targetBaseName = path.basename(targetPath);
  const hiddenPrefix = targetBaseName.startsWith(".") ? "" : ".";
  const tempPath = path.join(
    lockDirectory,
    `${hiddenPrefix}${targetBaseName}.${leaseId}.tmp`,
  );

  const scopeKey = publicationScopeKey(rootPath, operationKey);
  let acquired = false;
  let tempCreated = false;
  let tempWritten = false;
  try {
    const descriptor = fs.openSync(tempPath, "wx", 0o600);
    tempCreated = true;
    try {
      fs.writeFileSync(
        descriptor,
        `${JSON.stringify(record, null, 2)}\n`,
        "utf8",
      );
      fs.fsyncSync(descriptor);
      tempWritten = true;
    } finally {
      fs.closeSync(descriptor);
    }

    for (let attempt = 0; attempt < MAX_RECLAIM_ATTEMPTS; attempt += 1) {
      try {
        fs.linkSync(tempPath, targetPath);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }

      const existing = inspectLeaseFile(
        targetPath,
        expectedKind,
        rootPath,
        operationKey,
        expectedStaleLeaseId,
      );
      if (!existing) continue;

      if (existing.record.hostname !== hostname) {
        throw new Error(
          "Canonical publication has a live owner on another host",
        );
      }

      if (probeProcessLiveness(existing.record.pid) !== "dead") {
        throw new Error("Canonical publication has a live owner");
      }

      if (depth >= MAX_RECLAIM_DEPTH) {
        throw new Error("Canonical publication reclaim depth exceeded");
      }

      const childGatePath = path.join(
        lockDirectory,
        `.${operationKey}-publication.reclaim-${existing.record.leaseId}.lock`,
      );
      const childGate = acquireLeasePath({
        targetPath: childGatePath,
        lockDirectory,
        rootPath,
        operationKey,
        expectedKind: RECLAIM_GATE_KIND,
        expectedStaleLeaseId: existing.record.leaseId,
        pid,
        hostname,
        probeProcessLiveness,
        depth: depth + 1,
      });

      try {
        const rechecked = inspectLeaseFile(
          targetPath,
          expectedKind,
          rootPath,
          operationKey,
          expectedStaleLeaseId,
        );
        if (
          rechecked &&
          rechecked.record.leaseId === existing.record.leaseId &&
          sameFileIdentity(rechecked.stat, existing.stat)
        ) {
          unlinkIfExists(targetPath);
          try {
            fs.linkSync(tempPath, targetPath);
            acquired = true;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
              throw error;
            }
          }
        }
      } finally {
        childGate.tryRelease();
      }
    }
  } finally {
    if (!acquired && tempCreated) {
      try {
        if (tempWritten) {
          unlinkOwnedLeaseFile(
            tempPath,
            expectedKind,
            rootPath,
            operationKey,
            leaseId,
            expectedStaleLeaseId,
          );
        } else {
          unlinkUnwrittenRegularTempFile(tempPath);
        }
      } catch {
        // Never mask the primary acquisition error; retry own orphan temp cleanup once writable.
        if (tempWritten) {
          registerRetainedOrphanTemp(scopeKey, {
            filePath: tempPath,
            expectedKind,
            rootPath,
            operationKey,
            leaseId,
            expectedStaleLeaseId,
          });
        }
      }
    }
  }

  if (!acquired) {
    throw new Error("Canonical publication has a live owner");
  }

  // Once hard-linked, the lease is exclusively owned by this handle. Removing the
  // staging hardlink is best-effort here and retried with leaseId verification on release().
  let tempReleased = false;
  try {
    unlinkOwnedLeaseFile(
      tempPath,
      expectedKind,
      rootPath,
      operationKey,
      leaseId,
      expectedStaleLeaseId,
    );
    tempReleased = true;
  } catch {
    tempReleased = false;
  }

  if (depth === 0) {
    cleanupDeadPublicationTempFiles(
      lockDirectory,
      rootPath,
      operationKey,
      hostname,
      probeProcessLiveness,
    );
  }

  let targetReleased = false;
  const leaseHandle: CanonicalPublicationLock = {
    lockPath: targetPath,
    leaseId,
    release: () => {
      if (targetReleased && tempReleased) return;
      let firstError: unknown;

      if (!tempReleased) {
        try {
          unlinkOwnedLeaseFile(
            tempPath,
            expectedKind,
            rootPath,
            operationKey,
            leaseId,
            expectedStaleLeaseId,
          );
          tempReleased = true;
        } catch (error) {
          firstError = error;
        }
      }

      if (!targetReleased) {
        try {
          unlinkOwnedLeaseFile(
            targetPath,
            expectedKind,
            rootPath,
            operationKey,
            leaseId,
            expectedStaleLeaseId,
          );
          targetReleased = true;
        } catch (error) {
          if (firstError === undefined) {
            firstError = error;
          }
        }
      }

      if (!targetReleased || !tempReleased) {
        registerRetainedLease(scopeKey, leaseHandle);
        throw firstError;
      }

      unregisterRetainedLease(scopeKey, leaseHandle);
      try {
        flushPublicationDirectory(lockDirectory);
      } catch {
        // Lock and temp files are already unlinked; never mask a committed result or primary publication error.
      }
      if (depth === 0) {
        drainRetainedPublicationArtifacts(rootPath, operationKey);
      }
    },
    tryRelease: () => {
      try {
        leaseHandle.release();
        return { released: true };
      } catch (error) {
        return { released: false, error };
      }
    },
  };

  return leaseHandle;
}

/**
 * 为 `(rootPath, operationKey)` 获取跨进程独占发布租约锁。
 *
 * 通过“写临时文件 + `fsync` + `fs.linkSync` 原子挂载”消除并发读见空文件或半截 JSON 的窗口；
 * 仅当同主机且经 `ESRCH` 明确证实原持锁进程已退出时，通过递归专属原子回收闸门复核 `leaseId`
 * 与 `(dev, ino)` 后安全回收陈旧锁并重试抢锁（多层连续中断下依然保持严格互斥），
 * 遇到活体持锁、跨主机锁、软链或畸形锁文件一律 fail-closed 报错，绝不触碰对方数据或 journal。
 *
 * @param options - 根目录、操作键及可选测试探测钩子
 * @returns 独占锁句柄（调用方应在 `finally` 中调用 `tryRelease()` 或 `release()`）
 * @throws {Error} 当存在活体持锁者、路径不安全或锁文件损坏时抛出明确异常
 */
export function acquireCanonicalPublicationLock(
  options: AcquireCanonicalPublicationLockOptions,
): CanonicalPublicationLock {
  const rootPath = path.resolve(options.rootPath);
  const operationKey = options.operationKey;
  const pid = options.pid ?? process.pid;
  const hostname = options.hostname ?? os.hostname();
  const probeProcessLiveness =
    options.probeProcessLiveness ?? defaultProbeProcessLiveness;

  const lockPath = canonicalPublicationLockPath(rootPath, operationKey);
  const lockDirectory = path.dirname(lockPath);
  drainRetainedPublicationArtifacts(rootPath, operationKey);
  fs.mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const dirStats = fs.lstatSync(lockDirectory);
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
    throw new Error("Canonical entry publication lock parent path is unsafe");
  }

  return acquireLeasePath({
    targetPath: lockPath,
    lockDirectory,
    rootPath,
    operationKey,
    expectedKind: LOCK_KIND,
    pid,
    hostname,
    probeProcessLiveness,
    depth: 0,
  });
}
