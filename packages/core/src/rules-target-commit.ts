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
}

/** 原子提交控制参数。 */
export interface CommitTargetRuleOptions extends SaveBaselinePolicyContext {
  onBeforeTargetCommit?: () => Promise<void> | void;
  buildConflictDescriptor: (state: RuleSyncInspection) => RuleFileDescriptor;
}

const ruleTargetLocks = new Map<string, Promise<void>>();

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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
 * 1. 若传入 `expectedTargetFingerprint`，则只要磁盘上存在与该指纹不匹配的外部内容即拦截（即使 `rejectOutOfSync === false`），防止覆盖弹窗未展示的新外部改动；
 * 2. 若启用 `rejectOutOfSync`，则校验磁盘内容是否偏离上次托管副本（或首次保存命中外部非空手工规则文件）；
 * 3. `self-managed` 与 `invalid` 不归类为可覆盖冲突，交由后续逻辑或 fail-closed `sync-error` 处理。
 *
 * @param snapshot - 当前外部磁盘只读快照
 * @param policy - 保护策略上下文
 * @returns 命中冲突时返回最新 `targetContent` 与 `targetFingerprint`，允许保存时返回 `null`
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
    if (
      snapshot.kind === "valid" &&
      snapshot.targetFingerprint !== policy.expectedTargetFingerprint
    ) {
      return {
        targetContent: snapshot.targetContent,
        targetFingerprint: snapshot.targetFingerprint,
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

/**
 * 全载体基线保护原子提交：
 * - 在写入目标文件前采用进程唯一临时文件预写，随后在**零 `await` 的同步临界区**内重新采集磁盘快照并逐字节比对基线；
 * - 若保存准备期间外部编辑器/进程修改了规则内容或使 `expectedTargetFingerprint` 失效，立即清理临时文件并抛出 `RuleOutOfSyncError`（零覆写磁盘、调用方零落库）；
 * - 若仅外部无关旁项字段变动（如 JSON 其他键或 Alma 个人 Profile）而规则正文仍合规，自动基于最新磁盘无损重合并重试一次；
 * - 遇到软链、只读 `0444`、非法 UTF-8、损坏 JSON 或残缺 Alma 标记时 fail-closed 返回 `"sync-error"`，绝不触碰目标字节。
 *
 * @param meta - 规则元数据
 * @param content - 待保存的托管正文
 * @param initialBaseline - 保存开始时采集的只读基线快照
 * @param options - 冲突策略上下文与可选测试同步点
 * @returns 落盘后的同步状态（`"synced"` / `"target-missing"` / `"sync-error"`）
 * @throws {RuleOutOfSyncError} 提交前检测到外部改动命中冲突策略时抛出
 */
export async function commitTargetRuleWithBaseline(
  meta: StoredRuleMeta,
  content: string,
  initialBaseline: RuleTargetSnapshot,
  options: CommitTargetRuleOptions,
): Promise<RuleSyncStatus> {
  if (!meta.targetPath) {
    return "target-missing";
  }
  if (initialBaseline.kind === "self-managed") {
    return "synced";
  }
  if (initialBaseline.kind === "invalid") {
    return "sync-error";
  }

  const { carrier, jsonField } = resolveCarrier(meta);
  const resolvedPath = path.resolve(meta.targetPath);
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
      return "sync-error";
    }

    const tempPath = `${resolvedPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let renamed = false;
    try {
      try {
        await fsp.writeFile(tempPath, finalContent, {
          encoding: "utf8",
          flag: "wx",
          mode: writeMode,
        });
      } catch {
        return "sync-error";
      }

      if (attempt === 0 && options.onBeforeTargetCommit) {
        await options.onBeforeTargetCommit();
      }

      // === 同步临界区开始：基线复验与 renameSync 之间零 await ===
      const current = captureRuleTargetSnapshot(meta);
      if (current.kind === "invalid") {
        return "sync-error";
      }
      if (current.kind === "self-managed") {
        return "synced";
      }
      if (current.kind === "valid") {
        try {
          assertWritableIfExists(resolvedPath);
        } catch {
          return "sync-error";
        }
      }

      if (sameRawTargetSnapshot(baseline, current)) {
        try {
          fs.renameSync(tempPath, resolvedPath);
          renamed = true;
          if (process.platform !== "win32" && current.kind === "valid") {
            fs.chmodSync(resolvedPath, current.raw.mode);
          }
          return "synced";
        } catch {
          return "sync-error";
        }
      }
      // === 同步临界区结束：检测到并发漂移，绝不覆盖 ===

      const conflict = evaluateSaveBaselineConflict(current, options);
      if (conflict) {
        const conflictState: RuleSyncInspection = {
          exists: true,
          syncStatus: "out-of-sync",
          targetContent: conflict.targetContent,
          targetFingerprint: conflict.targetFingerprint,
        };
        throw new RuleOutOfSyncError(
          meta.id,
          meta.targetPath,
          conflict.targetContent,
          options.buildConflictDescriptor(conflictState),
          conflict.targetFingerprint,
        );
      }

      // 仅外部无关旁项变化（或无保护覆盖期间发生旁项变化），携带最新快照重试无损合并一次。
      baseline = current;
    } finally {
      if (!renamed) {
        await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
  }

  return "sync-error";
}
