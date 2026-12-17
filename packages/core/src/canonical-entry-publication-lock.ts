import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOCK_KIND = "prompthub-canonical-entry-publication-lock";
const LOCK_VERSION = 1;
const RECLAIM_GATE_KIND = "prompthub-canonical-entry-publication-reclaim";
const MAX_LOCK_BYTES = 16 * 1024;
const MAX_RECLAIM_ATTEMPTS = 8;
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

export interface CanonicalPublicationLock {
  readonly lockPath: string;
  readonly leaseId: string;
  release: () => void;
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
  staleLeaseId: string;
  pid: number;
  hostname: string;
  createdAt: string;
}

interface InspectedLockFile {
  record: CanonicalPublicationLockRecord;
  stat: fs.Stats;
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

function parseLockRecord(
  raw: unknown,
  rootPath: string,
  operationKey: string,
): CanonicalPublicationLockRecord {
  const resolvedRoot = path.resolve(rootPath);
  if (
    !isRecord(raw) ||
    raw.kind !== LOCK_KIND ||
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
    throw new Error("Canonical entry publication lock is invalid");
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

function inspectExistingLock(
  lockPath: string,
  rootPath: string,
  operationKey: string,
): InspectedLockFile | null {
  const loaded = readRegularBoundedJson(lockPath, "lock");
  if (!loaded) return null;
  return {
    record: parseLockRecord(loaded.parsed, rootPath, operationKey),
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

function tryAcquireReclaimGate(
  gatePath: string,
  staleLeaseId: string,
  pid: number,
  leaseId: string,
  hostname: string,
  probeProcessLiveness: (targetPid: number) => PublicationProcessLiveness,
): boolean {
  const payload: ReclaimGateRecord = {
    kind: RECLAIM_GATE_KIND,
    version: LOCK_VERSION,
    staleLeaseId,
    pid,
    hostname,
    createdAt: new Date().toISOString(),
  };
  const gateTempPath = `${gatePath}.${leaseId}.tmp`;
  try {
    const fd = fs.openSync(gateTempPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }

    for (let gateAttempt = 0; gateAttempt < 2; gateAttempt += 1) {
      try {
        fs.linkSync(gateTempPath, gatePath);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        const existing = readRegularBoundedJson(gatePath, "reclaim gate");
        if (!existing) continue;
        const raw = existing.parsed;
        if (
          !isRecord(raw) ||
          raw.kind !== RECLAIM_GATE_KIND ||
          raw.version !== LOCK_VERSION ||
          raw.staleLeaseId !== staleLeaseId ||
          !Number.isSafeInteger(raw.pid) ||
          Number(raw.pid) <= 0 ||
          typeof raw.hostname !== "string" ||
          raw.hostname !== hostname
        ) {
          return false;
        }
        if (probeProcessLiveness(Number(raw.pid)) !== "dead") {
          return false;
        }
        unlinkIfExists(gatePath);
      }
    }
    return false;
  } finally {
    fs.rmSync(gateTempPath, { force: true });
  }
}

/**
 * 为 `(rootPath, operationKey)` 获取跨进程独占发布租约锁。
 *
 * 通过“写临时文件 + `fsync` + `fs.linkSync` 原子挂载”消除并发读见空文件或半截 JSON 的窗口；
 * 仅当同主机且经 `ESRCH` 明确证实原持锁进程已退出时，经专属回收闸门复核锁身份后回收陈旧锁并重试抢锁，
 * 遇到活体持锁、跨主机锁、软链或畸形锁文件一律 fail-closed 报错，绝不触碰对方数据或 journal。
 *
 * @param options - 根目录、操作键及可选测试探测钩子
 * @returns 独占锁句柄（调用方必须在 `finally` 中调用 `release()`）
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
  fs.mkdirSync(lockDirectory, { recursive: true, mode: 0o700 });
  const dirStats = fs.lstatSync(lockDirectory);
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
    throw new Error("Canonical entry publication lock parent path is unsafe");
  }

  const leaseId = crypto.randomUUID();
  const record: CanonicalPublicationLockRecord = {
    kind: LOCK_KIND,
    version: LOCK_VERSION,
    operationKey,
    rootPath,
    pid,
    leaseId,
    hostname,
    acquiredAt: new Date().toISOString(),
  };
  const tempPath = path.join(
    lockDirectory,
    `.${operationKey}-publication.lock.${leaseId}.tmp`,
  );

  let acquired = false;
  try {
    const descriptor = fs.openSync(tempPath, "wx", 0o600);
    try {
      fs.writeFileSync(
        descriptor,
        `${JSON.stringify(record, null, 2)}\n`,
        "utf8",
      );
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }

    for (let attempt = 0; attempt < MAX_RECLAIM_ATTEMPTS; attempt += 1) {
      try {
        fs.linkSync(tempPath, lockPath);
        acquired = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }

      const existing = inspectExistingLock(lockPath, rootPath, operationKey);
      if (!existing) continue;

      if (existing.record.hostname !== hostname) {
        throw new Error(
          "Canonical publication has a live owner on another host",
        );
      }

      const liveness = probeProcessLiveness(existing.record.pid);
      if (liveness !== "dead") {
        throw new Error("Canonical publication has a live owner");
      }

      const reclaimGatePath = path.join(
        lockDirectory,
        `.${operationKey}-publication.reclaim-${existing.record.leaseId}.lock`,
      );
      const gateAcquired = tryAcquireReclaimGate(
        reclaimGatePath,
        existing.record.leaseId,
        pid,
        leaseId,
        hostname,
        probeProcessLiveness,
      );
      if (!gateAcquired) {
        throw new Error("Canonical publication has a live owner");
      }

      try {
        const rechecked = inspectExistingLock(lockPath, rootPath, operationKey);
        if (
          rechecked &&
          rechecked.record.leaseId === existing.record.leaseId &&
          sameFileIdentity(rechecked.stat, existing.stat)
        ) {
          unlinkIfExists(lockPath);
          try {
            fs.linkSync(tempPath, lockPath);
            acquired = true;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
              throw error;
            }
          }
        }
      } finally {
        unlinkIfExists(reclaimGatePath);
      }
    }
  } finally {
    fs.rmSync(tempPath, { force: true });
  }

  if (!acquired) {
    throw new Error("Canonical publication has a live owner");
  }

  let released = false;
  return {
    lockPath,
    leaseId,
    release: () => {
      if (released) return;
      released = true;
      let owned = false;
      try {
        const current = inspectExistingLock(lockPath, rootPath, operationKey);
        owned = current !== null && current.record.leaseId === leaseId;
      } catch {
        owned = false;
      }
      if (!owned) return;
      unlinkIfExists(lockPath);
      try {
        flushPublicationDirectory(lockDirectory);
      } catch {
        // Lock file is already unlinked; never mask a committed result or primary publication error.
      }
    },
  };
}
