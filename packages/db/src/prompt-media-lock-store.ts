import type Database from "./adapter";
import {
  normalizeMediaComparisonKey,
  validateMediaReferenceName,
  type PromptMediaKind,
} from "./prompt-media-parser";

export type PromptMediaLockRole = "writer" | "reclaimer";

/** 旧调用方使用的阶段名称。 */
export type PromptMediaLockPhase = "writing" | "verifying" | "removing";

/** 回收器返回给 Core 的处置结果。 */
export type PromptMediaReclaimReceiptOutcome =
  | "reclaimed"
  | "missing"
  | "failed"
  | "skipped-referenced"
  | "skipped-locked"
  | "skipped-incomplete"
  | "skipped-unsafe";

/** 跨进程进程存活探测函数签名。 */
export type ProcessLivenessProbe = (
  pid: number,
) => "alive" | "dead" | "unknown";

/** 每一行代表一个名称的当前状态，时间戳仅作诊断，绝不用于解禁。 */
export const MEDIA_PHASE = {
  reserved: "reserved",
  dispatched: "dispatched",
  fallback: "fallback",
  recovering: "recovering",
  removed: "removed",
} as const;

const KEY_PREFIX = "prompt-media/v1/";
const NAME_INDEX = "names/";
const KEY_RANGE_END = "~";
const KEY_ENCODING = "hex";
const OWNER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const OPERATION_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const IDENTITY_PATTERN = /^\d+:\d+:-?\d+:\d+:-?\d+$/u;
// 每个范围两个参数，分段低于默认 SQLite 变量及 OR 表达式深度限制。
const QUERY_BATCH_SIZE = 128;
const NO_BUSY_WAIT_MS = 0;
// 终态必须落库才可放行等待者。仅在结算时容忍一次同库瞬时读锁，不跨越文件 I/O。
const SETTLEMENT_BUSY_WAIT_MS = 80;
const INVALID_STATE = "Invalid prompt media publication state";
const OWNERSHIP_CHANGED = "Prompt media publication changed";

type Phase = (typeof MEDIA_PHASE)[keyof typeof MEDIA_PHASE];

export interface MediaName {
  kind: PromptMediaKind;
  fileName: string;
}

export interface MediaState extends MediaName {
  token: string;
  phase: Phase;
  owner: string;
  host: string;
  pid: number;
  legacy: boolean;
  identity: string;
  waiting: boolean;
  /** 旧候选没有此位，仍按原键条件更新，不迁移或丢弃未决操作。 */
  nameIndex?: true;
}

interface Receipt {
  operation_key: string;
  operation_id: string;
}

/**
 * 仅用分解、转小写和展开大写缩小查询范围，包括多字符展开及不同终形。
 * 命中相同前缀仍须在目标卷核对。不能用这个近似键合并文件或证明重发。
 * @throws {never} 仅执行本地字符串转换。
 */
export function mediaPrefix(item: MediaName): string {
  const name = item.fileName.normalize("NFD").toLowerCase().toUpperCase().normalize("NFD");
  return `${KEY_PREFIX}${NAME_INDEX}${item.kind}/${Buffer.from(name).toString(KEY_ENCODING)}/`;
}

/**
 * 库、类型、属主、原始拼写共同确定操作键。大小写敏感卷可同时存在多个相近名字。
 * @throws {never} 旧候选沿用原键和原 JSON，保证条件更新仍针对同一条记录。
 */
export function mediaKey(state: MediaState): string {
  const owner = Buffer.from(state.owner).toString(KEY_ENCODING);
  if (!state.nameIndex) {
    const name = Buffer.from(normalizeMediaComparisonKey(state.fileName)).toString(KEY_ENCODING);
    return `${KEY_PREFIX}${state.kind}/${name}/${owner}`;
  }
  return `${mediaPrefix(state)}${owner}/${Buffer.from(state.fileName).toString(KEY_ENCODING)}`;
}

/**
 * 属主参与构建受管路径，必须与 Web 身份段约束一致。
 * @throws {never} 非法属主一律返回 false。
 */
export function isMediaOwner(owner: unknown): owner is string {
  return typeof owner === "string" && (!owner || OWNER_PATTERN.test(owner));
}

