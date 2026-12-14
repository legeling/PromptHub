import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type {
  RuleFileDescriptor,
  RuleFileId,
  RuleSyncStatus,
} from "@prompthub/shared/types";

import {
  areAlmaProfileContentsSynced,
  assertAlmaProfilePathNotSymlink,
  isAlmaProfileRuleTarget,
  mergeAlmaProfileRuleContent,
  parseAlmaProfileRawText,
} from "./rules-alma-profile";
import {
  areCursorMdcContentsSynced,
  assertCursorMdcPathNotSymlink,
  formatCursorMdcRuleContent,
  isCursorMdcRuleTarget,
} from "./rules-cursor-mdc";
import {
  assertJsonFieldTargetSafe,
  getGlobalRuleJsonField,
  parseJsonFieldRuleRawText,
  renderJsonFieldRuleContent,
} from "./rules-json-field";
import { assertPlainRuleTargetNotSymlink } from "./rules-target-safety";
import {
  RuleOutOfSyncError,
  hashContent,
  normalizeComparableRulePath,
  pathsEqual,
  type RuleSyncInspection,
  type StoredRuleMeta,
} from "./rules-workspace-support";

const PERMISSION_BITS_MASK = 0o777;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_PLAIN_FILE_MODE = 0o644;
const MAX_SIDE_DATA_MERGE_ATTEMPTS = 2;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** 目标文件缺失时的稳定指纹标识。 */
export const MISSING_RULE_TARGET_FINGERPRINT = "v1:missing";

/** 规则外部目标文件类型。 */
export type RuleTargetCarrier =
  | "plain"
  | "cursor-mdc"
  | "json-field"
  | "alma-profile";

/** 磁盘原始文件低层快照（用于同步临界区字节级漂移校验）。 */
export interface RuleTargetRawSnapshot {
  ino: number;
  size: number;
  mtimeMs: number;
  mode: number;
  rawSha256: string;
  rawText: string;
}

/** 单次同步只读采集得到的外部目标完整快照。 */
export type RuleTargetSnapshot =
  | { kind: "self-managed" }
  | { kind: "invalid" }
  | { kind: "missing"; targetFingerprint: string }
  | {
      kind: "valid";
      carrier: RuleTargetCarrier;
      jsonField?: string;
      targetContent: string;
      hasManagedBlock?: boolean;
      targetFingerprint: string;
      raw: RuleTargetRawSnapshot;
    };

/** 保存前/提交前冲突校验策略上下文。 */
export interface SaveBaselinePolicyContext {
  hadManagedCopy: boolean;
  previousManagedContent: string;
  rejectOutOfSync: boolean;
  expectedTargetFingerprint?: string;
}

/** 命中外部改动冲突时的精简结果。 */
export interface RuleBaselineConflictMatch {
  targetContent: string;
  targetFingerprint: string;
  targetExists: boolean;
}

/** 原子提交控制参数。 */
export interface CommitTargetRuleOptions extends SaveBaselinePolicyContext {
  onBeforeTargetCommit?: () => Promise<void> | void;
  buildConflictDescriptor: (state: RuleSyncInspection) => RuleFileDescriptor;
}

/**
 * 外部目标落盘后的两阶段提交句柄：
 * - `publish` 成功后调用 `finalizeAfterPublish()` 清理原件备份；
 * - `publish` 失败时调用 `rollbackOnPublishFailure()`：仅在目标仍与刚写入字节一致（未被第三方修改）时无损回退原件或移除新建文件。
 */
export interface CommittedRuleTargetHandle {
  status: RuleSyncStatus;
  finalizeAfterPublish: () => Promise<void>;
  rollbackOnPublishFailure: () => Promise<void>;
}

const ruleTargetLocks = new Map<string, Promise<void>>();

function getFsErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isNotFoundError(error: unknown): boolean {
  return getFsErrorCode(error) === "ENOENT";
}

function computeRawSha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function computePresentTargetFingerprint(
  carrier: RuleTargetCarrier,
  targetContent: string,
  hasManagedBlock?: boolean,
): string {
  if (carrier === "alma-profile") {
    const mode = hasManagedBlock ? "block" : "plain";
    return `v1:alma:${mode}:${hashContent(targetContent)}`;
  }
  return `v1:present:${hashContent(targetContent)}`;
}

