import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "./adapter";
import {
  MEDIA_PHASE,
  changeMediaState,
  isMediaOwner,
  mediaKey,
  mediaPrefix,
  readMediaState,
  readMediaStates,
  requireMediaOperation,
  reserveMedia,
  settleMediaState,
  transitionMedia,
  withoutMediaBusyWait,
  type MediaName,
  type MediaState,
  type ProcessLivenessProbe,
  type PromptMediaLockPhase,
  type PromptMediaLockRole,
  type PromptMediaReclaimReceiptOutcome,
} from "./prompt-media-lock-store";
import {
  EMBEDDED_MEDIA_MARKERS,
  collectEmbeddedMediaSpellings,
  collectProtectedMediaFileNames,
  normalizeMediaComparisonKey,
  validateMediaReferenceName,
  validateSafeMediaBaseFileName,
  type PromptMediaKind,
} from "./prompt-media-parser";

export type {
  PromptMediaLockPhase,
  PromptMediaLockRole,
  PromptMediaReclaimReceiptOutcome,
};

/** 跨进程媒体引用与回收冲突错误码（用于防止写入悬空引用且不吞掉保存失败）。 */
export const PROMPT_MEDIA_RECLAIM_CONFLICT_CODE =
  "PROMPT_MEDIA_RECLAIM_CONFLICT";

const WRITER_WAIT_MS = 3_000;
const WRITER_POLL_MS = 10;
const WAIT_WORD = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const PRIVATE_DIRECTORY_MODE = 0o700;
const STAGE_PREFIX = ".prompt-media-";
const NAME_PROBE_PREFIX = ".prompt-name-";
const SHARED_VISIBILITY = "shared";
const PUBLIC_OWNER = "";
const NO_PROCESS = "ESRCH";
const MISSING_PATH = "ENOENT";
const DIRECTORY_NOT_EMPTY = "ENOTEMPTY";
const EXISTING_PATH = "EEXIST";
const RECYCLED = "reclaimed";
const MISSING = "missing";
const UNKNOWN_INODE = 0n;
const SINGLE_LINK = 1n;
const RESTORING_LINKS = 2n;
const EXCLUSIVE_CREATE = "wx";
const ACTIVE = "reclaim-in-progress";
const REMOVED = "media-missing-after-reclaim";
const TIMED_OUT = "lock-wait-timeout";
const UNVERIFIED = "unverified-media-path";
const YIELD = "writer-priority-yield";
const MEMORY_DB = ":memory:";
const MEDIA_KIND = {
  images: "images",
  videos: "videos",
} as const;

/** 规范化的本地媒体键，保留旧类型供调用者使用。 */
export interface PromptMediaLockTarget {
  kind: PromptMediaKind;
  fileName: string;
  key: string;
}

/** 写入前提取本地媒体引用所需的可选 Prompt / 版本字段。 */
export interface PromptMediaWritePayload {
  images?: readonly string[];
  videos?: readonly string[];
  description?: string | null;
  systemPrompt?: string | null;
  systemPromptEn?: string | null;
  userPrompt?: string | null;
  userPromptEn?: string | null;
  notes?: string | null;
  note?: string | null;
  lastAiResponse?: string | null;
  aiResponse?: string | null;
}

/** 操作号只对应一次处置，移除函数只能拿到私有目录内的文件。 */
export interface PromptMediaReclaimLockHandle {
  readonly leaseId: string;
  readonly lockPath: string;
  readonly stagedPath: string;
  stage: () => void;
  enterRemoving: (validate?: () => void) => void;
  confirmFallback: (validate?: () => void) => void;
  hasWaitingWriter: () => boolean;
  release: (outcome: PromptMediaReclaimReceiptOutcome) => void;
}

/** 等待上限仅约束调用方延迟，永远不用于判断文件能否重新引用。 */
export interface PromptMediaCoordinationOptions {
  ownerUserId?: string;
  pid?: number;
  hostname?: string;
  waitTimeoutMs?: number;
  operationStartedAt?: number;
  probeProcessLiveness?: ProcessLivenessProbe;
}

interface PromptOwner {
  owner_user_id: string | null;
  visibility: string;
}

const localScopes = new WeakMap<Database.Database, string>();
const memoryRoots = new WeakMap<Database.Database, Map<string, string>>();
// 只对本进程已经退出回调、但终态落库失败的操作主动恢复。其他活进程绝不超时夺权。
const interrupted = new Map<string, boolean>();