/**
 * 严格校验磁盘记录，未知格式、键与内容不符时阻止写入和文件处置。
 * 回执用于保护已有操作，不能因原始拼写超出新回收候选的门槛就判为损坏。
 * @throws {Error} 记录损坏、操作号或路径段非法。
 */
function parseState(row: Receipt): MediaState {
  const state: MediaState = JSON.parse(row.operation_id);
  if (
    !state ||
    !Object.values(MEDIA_PHASE).includes(state.phase) ||
    typeof state.token !== "string" ||
    !OPERATION_PATTERN.test(state.token) ||
    !isMediaOwner(state.owner) ||
    (state.kind !== "images" && state.kind !== "videos") ||
    !validateMediaReferenceName(state.fileName) ||
    !Number.isSafeInteger(state.pid) ||
    state.pid <= 0 ||
    typeof state.host !== "string" ||
    !state.host ||
    typeof state.waiting !== "boolean" ||
    typeof state.legacy !== "boolean" ||
    (state.legacy && state.owner) ||
    typeof state.identity !== "string" ||
    !IDENTITY_PATTERN.test(state.identity) ||
    (state.nameIndex !== undefined && state.nameIndex !== true) ||
    mediaKey(state) !== row.operation_key
  ) {
    throw new Error(INVALID_STATE);
  }
  return state;
}

/**
 * 回收只在同步片段内使用零等待。业务写入继续使用连接自己的超时，不把设置跨越 await。
 * @throws {Error} 连接或回调失败，由回收方跳过并保留候选。
 */
export function withoutMediaBusyWait<T>(
  database: Database.Database,
  action: () => T,
): T {
  return withBusyBudget(database, NO_BUSY_WAIT_MS, action);
}

/**
 * 结算复原时若恰遇等待者查询，允许 SQLite 等待它退出短读。超限仍保留保护行。
 * @throws {Error} 超时或落盘错误，不能当作已解禁。
 */
export function settleMediaState<T>(
  database: Database.Database,
  action: () => T,
): T {
  return withBusyBudget(database, SETTLEMENT_BUSY_WAIT_MS, action);
}

/**
 * 只在本连接的同步区间临时设置超时，避免污染后续正常写事务。
 * @throws {Error} 临时设置、回调或恢复连接参数失败。
 */
function withBusyBudget<T>(
  database: Database.Database,
  timeout: number,
  action: () => T,
): T {
  const [previous] = database.pragma("busy_timeout") as Array<{ timeout: number }>;
  if (previous.timeout === timeout) {
    return action();
  }
  database.pragma(`busy_timeout = ${timeout}`);
  try {
    return action();
  } finally {
    database.pragma(`busy_timeout = ${previous.timeout}`);
  }
}

/**
 * 登记必须先独立提交，业务回滚不能撤销已经生效的文件保护。冲突不覆盖旧操作。
 * @throws {Error} 连接繁忙、登记落盘失败或记录不可解析。
 */
export function reserveMedia(
  database: Database.Database,
  state: MediaState,
  matchesName: (existing: MediaState) => boolean,
): boolean {
  if (database.inTransaction) {
    return false;
  }
  const insert = database.transaction(() => {
    // 先插入，避免在准备首条写语句前持有 WASM 文件读锁。不同拼写的冲突也在此事务内裁决。
    const result = database.run(
      `INSERT INTO storage_publication_receipts
         (operation_key, operation_id, committed_at) VALUES (?, ?, ?)
       ON CONFLICT(operation_key) DO NOTHING`,
      mediaKey(state),
      JSON.stringify(state),
      Date.now(),
    );
    if (result.changes !== 1) {
      return false;
    }
    const existing = readMediaStates(
      database,
      [state],
      state.owner,
      false,
    );
    for (const row of existing) {
      if (row.owner === state.owner && row.token !== state.token && matchesName(row)) {
        changeMediaState(database, state, null);
        return false;
      }
    }
    return true;
  });
  return withoutMediaBusyWait(database, insert);
}

/**
 * 按操作键读取最新值，缺少记录与读取失败严格区分。
 * @throws {Error} 无法读取或校验记录。
 */
export function readMediaState(
  database: Database.Database,
  key: string,
): MediaState | undefined {
  const row = database.get(
    "SELECT operation_key, operation_id FROM storage_publication_receipts WHERE operation_key = ?",
    key,
  ) as Receipt | undefined;
  if (row) {
    return parseState(row);
  }
  return undefined;
}