function buildHiddenSiblingPath(resolvedPath: string, suffix: string): string {
  const dir = path.dirname(resolvedPath);
  const base = path.basename(resolvedPath);
  return path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID()}.${suffix}`);
}

/**
 * 为规则目标路径生成稳定的进程内串行互斥锁键，避免同一物理文件（含别名/大小写路径）并发写入竞态。
 *
 * @param ruleId - 规则 ID
 * @param targetPath - 外部目标绝对路径（可为空）
 * @returns 规范化锁键
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveRuleTargetLockKey(
  ruleId: RuleFileId,
  targetPath?: string,
): string {
  if (targetPath && targetPath.trim().length > 0) {
    return `target:${normalizeComparableRulePath(targetPath)}`;
  }
  return `rule:${ruleId}`;
}

/**
 * 按目标路径串行化进程内对同一规则文件的保存、部署与冲突解决，防止并发交叉覆盖。
 *
 * @param lockKey - 规范化锁键
 * @param task - 需在互斥锁内执行的异步任务
 * @returns 任务执行结果
 * @throws {Error} 透传任务内部抛出的异常
 */
export async function withRuleTargetLock<T>(
  lockKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = ruleTargetLocks.get(lockKey);
  let releaseCurrent: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous ? previous.then(() => current) : current;
  ruleTargetLocks.set(lockKey, chained);

  if (previous) {
    await previous;
  }
  try {
    return await task();
  } finally {
    releaseCurrent?.();
    if (ruleTargetLocks.get(lockKey) === chained) {
      ruleTargetLocks.delete(lockKey);
    }
  }
}

function resolveCarrier(meta: StoredRuleMeta): {
  carrier: RuleTargetCarrier;
  jsonField?: string;
} {
  if (isAlmaProfileRuleTarget(meta)) {
    return { carrier: "alma-profile" };
  }
  if (isCursorMdcRuleTarget(meta)) {
    return { carrier: "cursor-mdc" };
  }
  const jsonField = getGlobalRuleJsonField(meta.platformId);
  if (jsonField && meta.scope === "global") {
    return { carrier: "json-field", jsonField };
  }
  return { carrier: "plain" };
}

function assertCarrierTargetPathSafe(
  meta: StoredRuleMeta,
  carrier: RuleTargetCarrier,
): boolean {
  if (carrier === "alma-profile") {
    return assertAlmaProfilePathNotSymlink(meta.targetPath);
  }
  if (carrier === "cursor-mdc") {
    assertCursorMdcPathNotSymlink(meta.targetPath);
    try {
      const stat = fs.lstatSync(meta.targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error("Cursor rule target path must be a regular file");
      }
      return true;
    } catch (error) {
      if (isNotFoundError(error)) {
        return false;
      }
      throw error;
    }
  }
  if (carrier === "json-field") {
    return assertJsonFieldTargetSafe(meta.targetPath);
  }
  return assertPlainRuleTargetNotSymlink(meta);
}

/**
 * 单次同步只读采集任意规则载体的磁盘基线快照（安全校验 + `lstatSync` + `readFileSync` + 严格 UTF-8 + 载体解析）。
 * 全程零磁盘写入、零数据库写入；遇到软链、非常规节点、非法 UTF-8、坏 JSON、非字符串字段或残缺 Alma 标记时返回 `invalid`（fail-closed）。
 *
 * @param meta - 规则元数据
 * @returns 外部目标只读快照
 * @throws {never} 本函数不主动抛出异常
 */
export function captureRuleTargetSnapshot(
  meta: StoredRuleMeta,
): RuleTargetSnapshot {
  if (!meta.targetPath) {
    return {
      kind: "missing",
      targetFingerprint: MISSING_RULE_TARGET_FINGERPRINT,
    };
  }
  if (pathsEqual(meta.targetPath, meta.managedPath)) {
    return { kind: "self-managed" };
  }

  const { carrier, jsonField } = resolveCarrier(meta);
  let exists: boolean;
  try {
    exists = assertCarrierTargetPathSafe(meta, carrier);
  } catch {
    return { kind: "invalid" };
  }
  if (!exists) {
    return {
      kind: "missing",
      targetFingerprint: MISSING_RULE_TARGET_FINGERPRINT,
    };
  }

  let stat: fs.Stats;
  let bytes: Buffer;
  try {
    stat = fs.lstatSync(meta.targetPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { kind: "invalid" };
    }
    bytes = fs.readFileSync(meta.targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return {
        kind: "missing",
        targetFingerprint: MISSING_RULE_TARGET_FINGERPRINT,
      };
    }
    return { kind: "invalid" };
  }

  let rawText: string;
  try {
    rawText = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return { kind: "invalid" };
  }

  const raw: RuleTargetRawSnapshot = {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    mode: stat.mode & PERMISSION_BITS_MASK,
    rawSha256: computeRawSha256(bytes),
    rawText,
  };

  if (carrier === "alma-profile") {
    const parsed = parseAlmaProfileRawText(rawText);
    if (parsed.invalid || parsed.content === null) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      carrier,
      targetContent: parsed.content,
      hasManagedBlock: parsed.hasManagedBlock,
      targetFingerprint: computePresentTargetFingerprint(
        carrier,
        parsed.content,
        parsed.hasManagedBlock,
      ),
      raw,
    };
  }

  if (carrier === "json-field" && jsonField) {
    const parsed = parseJsonFieldRuleRawText(rawText, jsonField);
    if (parsed.invalid || parsed.content === null) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      carrier,
      jsonField,
      targetContent: parsed.content,
      targetFingerprint: computePresentTargetFingerprint(
        carrier,
        parsed.content,
      ),
      raw,
    };
  }

  return {
    kind: "valid",
    carrier,
    targetContent: rawText,
    targetFingerprint: computePresentTargetFingerprint(carrier, rawText),
    raw,
  };
}

/**
 * 判断已采集的外部快照是否与给定托管正文处于同步状态。
 *
 * @param snapshot - 只读目标快照
 * @param managedContent - PromptHub 托管正文
 * @returns 是否与托管正文一致
 * @throws {never} 本函数不主动抛出异常
 */
export function isSnapshotSyncedWithManaged(
  snapshot: RuleTargetSnapshot,
  managedContent: string,
): boolean {
  if (snapshot.kind === "self-managed") {
    return true;
  }
  if (snapshot.kind !== "valid") {
    return false;
  }
  if (snapshot.carrier === "alma-profile") {
    return areAlmaProfileContentsSynced(managedContent, {
      exists: true,
      content: snapshot.targetContent,
      invalid: false,
      hasManagedBlock: Boolean(snapshot.hasManagedBlock),
    });
  }
  if (snapshot.carrier === "cursor-mdc") {
    return areCursorMdcContentsSynced(managedContent, snapshot.targetContent);
  }
  if (snapshot.carrier === "json-field") {
    return snapshot.targetContent.trim() === managedContent.trim();
  }
  return snapshot.targetContent === managedContent;
}

/**
 * 将底层快照转换为对外统一的 `RuleSyncInspection`（附带 `targetContent` 与 `targetFingerprint`）。
 *
 * @param snapshot - 外部目标只读快照
 * @param managedContent - PromptHub 托管正文
 * @returns 同步状态检测结果
 * @throws {never} 本函数不主动抛出异常
 */
export function inspectRuleSyncFromSnapshot(
  snapshot: RuleTargetSnapshot,
  managedContent: string,
): RuleSyncInspection {
  if (snapshot.kind === "self-managed") {
    return { exists: true, syncStatus: "synced" };
  }
  if (snapshot.kind === "missing") {
    return {
      exists: false,
      syncStatus: "target-missing",
      targetFingerprint: snapshot.targetFingerprint,
    };
  }
  if (snapshot.kind === "invalid") {
    return { exists: true, syncStatus: "sync-error" };
  }
  const syncStatus: RuleSyncStatus = isSnapshotSyncedWithManaged(
    snapshot,
    managedContent,
  )
    ? "synced"
    : "out-of-sync";
  return {
    exists: true,
    syncStatus,
    targetContent: snapshot.targetContent,
    targetFingerprint: snapshot.targetFingerprint,
  };
}

/**
 * 按冲突保护策略校验当前磁盘快照是否允许继续写入：
 * 1. 若传入 `expectedTargetFingerprint`，则只要磁盘当前指纹（含从存在变为缺失 `v1:missing`）与已展示指纹不一致即拦截，防止覆盖未展示改动或未经确认重建已删除文件；
 * 2. 若启用 `rejectOutOfSync`，则校验磁盘内容是否偏离上次托管副本（或首次保存命中外部非空手工规则文件）；
 * 3. `self-managed` 与 `invalid` 不归类为可覆盖冲突，交由后续逻辑或 fail-closed `sync-error` 处理。
 *
 * @param snapshot - 当前外部磁盘只读快照
 * @param policy - 保护策略上下文
 * @returns 命中冲突时返回最新 `targetContent`、`targetFingerprint` 与 `targetExists`，允许保存时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function evaluateSaveBaselineConflict(
  snapshot: RuleTargetSnapshot,
  policy: SaveBaselinePolicyContext,
): RuleBaselineConflictMatch | null {
  if (snapshot.kind === "self-managed" || snapshot.kind === "invalid") {
    return null;
  }

  if (policy.expectedTargetFingerprint !== undefined) {
    if (snapshot.targetFingerprint !== policy.expectedTargetFingerprint) {
      return {
        targetContent: snapshot.kind === "valid" ? snapshot.targetContent : "",
        targetFingerprint: snapshot.targetFingerprint,
        targetExists: snapshot.kind === "valid",
      };
    }
  }

  if (!policy.rejectOutOfSync) {
    return null;
  }

  if (policy.hadManagedCopy) {
    if (
      snapshot.kind === "valid" &&
      !isSnapshotSyncedWithManaged(snapshot, policy.previousManagedContent)
    ) {
      return {
        targetContent: snapshot.targetContent,
        targetFingerprint: snapshot.targetFingerprint,
        targetExists: true,
      };
    }
    return null;
  }

  if (
    snapshot.kind === "valid" &&
    !isSnapshotSyncedWithManaged(snapshot, "") &&
    snapshot.targetContent.trim().length > 0
  ) {
    return {
      targetContent: snapshot.targetContent,
      targetFingerprint: snapshot.targetFingerprint,
      targetExists: true,
    };
  }
  return null;
}

function sameRawTargetSnapshot(
  expected: RuleTargetSnapshot,
  current: RuleTargetSnapshot,
): boolean {
  if (expected.kind === "missing" && current.kind === "missing") {
    return true;
  }
  if (expected.kind !== "valid" || current.kind !== "valid") {
    return false;
  }
  return (
    expected.raw.ino === current.raw.ino &&
    expected.raw.size === current.raw.size &&
    expected.raw.rawSha256 === current.raw.rawSha256
  );
}

function renderCarrierFinalContent(
  meta: StoredRuleMeta,
  carrier: RuleTargetCarrier,
  jsonField: string | undefined,
  baseline: Extract<RuleTargetSnapshot, { kind: "missing" | "valid" }>,
  content: string,
): string {
  const existingRaw = baseline.kind === "valid" ? baseline.raw.rawText : null;
  if (carrier === "alma-profile") {
    return mergeAlmaProfileRuleContent(existingRaw, content);
  }
  if (carrier === "cursor-mdc") {
    return formatCursorMdcRuleContent(content);
  }
  if (carrier === "json-field" && jsonField) {
    return renderJsonFieldRuleContent(
      existingRaw,
      jsonField,
      content,
      meta.targetPath,
    );
  }
  return content;
}

function defaultWriteModeForCarrier(carrier: RuleTargetCarrier): number {
  return carrier === "plain" ? DEFAULT_PLAIN_FILE_MODE : PRIVATE_FILE_MODE;
}

function assertWritableIfExists(resolvedPath: string): void {
  fs.accessSync(resolvedPath, fs.constants.W_OK);
}

function placeExclusiveFileSync(
  tempPath: string,
  resolvedPath: string,
  finalContent: string,
  writeMode: number,
): { ok: true; code?: undefined } | { ok: false; code: string } {
  try {
    fs.linkSync(tempPath, resolvedPath);
    return { ok: true };
  } catch (error) {
    const code = getFsErrorCode(error) ?? "ERR";
    if (code === "EEXIST") {
      return { ok: false, code: "EEXIST" };
    }
    if (
      code === "EOPNOTSUPP" ||
      code === "ENOTSUP" ||
      code === "ENOSYS" ||
      code === "EXDEV" ||
      code === "EPERM"
    ) {
      try {
        fs.writeFileSync(resolvedPath, finalContent, {
          encoding: "utf8",
          flag: "wx",
          mode: writeMode,
        });
        return { ok: true };
      } catch (fallbackError) {
        return { ok: false, code: getFsErrorCode(fallbackError) ?? "ERR" };
      }
    }
    return { ok: false, code };
  }
}

function restoreDisplacedFileSync(
  displacedPath: string,
  resolvedPath: string,
  originalMode?: number,
): "restored" | "newer-exists" | "failed" {
  try {
    fs.linkSync(displacedPath, resolvedPath);
    if (process.platform !== "win32" && originalMode !== undefined) {
      try {
        fs.chmodSync(resolvedPath, originalMode);
      } catch {
        // Best-effort mode restore.
      }
    }
    try {
      fs.unlinkSync(displacedPath);
    } catch {
      // Ignore cleanup error after restore succeeded.
    }
    return "restored";
  } catch (error) {
    const code = getFsErrorCode(error);
    if (code === "EEXIST") {
      // 外部进程在此微秒已放入更新的文件，绝不覆写更新文件。
      try {
        fs.unlinkSync(displacedPath);
      } catch {
        // Ignore cleanup error.
      }
      return "newer-exists";
    }
    if (
      code === "EOPNOTSUPP" ||
      code === "ENOTSUP" ||
      code === "ENOSYS" ||
      code === "EXDEV"
    ) {
      try {
        fs.lstatSync(resolvedPath);
        try {
          fs.unlinkSync(displacedPath);
        } catch {
          // Ignore cleanup error.
        }
        return "newer-exists";
      } catch (statError) {
        if (isNotFoundError(statError)) {
          try {
            fs.renameSync(displacedPath, resolvedPath);
            return "restored";
          } catch {
            return "failed";
          }
        }
        return "failed";
      }
    }
    return "failed";
  }
}

function noopHandle(status: RuleSyncStatus): CommittedRuleTargetHandle {
  return {
    status,
    finalizeAfterPublish: async () => undefined,
    rollbackOnPublishFailure: async () => undefined,
  };
}

function createCommittedHandle(params: {
  resolvedPath: string;
  writtenSha256: string;
  displacedPath: string | null;
  displacedMode?: number;
}): CommittedRuleTargetHandle {
  let settled = false;

  const cleanupDisplaced = async (): Promise<void> => {
    if (params.displacedPath) {
      await fsp.rm(params.displacedPath, { force: true }).catch(() => undefined);
    }
  };

  return {
    status: "synced",
    finalizeAfterPublish: async () => {
      if (settled) {
        return;
      }
      settled = true;
      await cleanupDisplaced();
    },
    rollbackOnPublishFailure: async () => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        let currentStat: fs.Stats;
        try {
          currentStat = fs.lstatSync(params.resolvedPath);
        } catch {
          await cleanupDisplaced();
          return;
        }
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          await cleanupDisplaced();
          return;
        }
        const currentBytes = fs.readFileSync(params.resolvedPath);
        if (computeRawSha256(currentBytes) !== params.writtenSha256) {
          // 已被第三方再次修改，绝不覆盖第三方新内容。
          await cleanupDisplaced();
          return;
        }

        const scrapPath = buildHiddenSiblingPath(
          params.resolvedPath,
          "ph-rollback",
        );
        try {
          fs.renameSync(params.resolvedPath, scrapPath);
        } catch {
          await cleanupDisplaced();
          return;
        }

        try {
          const scrapStat = fs.lstatSync(scrapPath);
          const scrapBytes = fs.readFileSync(scrapPath);
          if (
            scrapStat.isSymbolicLink() ||
            !scrapStat.isFile() ||
            computeRawSha256(scrapBytes) !== params.writtenSha256
          ) {
            // 挪走瞬间被第三方抢先替换为新内容，立刻原样归位。
            restoreDisplacedFileSync(
              scrapPath,
              params.resolvedPath,
              scrapStat.mode & PERMISSION_BITS_MASK,
            );
            await cleanupDisplaced();
            return;
          }

          if (params.displacedPath) {
            restoreDisplacedFileSync(
              params.displacedPath,
              params.resolvedPath,
              params.displacedMode,
            );
          }
        } finally {
          await fsp.rm(scrapPath, { force: true }).catch(() => undefined);
        }
      } catch {
        await cleanupDisplaced();
      }
    },
  };
}

function throwMissingDeletionConflict(
  meta: StoredRuleMeta,
  options: CommitTargetRuleOptions,
): never {
  const missingState: RuleSyncInspection = {
    exists: false,
    syncStatus: "out-of-sync",
    targetContent: "",
    targetFingerprint: MISSING_RULE_TARGET_FINGERPRINT,
  };
  throw new RuleOutOfSyncError(
    meta.id,
    meta.targetPath,
    "",
    options.buildConflictDescriptor(missingState),
    MISSING_RULE_TARGET_FINGERPRINT,
  );
}

function throwOutOfSyncFromMatch(
  meta: StoredRuleMeta,
  match: RuleBaselineConflictMatch,
  options: CommitTargetRuleOptions,
): never {
  const conflictState: RuleSyncInspection = {
    exists: match.targetExists,
    syncStatus: "out-of-sync",
    targetContent: match.targetContent,
    targetFingerprint: match.targetFingerprint,
  };
  throw new RuleOutOfSyncError(
    meta.id,
    meta.targetPath,
    match.targetContent,
    options.buildConflictDescriptor(conflictState),
    match.targetFingerprint,
  );
}

/**
 * 全载体内核原子级基线保护提交（Two-Phase Exclusive CAS）：
 * 1. 当目标原本存在（`valid`）时，先预写隐藏临时文件，再通过单步 `fs.renameSync(target, displaced)` 原子捕获当前目标原件；
 *    核对被隔离的 `displaced` 与基线（`ino`/`size`/`sha256`）完全一致后，使用内核排他创建（`fs.linkSync` / `O_EXCL`）放置新文件；
 * 2. 若 `displaced` 已偏离基线（外部进程在读盘与替换间隙改写了文件），立即无损归位 `displaced`（遇更新文件不覆盖）并抛出 `RuleOutOfSyncError`，零丢失外部修改；
 * 3. 若排他放置命中 `EEXIST`（挪走后微秒级出现外部新文件），内核直接拒写保护新文件并抛出 `RuleOutOfSyncError`；
 * 4. 若目标在保存期间从存在被外部删除为缺失，命中冲突保护或指纹绑定时拒绝静默重建并抛出 `RuleOutOfSyncError`；
 * 5. 返回两阶段句柄，支持 `publish` 失败时在核对未被第三方改写的前提下无损回退磁盘原件。
 *
 * @param meta - 规则元数据
 * @param content - 待保存的托管正文
 * @param initialBaseline - 保存开始时采集的只读基线快照
 * @param options - 冲突策略上下文与可选测试同步点
 * @returns 两阶段提交句柄（含最终同步状态、清理与安全回滚函数）
 * @throws {RuleOutOfSyncError} 提交前检测到外部改动、并发替换或外部删除命中冲突策略时抛出
 */
export async function commitTargetRuleWithBaseline(
  meta: StoredRuleMeta,
  content: string,
  initialBaseline: RuleTargetSnapshot,
  options: CommitTargetRuleOptions,
): Promise<CommittedRuleTargetHandle> {
  if (!meta.targetPath) {
    return noopHandle("target-missing");
  }
  if (initialBaseline.kind === "self-managed") {
    return noopHandle("synced");
  }
  if (initialBaseline.kind === "invalid") {
    return noopHandle("sync-error");
  }

  const { carrier, jsonField } = resolveCarrier(meta);
  const resolvedPath = path.resolve(meta.targetPath);
  const protectedAgainstDeletion =
    options.rejectOutOfSync || options.expectedTargetFingerprint !== undefined;
  let baseline: Extract<RuleTargetSnapshot, { kind: "missing" | "valid" }> =
    initialBaseline;

  for (let attempt = 0; attempt < MAX_SIDE_DATA_MERGE_ATTEMPTS; attempt += 1) {
    let finalContent: string;
    let writeMode: number;
    try {
      assertCarrierTargetPathSafe(meta, carrier);
      if (baseline.kind === "valid") {
        assertWritableIfExists(resolvedPath);
        writeMode = baseline.raw.mode;
      } else {
        writeMode = defaultWriteModeForCarrier(carrier);
      }
      finalContent = renderCarrierFinalContent(
        meta,
        carrier,
        jsonField,
        baseline,
        content,
      );
      await fsp.mkdir(path.dirname(resolvedPath), { recursive: true });
      assertCarrierTargetPathSafe(meta, carrier);
    } catch {
      return noopHandle("sync-error");
    }

    const writtenSha256 = computeRawSha256(Buffer.from(finalContent, "utf8"));
    const tempPath = buildHiddenSiblingPath(resolvedPath, "ph-tmp");
    let displacedPath: string | null = null;
    let handoffDisplacedToCaller = false;

    try {
      try {
        await fsp.writeFile(tempPath, finalContent, {
          encoding: "utf8",
          flag: "wx",
          mode: writeMode,
        });
      } catch {
        return noopHandle("sync-error");
      }

      if (attempt === 0 && options.onBeforeTargetCommit) {
        await options.onBeforeTargetCommit();
      }

      // === 同步临界区开始 ===
      if (baseline.kind === "missing") {
        try {
          assertCarrierTargetPathSafe(meta, carrier);
        } catch {
          return noopHandle("sync-error");
        }
        const placed = placeExclusiveFileSync(
          tempPath,
          resolvedPath,
          finalContent,
          writeMode,
        );
        if (placed.ok) {
          return createCommittedHandle({
            resolvedPath,
            writtenSha256,
            displacedPath: null,
          });
        }
        if (placed.code !== "EEXIST") {
          return noopHandle("sync-error");
        }

        // 保存期间外部进程新建了文件，内核排他拒写已保全外部文件。
        const current = captureRuleTargetSnapshot(meta);
        if (current.kind === "invalid") {
          return noopHandle("sync-error");
        }
        if (current.kind === "self-managed") {
          return noopHandle("synced");
        }
        const conflict = evaluateSaveBaselineConflict(current, options);
        if (conflict) {
          throwOutOfSyncFromMatch(meta, conflict, options);
        }
        baseline = current;
        continue;
      }

      // baseline.kind === "valid"
      const preflight = captureRuleTargetSnapshot(meta);
      if (preflight.kind === "invalid") {
        return noopHandle("sync-error");
      }
      if (preflight.kind === "self-managed") {
        return noopHandle("synced");
      }
      if (preflight.kind === "missing") {
        if (protectedAgainstDeletion) {
          throwMissingDeletionConflict(meta, options);
        }
        baseline = preflight;
        continue;
      }
      try {
        assertWritableIfExists(resolvedPath);
      } catch {
        return noopHandle("sync-error");
      }
      if (!sameRawTargetSnapshot(baseline, preflight)) {
        const conflict = evaluateSaveBaselineConflict(preflight, options);
        if (conflict) {
          throwOutOfSyncFromMatch(meta, conflict, options);
        }
        baseline = preflight;
        continue;
      }

      // 原子捕获当前目标到同目录隐藏隔离名，彻底消除读盘与替换间隙的外部写入丢失。
      const capturedDisplacedPath = buildHiddenSiblingPath(
        resolvedPath,
        "ph-prior",
      );
      displacedPath = capturedDisplacedPath;
      try {
        fs.renameSync(resolvedPath, capturedDisplacedPath);
      } catch (renameError) {
        displacedPath = null;
        if (isNotFoundError(renameError)) {
          if (protectedAgainstDeletion) {
            throwMissingDeletionConflict(meta, options);
          }
          baseline = {
            kind: "missing",
            targetFingerprint: MISSING_RULE_TARGET_FINGERPRINT,
          };
          continue;
        }
        return noopHandle("sync-error");
      }

      let displacedStat: fs.Stats;
      let displacedBytes: Buffer;
      try {
        displacedStat = fs.lstatSync(capturedDisplacedPath);
        if (displacedStat.isSymbolicLink() || !displacedStat.isFile()) {
          restoreDisplacedFileSync(capturedDisplacedPath, resolvedPath);
          displacedPath = null;
          return noopHandle("sync-error");
        }
        displacedBytes = fs.readFileSync(capturedDisplacedPath);
      } catch {
        restoreDisplacedFileSync(
          capturedDisplacedPath,
          resolvedPath,
          baseline.raw.mode,
        );
        displacedPath = null;
        return noopHandle("sync-error");
      }

      const displacedMatchesBaseline =
        displacedStat.ino === baseline.raw.ino &&
        displacedStat.size === baseline.raw.size &&
        computeRawSha256(displacedBytes) === baseline.raw.rawSha256;

      if (!displacedMatchesBaseline) {
        // 命中预检后、挪走前的毫秒/微秒级并发外改！立刻无损还原被捕获的新内容。
        restoreDisplacedFileSync(
          displacedPath,
          resolvedPath,
          displacedStat.mode & PERMISSION_BITS_MASK,
        );
        displacedPath = null;

        const current = captureRuleTargetSnapshot(meta);
        if (current.kind === "invalid") {
          return noopHandle("sync-error");
        }
        if (current.kind === "self-managed") {
          return noopHandle("synced");
        }
        if (current.kind === "missing") {
          if (protectedAgainstDeletion) {
            throwMissingDeletionConflict(meta, options);
          }
          baseline = current;
          continue;
        }
        const conflict = evaluateSaveBaselineConflict(current, options);
        if (conflict) {
          throwOutOfSyncFromMatch(meta, conflict, options);
        }
        baseline = current;
        continue;
      }

      // 被捕获原件与基线逐字节一致，执行内核排他放置（若微秒内外部又写入新文件则返回 EEXIST 绝不覆写）。
      const placed = placeExclusiveFileSync(
        tempPath,
        resolvedPath,
        finalContent,
        writeMode,
      );
      if (placed.ok) {
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(resolvedPath, baseline.raw.mode);
          } catch {
            // Best-effort mode restore.
          }
        }
        handoffDisplacedToCaller = true;
        return createCommittedHandle({
          resolvedPath,
          writtenSha256,
          displacedPath,
          displacedMode: baseline.raw.mode,
        });
      }

      if (placed.code === "EEXIST") {
        // 挪走旧原件后、排他放置前的微秒内外部进程放入了更新文件，绝不覆写并清理过期旧原件。
        await fsp.rm(displacedPath, { force: true }).catch(() => undefined);
        displacedPath = null;

        const current = captureRuleTargetSnapshot(meta);
        if (current.kind === "invalid") {
          return noopHandle("sync-error");
        }
        if (current.kind === "self-managed") {
          return noopHandle("synced");
        }
        if (current.kind === "missing") {
          if (protectedAgainstDeletion) {
            throwMissingDeletionConflict(meta, options);
          }
          baseline = current;
          continue;
        }
        const conflict = evaluateSaveBaselineConflict(current, options);
        if (conflict) {
          throwOutOfSyncFromMatch(meta, conflict, options);
        }
        baseline = current;
        continue;
      }

      // 其他写盘错误：将原件无损归位，返回 sync-error。
      restoreDisplacedFileSync(displacedPath, resolvedPath, baseline.raw.mode);
      displacedPath = null;
      return noopHandle("sync-error");
    } finally {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      if (displacedPath && !handoffDisplacedToCaller) {
        restoreDisplacedFileSync(displacedPath, resolvedPath);
      }
    }
  }

  return noopHandle("sync-error");
}