/** 保存失败沿用 CLI 的既有错误和退出契约。 */
export class PromptMediaReclaimConflictError extends Error {
  readonly code = PROMPT_MEDIA_RECLAIM_CONFLICT_CODE;
  readonly mediaKey: string;
  readonly reason: string;

  constructor(mediaKey: string, reason: string, message?: string) {
    let resolvedMessage = `Media reference conflict for ${mediaKey} (${reason})`;
    if (message !== undefined) {
      resolvedMessage = message;
    }
    super(resolvedMessage);
    this.name = "PromptMediaReclaimConflictError";
    this.mediaKey = mediaKey;
    this.reason = reason;
  }
}

/**
 * 统一构造对外冲突键，保留原有类型与文件名分隔。
 * @throws {never} 仅进行字符串规范化。
 */
function buildLockTargetKey(kind: PromptMediaKind, fileName: string): string {
  return `${kind}\u0000${normalizeMediaComparisonKey(fileName)}`;
}

/** 仅用于把等待移至 ROLLBACK 之后，业务调用方仍收到原媒体冲突类型。 */
class PendingMedia extends PromptMediaReclaimConflictError {
  constructor(readonly state: MediaState) {
    super(buildLockTargetKey(state.kind, state.fileName), ACTIVE);
  }
}

/**
 * 兼容库作用域查询。数据库即协调域，不再创建或扫描文件锁目录。
 * @throws {never} 内存连接按对象隔离。
 */
export function resolvePromptMediaLockScope(
  database: Database.Database,
): { scopeId: string; lockDir: null } {
  let scopeId = localScopes.get(database);
  if (!scopeId) {
    scopeId = path.resolve(database.filePath);
    if (isMemory(database)) {
      scopeId = randomUUID();
    }
    localScopes.set(database, scopeId);
  }
  return {
    scopeId,
    lockDir: null,
  };
}

/**
 * 从结构化附件和正文、版本中提取与盘点相同的本地名称。纯文本无需访问状态表。
 * @throws {never} 外链及非法路径交由原业务校验，不作为本地文件操作目标。
 */
export function extractPromptWriteMediaRefs(
  payload: PromptMediaWritePayload,
): PromptMediaLockTarget[] {
  const refs: PromptMediaLockTarget[] = [];
  const spellings = {
    images: new Set<string>(),
    videos: new Set<string>(),
  };
  const fields = [
    payload.description,
    payload.systemPrompt,
    payload.systemPromptEn,
    payload.userPrompt,
    payload.userPromptEn,
    payload.notes,
    payload.note,
    payload.lastAiResponse,
    payload.aiResponse,
  ];
  for (const value of fields) {
    if (typeof value !== "string" || !value) {
      continue;
    }
    const lower = value.toLowerCase();
    if (EMBEDDED_MEDIA_MARKERS.some((prefix) => lower.includes(prefix))) {
      collectEmbeddedMediaSpellings(value, spellings);
    }
  }
  for (const kind of Object.values(MEDIA_KIND)) {
    const entries = payload[kind];
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        collectProtectedMediaFileNames(spellings[kind], entry, kind);
      }
    }
    for (const fileName of spellings[kind]) {
      refs.push({
        kind,
        fileName,
        key: buildLockTargetKey(kind, fileName),
      });
    }
  }
  return refs;
}

/**
 * 内存库没有可持久化的根目录，测试及临时工作区只认本连接登记过的目录。
 * @throws {never} 只读连接元信息。
 */
function isMemory(db: Database.Database): boolean {
  return db.filePath === MEMORY_DB || db.filePath.startsWith("file::memory:");
}

/**
 * 将相对目录重新锚定到当前库。回执不保存绝对路径，迁移工作区后不能指向旧位置。
 * @throws {Error} 拒绝跨库、符号链接目录和不可信属主。
 */
function mediaDirectory(db: Database.Database, state: MediaState): string {
  if (isMemory(db)) {
    const dir = memoryRoots.get(db)?.get(state.token);
    if (!dir || fs.realpathSync(dir) !== dir) {
      throw new Error(UNVERIFIED);
    }
    return dir;
  }

  const root = fs.realpathSync(path.dirname(path.resolve(db.filePath)));
  let dir = path.join(
    root,
    "assets",
    state.owner,
    state.kind,
  );
  if (state.legacy) {
    dir = path.join(root, state.kind);
  }
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) {
    throw new Error(UNVERIFIED);
  }
  return dir;
}