/**
 * 同一次事务批查整组引用。共享和空归属同时检查所有相关目录，私有只查本人与本地公共键。
 * @throws {Error} 无法证明整组可写时向外抛错，由最外层回滚。
 */
export function readMediaStates(
  database: Database.Database,
  items: readonly MediaName[],
  owner: string,
  includeOtherOwners: boolean,
): MediaState[] {
  const groups = new Set(items.map(mediaPrefix));
  const ranges = new Set<string>();
  for (const group of groups) {
    if (includeOtherOwners) {
      ranges.add(group);
    } else {
      ranges.add(group + "/");
      ranges.add(group + Buffer.from(owner).toString(KEY_ENCODING) + "/");
    }
  }
  // 兼容既有候选。旧键仅按类型分段读取，新行始终走名称索引，无需扫描新回执。
  for (const item of items) {
    ranges.add(KEY_PREFIX + item.kind + "/");
  }

  const result: MediaState[] = [];
  const prefixes = [...ranges];
  for (let start = 0; start < prefixes.length; start += QUERY_BATCH_SIZE) {
    const batch = prefixes.slice(start, start + QUERY_BATCH_SIZE);
    const clauses = batch.map(() => "operation_key BETWEEN ? AND ?");
    const params = batch.flatMap((prefix) => [prefix, prefix + KEY_RANGE_END]);
    const rows = database.all(
      `SELECT operation_key, operation_id FROM storage_publication_receipts
       WHERE ${clauses.join(" OR ")}`,
      ...params,
    ) as Receipt[];
    for (const row of rows) {
      const state = parseState(row);
      if (!includeOtherOwners && state.owner && state.owner !== owner) {
        continue;
      }
      if (groups.has(mediaPrefix(state))) {
        result.push(state);
      }
    }
  }
  return result;
}

/**
 * 比较整条旧值再替换，操作号、阶段及写方通知中任一已变均不得覆盖。
 * 只在确认复原或提交同名新文件时清除记录，绝不按时间清理。
 * @throws {Error} 写入失败或旧操作已经被接管。
 */
export function changeMediaState(
  database: Database.Database,
  current: MediaState,
  next: MediaState | null,
): void {
  const key = mediaKey(current);
  const expected = JSON.stringify(current);
  let changes: number;
  if (next === null) {
    changes = database.run(
      "DELETE FROM storage_publication_receipts WHERE operation_key = ? AND operation_id = ?",
      key,
      expected,
    ).changes;
  } else {
    changes = database.run(
      `UPDATE storage_publication_receipts SET operation_id = ?, committed_at = ?
       WHERE operation_key = ? AND operation_id = ?`,
      JSON.stringify(next),
      Date.now(),
      key,
      expected,
    ).changes;
  }
  if (changes !== 1) {
    throw new Error(OWNERSHIP_CHANGED);
  }
}

/**
 * 暂存和恢复前也要核对操作身份，防止已失效的回调移动新操作的原件。
 * @throws {Error} 同名操作已接管或身份、位置、阶段不再一致。
 */
export function requireMediaOperation(
  database: Database.Database,
  previous: MediaState,
): MediaState {
  const current = readMediaState(database, mediaKey(previous));
  if (
    !current ||
    current.token !== previous.token ||
    current.pid !== previous.pid ||
    current.host !== previous.host ||
    current.phase !== previous.phase ||
    current.identity !== previous.identity ||
    current.legacy !== previous.legacy ||
    current.fileName !== previous.fileName
  ) {
    throw new Error(OWNERSHIP_CHANGED);
  }
  return current;
}

/**
 * 在短事务中读取最新通知并按操作号推进状态，禁止旧回调解开后来者的保护。
 * @throws {Error} 回收权已改变或条件写失败。
 */
export function transitionMedia(
  database: Database.Database,
  previous: MediaState,
  decide: (current: MediaState) => MediaState | null,
): void {
  if (database.inTransaction) {
    throw new Error(OWNERSHIP_CHANGED);
  }
  database.transaction(() => {
    const current = requireMediaOperation(database, previous);
    changeMediaState(database, current, decide(current));
  })();
}