/**
 * 一次操作一个私有目录，保留原名。只有对应操作能生成此路径，不接受回执传入任意路径。
 * @throws {Error} 目录无法核验。
 */
function mediaPaths(db: Database.Database, state: MediaState) {
  const dir = mediaDirectory(db, state);
  const stageDir = path.join(dir, STAGE_PREFIX + state.token);
  return {
    original: path.join(dir, state.fileName),
    stageDir,
    staged: path.join(stageDir, state.fileName),
  };
}

/**
 * 对比设备、文件号、创建时间及内容元数据。禁止通过符号链接、硬链接或目录处置其他文件。
 * @throws {Error} 路径异常、文件身份不可用，或多链接来源无法证明安全。
 */
function identify(file: string, allowRestoreLink = false): string | undefined {
  const stat = fs.lstatSync(file, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!stat) {
    return undefined;
  }
  if (
    !stat.isFile() || stat.ino === UNKNOWN_INODE ||
    (stat.nlink !== SINGLE_LINK && !(allowRestoreLink && stat.nlink === RESTORING_LINKS))
  ) {
    throw new Error(UNVERIFIED);
  }
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs].join(":");
}

/**
 * 只能访问自己创建的真实目录，目录被换成软链时不跟随，不递归处置。
 * @throws {Error} 无法核对目录。
 */
function stageExists(dir: string): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  if (!stat.isDirectory() || fs.realpathSync(dir) !== dir) {
    throw new Error(UNVERIFIED);
  }
  return true;
}

/**
 * 仅尝试收回本操作已空的目录。系统回收站、拦截器或不明文件仍占用时原样保留。
 * @throws {never} 空目录回收不影响引用判定。
 */
function releaseEmptyDirectory(dir: string): void {
  try {
    if (stageExists(dir)) {
      fs.rmdirSync(dir);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== MISSING_PATH && code !== DIRECTORY_NOT_EMPTY && code !== EXISTING_PATH) {
      console.warn("[prompt-media-cleanup] Cannot release empty staging directory", error);
    }
  }
}

/**
 * 临时文件恢复采用独占硬链接，绝不以 rename 覆盖后来发布的原名。
 * 崩溃在 link 与 unlink 之间时，仅在两端仍指向同一已核验文件时解除私有别名。
 * @throws {Error} 来源不明或复原失败时保留暂存和数据库保护。
 */
function restoreOriginal(db: Database.Database, state: MediaState): boolean {
  const paths = mediaPaths(db, state);
  const original = identify(paths.original, true);
  if (!stageExists(paths.stageDir)) {
    return original !== undefined && identify(paths.original) === original;
  }
  const staged = identify(paths.staged, true);
  if (staged === undefined) {
    releaseEmptyDirectory(paths.stageDir);
    return original !== undefined && identify(paths.original) === original;
  }
  if (staged !== state.identity) {
    throw new Error(UNVERIFIED);
  }
  if (original !== undefined && original !== staged) {
    // 同名发布先完成。保留两份实物，让新文件进入写事务校验。
    return false;
  }
  if (original === undefined) {
    if (identify(paths.staged) !== staged) {
      throw new Error(UNVERIFIED);
    }
    fs.linkSync(paths.staged, paths.original);
  }
  const verifyPair = (): void => {
    if (
      mediaPaths(db, state).original !== paths.original ||
      !stageExists(paths.stageDir) ||
      identify(paths.original, true) !== staged ||
      identify(paths.staged, true) !== staged
    ) {
      throw new Error(UNVERIFIED);
    }
  };
  verifyPair();
  try {
    fs.unlinkSync(paths.staged);
  } catch (error) {
    // 系统可能同时拒绝回收和解除私有别名。已复原且仍为同一文件时保留双链接，
    // 避免无谓阻塞保存。后续回收会拒绝多链接来源，不能以此放行未经核对的原名。
    verifyPair();
    console.warn("[prompt-media-cleanup] Restored original, retaining private alias", error);
    return true;
  }
  releaseEmptyDirectory(paths.stageDir);
  return identify(paths.original, true) === staged;
}

/**
 * 只在同一操作的确定性终态清除保护。写盘失败时原行仍在，同名引用不得靠时间解禁。
 * @throws {Error} 复原或状态提交失败时保留保护，等待后续按操作号恢复。
 */
function finish(
  db: Database.Database,
  state: MediaState,
  consumed: boolean,
): void {
  try {
    if (!consumed) {
      settleMediaState(db, () => requireMediaOperation(db, state));
    }
    let next: MediaState | null = null;
    if (consumed || !restoreOriginal(db, state)) {
      next = {
        ...state,
        phase: MEDIA_PHASE.removed,
        waiting: false,
      };
    }
    settleMediaState(db, () => transitionMedia(db, state, () => next));
    interrupted.delete(state.token);
    if (!next) {
      memoryRoots.get(db)?.delete(state.token);
    }
  } catch (error) {
    if (state.pid === process.pid && state.host === os.hostname()) {
      interrupted.set(state.token, consumed);
    }
    throw error;
  }
  if (consumed) {
    releaseEmptyDirectory(mediaPaths(db, state).stageDir);
  }
}

/**
 * 不用超时判死。跨主机、权限不足、PID 复用均视为可能仍活跃，不抢占操作。
 * @throws {never} 进程状态未知时保守等待。
 */
function canRecover(
  state: MediaState,
  probe?: ProcessLivenessProbe,
): boolean {
  if (state.host !== os.hostname()) {
    return false;
  }
  if (state.pid === process.pid && interrupted.has(state.token)) {
    return true;
  }
  if (probe) {
    return probe(state.pid) === "dead";
  }
  try {
    process.kill(state.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === NO_PROCESS;
  }
}

/**
 * 先独占接管已死操作，再在事务外核对两端实物。不重发旧删除，只执行保留或恢复。
 * @throws {Error} 另一恢复者已接管，或身份不明、无法安全复原。
 */
function recover(db: Database.Database, state: MediaState): void {
  const taken: MediaState = {
    ...state,
    phase: MEDIA_PHASE.recovering,
    pid: process.pid,
    host: os.hostname(),
    waiting: false,
  };
  transitionMedia(db, state, () => taken);
  // 同进程明确已处置时，终态写盘失败不能被私有目录残留逆转。
  const consumed = interrupted.get(state.token) === true;
  interrupted.delete(state.token);
  finish(db, taken, consumed);
}

/**
 * 从真实受管文件建立操作。只接受当前数据库的媒体目录，文件名按实际大小写保存。
 * @throws {Error} 无法建立可信身份时不登记、不暂存。
 */
function describeCandidate(
  db: Database.Database,
  item: MediaName,
  source: string,
  options: PromptMediaCoordinationOptions,
): MediaState {
  const owner = options.ownerUserId ?? PUBLIC_OWNER;
  const fileName = path.basename(source);
  if (
    !isMediaOwner(owner) ||
    !validateSafeMediaBaseFileName(item.fileName) ||
    !validateSafeMediaBaseFileName(fileName) ||
    normalizeMediaComparisonKey(fileName) !== normalizeMediaComparisonKey(item.fileName)
  ) {
    throw new Error(UNVERIFIED);
  }

  const identity = identify(source);
  if (!identity) {
    throw new Error(UNVERIFIED);
  }
  const state: MediaState = {
    kind: item.kind,
    fileName,
    owner,
    token: randomUUID(),
    phase: MEDIA_PHASE.reserved,
    pid: options.pid ?? process.pid,
    host: options.hostname ?? os.hostname(),
    identity,
    waiting: false,
    legacy: false,
    nameIndex: true,
  };
  if (isMemory(db)) {
    const roots = memoryRoots.get(db) ?? new Map<string, string>();
    roots.set(state.token, fs.realpathSync(path.dirname(source)));
    memoryRoots.set(db, roots);
  } else if (!owner) {
    const root = fs.realpathSync(path.dirname(path.resolve(db.filePath)));
    state.legacy = path.dirname(source) === path.join(root, item.kind);
  }
  if (mediaPaths(db, state).original !== source) {
    throw new Error(UNVERIFIED);
  }
  return state;
}

/**
 * 占有者只操作一次性暂存路径。写方登记等待后，初次派发和平台回退都必须让步。
 * @throws {Error} 文件身份、状态或所有权不明时中断处置。
 */
function createHandle(
  db: Database.Database,
  reservation: MediaState,
  paths: ReturnType<typeof mediaPaths>,
): PromptMediaReclaimLockHandle {
  let state = reservation;
  let released = false;
  const key = mediaKey(state);

  const assertStaged = (): void => {
    if (
      released ||
      mediaPaths(db, state).staged !== paths.staged ||
      !stageExists(paths.stageDir) ||
      identify(paths.staged) !== state.identity ||
      identify(paths.original) !== undefined
    ) {
      throw new Error(UNVERIFIED);
    }
  };

  // 最后的条件更新是派发顺序点。慢速盘点、改名和回收站调用均不占用事务。
  const authorize = (
    phase: typeof MEDIA_PHASE.dispatched | typeof MEDIA_PHASE.fallback,
    validate?: () => void,
  ): void => {
    assertStaged();
    const next = {
      ...state,
      phase,
    };
    const authorizeOperation = (): void => {
      transitionMedia(db, state, (current) => {
        if (current.waiting) {
          throw new PromptMediaReclaimConflictError(key, YIELD);
        }
        validate?.();
        return next;
      });
    };
    withoutMediaBusyWait(db, authorizeOperation);
    state = next;
    assertStaged();
  };

  return {
    leaseId: state.token,
    lockPath: key,
    stagedPath: paths.staged,
    stage() {
      if (
        released ||
        state.phase !== MEDIA_PHASE.reserved ||
        mediaPaths(db, state).original !== paths.original ||
        identify(paths.original) !== state.identity
      ) {
        throw new Error(UNVERIFIED);
      }
      const current = requireMediaOperation(db, state);
      if (current.waiting) {
        throw new PromptMediaReclaimConflictError(key, YIELD);
      }
      fs.mkdirSync(paths.stageDir, { mode: PRIVATE_DIRECTORY_MODE });
      if (!stageExists(paths.stageDir) || identify(paths.staged) !== undefined) {
        throw new Error(UNVERIFIED);
      }
      // EXDEV 或改名失败一律保留，不允许复制后删除原件。
      fs.renameSync(paths.original, paths.staged);
      assertStaged();
    },
    enterRemoving(validate) {
      if (state.phase !== MEDIA_PHASE.reserved) {
        throw new Error(UNVERIFIED);
      }
      authorize(MEDIA_PHASE.dispatched, validate);
    },
    confirmFallback(validate) {
      if (state.phase !== MEDIA_PHASE.dispatched) {
        throw new Error(UNVERIFIED);
      }
      authorize(MEDIA_PHASE.fallback, validate);
    },
    hasWaitingWriter() {
      return requireMediaOperation(db, state).waiting;
    },
    release(outcome) {
      if (released) {
        return;
      }
      released = true;
      finish(db, state, outcome === RECYCLED || outcome === MISSING);
    },
  };
}

/**
 * 只允许在业务提交后独立登记。忙、已有操作或无法校验均返回 null，禁止派发。
 * @throws {never} 登记异常时保留原件，交由调用方报告跳过。
 */
export function tryAcquirePromptMediaReclaimLock(
  database: Database.Database,
  item: MediaName,
  targetPath: string,
  options: PromptMediaCoordinationOptions = {},
): PromptMediaReclaimLockHandle | null {
  let state: MediaState | undefined;
  try {
    if (database.inTransaction) {
      return null;
    }
    state = describeCandidate(
      database,
      item,
      targetPath,
      options,
    );
    const paths = mediaPaths(database, state);
    const { fileName } = state;
    const matchesName = (other: MediaState) => matchesMediaName(database, other, fileName);
    if (reserveMedia(database, state, matchesName)) {
      return createHandle(database, state, paths);
    }
    memoryRoots.get(database)?.delete(state.token);
    return null;
  } catch (error) {
    if (state) {
      memoryRoots.get(database)?.delete(state.token);
    }
    console.warn("[prompt-media-cleanup] Reservation failed, retaining candidate", error);
    return null;
  }
}

/**
 * 诊断当前名称是否收到写方让步通知。读取失败时禁止直接移除回退。
 * @throws {never} 无法读取时按有争用处理。
 */
export function hasWaitingPromptMediaWriter(
  database: Database.Database,
  item: MediaName,
  options: PromptMediaCoordinationOptions = {},
): boolean {
  try {
    return findOwnerState(database, item, options.ownerUserId)?.waiting === true;
  } catch {
    return true;
  }
}

/**
 * 在原目录或暂存目录读取两个拼写。若基准项在两次读取间移走，不把暂时缺失认作不同名。
 * @throws {Error} 权限异常、符号链接或身份不可信，禁止据此放行写入。
 */
function comparePresentFile(file: string, spelling: string): boolean | undefined {
  const identity = identify(file, true);
  if (!identity) {
    return undefined;
  }
  const other = identify(path.join(path.dirname(file), spelling), true);
  if (other === identity) {
    return true;
  }
  if (identify(file, true) !== identity) {
    return undefined;
  }
  return false;
}

/**
 * 仅在近似键相同、拼写不同且两处原件都已不在时使用。让同卷目录查找裁决名字是否等价，
 * 不修改公开路径，不创建附件或持久化标记。独占目录只收回空目录，失败不解除数据库保护。
 * @throws {Error} 卷不可探测或身份不可证时拒绝本次不确定的保存。
 */
function compareAbsentNames(
  directory: string,
  name: string,
  spelling: string,
): boolean {
  const probe = fs.mkdtempSync(path.join(directory, NAME_PROBE_PREFIX));
  const marker = path.join(probe, name);
  try {
    if (!stageExists(probe)) {
      throw new Error(UNVERIFIED);
    }
    fs.mkdirSync(marker, { mode: PRIVATE_DIRECTORY_MODE });
    try {
      const origin = fs.lstatSync(marker, { bigint: true });
      const other = fs.lstatSync(path.join(probe, spelling), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!origin.isDirectory() || origin.ino === UNKNOWN_INODE) {
        throw new Error(UNVERIFIED);
      }
      if (!other) {
        // 只有基准项仍在且身份未变，别名缺失才证明本卷区分这两种拼写。
        const current = fs.lstatSync(marker, { bigint: true });
        if (!current.isDirectory() || current.dev !== origin.dev || current.ino !== origin.ino) {
          throw new Error(UNVERIFIED);
        }
        return false;
      }
      if (!other.isDirectory() || origin.dev !== other.dev || origin.ino !== other.ino) {
        throw new Error(UNVERIFIED);
      }
      return true;
    } finally {
      releaseEmptyDirectory(marker);
    }
  } finally {
    releaseEmptyDirectory(probe);
  }
}

/**
 * SQL 前缀只负责召回。按记录所属卷核对实际拼写，避免大小写敏感目录的不同文件互相解禁。
 * @throws {PromptMediaReclaimConflictError} 无法确认别名时保留操作并回滚整笔保存。
 */
function matchesMediaName(
  db: Database.Database,
  state: MediaState,
  name: string,
): boolean {
  if (state.fileName === name) {
    return true;
  }
  try {
    if (!validateMediaReferenceName(name)) {
      throw new Error(UNVERIFIED);
    }
    const paths = mediaPaths(db, state);
    const original = comparePresentFile(paths.original, name);
    if (original !== undefined) {
      return original;
    }
    if (stageExists(paths.stageDir)) {
      const staged = comparePresentFile(paths.staged, name);
      if (staged !== undefined) {
        return staged;
      }
    }
    return compareAbsentNames(path.dirname(paths.original), state.fileName, name);
  } catch {
    // 在途操作先让步，已回收的名称在无法核验时禁止借其他拼写解除保护。
    if (state.phase !== MEDIA_PHASE.removed) {
      return true;
    }
    throw new PromptMediaReclaimConflictError(name, UNVERIFIED);
  }
}

/**
 * 登记、等待通知和工作区重发都必须命中同一条操作，禁止跨用户目录复用证明。
 * @throws {Error} 数据库读取异常或路径身份无法确认。
 */
function findOwnerState(
  db: Database.Database,
  item: MediaName,
  owner = PUBLIC_OWNER,
): MediaState | undefined {
  const rows = readMediaStates(
    db,
    [item],
    owner,
    false,
  );
  return rows.find((row) => row.owner === owner && matchesMediaName(db, row, item.fileName));
}

/**
 * 只对已回收的名称检查重新发布。未受回收影响的裸文件名继续支持 CLI 和导入约定。
 * @throws {PromptMediaReclaimConflictError} 原名没有独立的新实物，或无法证明其安全性。
 */
function verifyPublication(
  db: Database.Database,
  state: MediaState,
  target: MediaName,
): void {
  let identity: string | undefined;
  try {
    const dir = mediaDirectory(db, state);
    const file = path.join(dir, target.fileName);
    identity = identify(file);
    // NFC 和大小写只用于保守匹配。在区分大小写的卷上，另一拼写不代表原路径已补齐。
    if (target.fileName !== state.fileName && identify(path.join(dir, state.fileName)) !== identity) {
      throw new Error(UNVERIFIED);
    }
  } catch {
    throw new PromptMediaReclaimConflictError(target.fileName, UNVERIFIED);
  }
  if (!identity || state.identity === identity) {
    throw new PromptMediaReclaimConflictError(
      buildLockTargetKey(target.kind, target.fileName),
      REMOVED,
      `Media file ${target.kind}/${target.fileName} was reclaimed. Publish it again before saving.`,
    );
  }
}

/**
 * 必须已取得真实写事务。核验整组后再清除同名旧状态，其他目标冲突时随主事务一同回滚。
 * @throws {PromptMediaReclaimConflictError} 发现未决回收或已回收但尚未发布的名称。
 */
function checkReferences(
  db: Database.Database,
  targets: readonly PromptMediaLockTarget[],
  owner: string,
  shared: boolean,
  publish = true,
): void {
  const byPrefix = new Map<string, MediaName[]>();
  for (const target of targets) {
    const group = mediaPrefix(target);
    const names = byPrefix.get(group) ?? [];
    names.push(target);
    byPrefix.set(group, names);
  }
  const rows = readMediaStates(
    db,
    targets,
    owner,
    shared || !owner,
  );
  for (const row of rows) {
    const group = byPrefix.get(mediaPrefix(row));
    if (!group) {
      throw new Error(UNVERIFIED);
    }
    const matches = group.filter((item) => matchesMediaName(db, row, item.fileName));
    if (matches.length === 0) {
      continue;
    }
    if (row.phase !== MEDIA_PHASE.removed) {
      throw new PendingMedia(row);
    }
    // 每个拼写单独核验，同一条保护记录仅在所属用户成功重发后清除一次。
    for (const target of matches) {
      verifyPublication(db, row, target);
    }
    if (publish && row.owner === owner) {
      changeMediaState(db, row, null);
    }
  }
}

/**
 * 在最终提交点读取真实属主，覆盖 Web 先插入再绑定用户、版本嵌套和整图恢复。
 * @throws {Error} 缺失最终属主、媒体冲突或读取失败均阻止整笔提交。
 */
export function checkPromptMediaBeforeCommit(
  db: Database.Database,
  promptId: string,
  payload: PromptMediaWritePayload,
): void {
  const targets = extractPromptWriteMediaRefs(payload);
  if (targets.length === 0) {
    return;
  }
  db.beforeCommit(() => {
    const row = db.get(
      "SELECT owner_user_id, visibility FROM prompts WHERE id = ?",
      promptId,
    ) as PromptOwner | undefined;
    if (!row) {
      throw new Error(UNVERIFIED);
    }
    checkReferences(
      db,
      targets,
      row.owner_user_id ?? PUBLIC_OWNER,
      row.visibility === SHARED_VISIBILITY,
    );
  });
}

/**
 * 业务事务回滚后才发送通知。仅对原操作号置位，崩溃恢复也不占用等待方的写事务。
 * @throws {Error} 无法登记等待或恢复时保持整笔拒写。
 */
function notifyOrRecover(
  db: Database.Database,
  pending: PendingMedia,
  options: PromptMediaCoordinationOptions,
): MediaState | undefined {
  const key = mediaKey(pending.state);
  const current = readMediaState(db, key);
  if (
    !current ||
    current.token !== pending.state.token ||
    current.phase === MEDIA_PHASE.removed
  ) {
    return undefined;
  }
  if (canRecover(current, options.probeProcessLiveness)) {
    recover(db, current);
    return undefined;
  }

  if (!current.waiting) {
    db.run(
      `UPDATE storage_publication_receipts SET operation_id = ?
       WHERE operation_key = ? AND operation_id = ?`,
      JSON.stringify({
        ...current,
        waiting: true,
      }),
      key,
      JSON.stringify(current),
    );
  }
  return current;
}

/**
 * 只有已知可重放的业务回调使用该入口，绝不重放外部任意事务或在 SQLite 内等待。
 * @throws {Error} 保存本身失败、同线程忙或等待超时均原样向调用方报告。
 */
export function runPromptMediaTransaction<T>(
  db: Database.Database,
  operation: () => T,
  options: PromptMediaCoordinationOptions = {},
): T {
  if (db.inTransaction) {
    return operation();
  }
  const write = db.transaction(operation);
  const deadline = performance.now() + (options.waitTimeoutMs ?? WRITER_WAIT_MS);
  while (true) {
    try {
      return write();
    } catch (error) {
      if (!(error instanceof PendingMedia) || db.inTransaction) {
        throw error;
      }
      waitAfterRollback(
        db,
        error,
        deadline,
        options,
      );
    }
  }
}

/**
 * 同步 CLI/Web 只等其他进程。相同线程无法在同步阻塞时完成异步回收，直接上抛。
 * @throws {PromptMediaReclaimConflictError} 同进程竞争或达到等待上限。
 */
function waitAfterRollback(
  db: Database.Database,
  error: PendingMedia,
  deadline: number,
  options: PromptMediaCoordinationOptions,
): void {
  while (true) {
    if (performance.now() >= deadline) {
      throw new PromptMediaReclaimConflictError(error.mediaKey, TIMED_OUT);
    }
    const current = notifyOrRecover(db, error, options);
    if (!current) {
      return;
    }
    if (current.host === os.hostname() && current.pid === process.pid) {
      throw error;
    }
    Atomics.wait(
      WAIT_WORD,
      0,
      0,
      WRITER_POLL_MS,
    );
  }
}

/**
 * Desktop 每次只运行完整同步事务，冲突回滚后异步让出主线程。绝不向事务传入 Promise。
 * @throws {Error} 未重新发布、等待超时或业务校验失败，保留调用端既有错误契约。
 */
export async function runPromptMediaTransactionAsync<T>(
  db: Database.Database,
  operation: () => T,
): Promise<T> {
  const deadline = performance.now() + WRITER_WAIT_MS;
  const write = db.transaction(operation);
  while (true) {
    try {
      return write();
    } catch (error) {
      if (!(error instanceof PendingMedia) || db.inTransaction) {
        throw error;
      }
      await waitOutsideTransaction(db, error, deadline);
    }
  }
}

/**
 * 用单调时间限制等待时长，超时只中止本次保存，不清理任何回收状态。
 * @throws {PromptMediaReclaimConflictError} 操作超时。
 */
async function waitOutsideTransaction(
  db: Database.Database,
  error: PendingMedia,
  deadline: number,
): Promise<void> {
  while (true) {
    if (performance.now() >= deadline) {
      throw new PromptMediaReclaimConflictError(error.mediaKey, TIMED_OUT);
    }
    if (!notifyOrRecover(db, error, {})) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, WRITER_POLL_MS));
  }
}

/**
 * 兼容已有等待入口，单独等待不能替代提交点的最终核验。
 * @throws {PromptMediaReclaimConflictError} 等待超时或已回收。
 */
export async function waitForInProcessPromptMediaReclaim(
  database: Database.Database,
  targets: readonly PromptMediaLockTarget[],
): Promise<void> {
  if (targets.length > 0) {
    await runPromptMediaTransactionAsync(database, () =>
      checkReferences(
        database,
        targets,
        PUBLIC_OWNER,
        false,
        false,
      ),
    );
  }
}

/**
 * 兼容原同步批量写入口，改用同一写事务的提交检查，已不创建文件锁。
 * @throws {Error} 冲突整笔回滚，向上报告业务错误。
 */
export function withPromptMediaWriteLocks<T>(
  database: Database.Database,
  targets: readonly PromptMediaLockTarget[],
  operation: () => T,
  options: PromptMediaCoordinationOptions = {},
): T {
  return runPromptMediaTransaction(database, () => {
    if (targets.length > 0) {
      database.beforeCommit(() =>
        checkReferences(
          database,
          targets,
          options.ownerUserId ?? PUBLIC_OWNER,
          false,
        ),
      );
    }
    return operation();
  }, options);
}

/**
 * 工作区旧协议先恢复记录再写文件。只提前发布本库已回收的本地实物，不豁免提交前校验。
 * 在途操作先等待或安全接管，不让后续写入覆盖旧操作正在恢复的原件。
 * @throws {Error} 恢复未决、原路径不匹配或独占写失败。
 */
export function republishReclaimedPromptMedia(
  db: Database.Database,
  item: MediaName,
  directory: string,
  content: () => Buffer,
): boolean {
  const key = buildLockTargetKey(item.kind, item.fileName);
  const deadline = performance.now() + WRITER_WAIT_MS;
  let state = findOwnerState(db, item);
  while (state && state.phase !== MEDIA_PHASE.removed) {
    if (db.inTransaction) {
      throw new PromptMediaReclaimConflictError(key, ACTIVE);
    }
    waitAfterRollback(
      db,
      new PendingMedia(state),
      deadline,
      {},
    );
    state = findOwnerState(db, item);
  }
  if (!state) {
    return false;
  }
  if (
    !validateMediaReferenceName(item.fileName) ||
    fs.realpathSync(directory) !== mediaDirectory(db, state)
  ) {
    throw new Error(UNVERIFIED);
  }
  const original = path.join(directory, item.fileName);
  if (identify(original)) {
    return false;
  }
  fs.writeFileSync(original, content(), { flag: EXCLUSIVE_CREATE });
  return true;
}
