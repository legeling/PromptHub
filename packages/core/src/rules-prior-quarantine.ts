import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import type { RuleFileId } from "@prompthub/shared/types";

import { parseAlmaProfileRawText } from "./rules-alma-profile";
import { parseJsonFieldRuleRawText } from "./rules-json-field";
import {
  hashContent,
  normalizeComparableRulePath,
  type StoredRuleMeta,
} from "./rules-workspace-support";

const PERMISSION_BITS_MASK = 0o777;
const QUARANTINE_DIR_NAME = ".rule-prior-quarantine";
const RECOVERED_SUBDIR_NAME = "recovered";
const QUARANTINE_DIR_MODE = 0o700;
const QUARANTINE_META_MODE = 0o600;
const PRIOR_FILE_SUFFIX = ".prior";
const META_FILE_SUFFIX = ".meta.json";
const PRIOR_QUARANTINE_RETENTION_MS = 10 * 60 * 1000;
const QUARANTINE_FALLBACK_ERROR_CODES = new Set([
  "EXDEV",
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** 规则外部目标文件类型。 */
export type QuarantineRuleCarrier =
  | "plain"
  | "cursor-mdc"
  | "json-field"
  | "alma-profile";

/** 写入内部隔离区的原件元数据记录。 */
export interface RulePriorQuarantineRecord {
  version: 1;
  ruleId: RuleFileId;
  targetPath: string;
  normalizedTargetPath: string;
  carrier: QuarantineRuleCarrier;
  jsonField?: string;
  baselineIno: number;
  baselineSize: number;
  baselineRawSha256: string;
  baselineMode: number;
  writtenSha256: string;
  createdAtMs: number;
  priorFileName: string;
}

/** 隔离原件变化检测结果。 */
export interface DisplacedPriorCheckResult {
  exists: boolean;
  changed: boolean;
  invalid: boolean;
  stat?: fs.Stats;
  bytes?: Buffer;
  sha256?: string;
}

/** 只读检查隔离区发现的迟到写入快照。 */
export type QuarantinedLateWriteSnapshot =
  | { kind: "invalid" }
  | {
      kind: "valid";
      carrier: QuarantineRuleCarrier;
      jsonField?: string;
      targetContent: string;
      hasManagedBlock?: boolean;
      targetFingerprint: string;
    };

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

function targetHashPrefix(normalizedTargetPath: string): string {
  return crypto
    .createHash("sha256")
    .update(normalizedTargetPath)
    .digest("hex")
    .slice(0, 16);
}

function buildHiddenSiblingPath(resolvedPath: string, suffix: string): string {
  const dir = path.dirname(resolvedPath);
  const base = path.basename(resolvedPath);
  return path.join(dir, `.${base}.${process.pid}.${crypto.randomUUID()}.${suffix}`);
}

function computePresentTargetFingerprint(
  carrier: QuarantineRuleCarrier,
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
 * 返回 PromptHub 内部原件隔离区目录路径（位于托管数据目录内、与 `rule-files` 平级，
 * 既不污染用户项目目录，也不混入 SQLite 独占托管的 `rule-files` 目录）。
 *
 * @param rulesDir - PromptHub 规则托管根目录（如 `<userDataPath>/data/rule-files`）
 * @returns 隔离区绝对路径（如 `<userDataPath>/data/.rule-prior-quarantine`）
 * @throws {never} 本函数不主动抛出异常
 */
export function getRulePriorQuarantineDir(rulesDir: string): string {
  const resolvedRulesDir = path.resolve(rulesDir);
  const parentDir = path.dirname(resolvedRulesDir);
  return parentDir === resolvedRulesDir
    ? path.join(resolvedRulesDir, QUARANTINE_DIR_NAME)
    : path.join(parentDir, QUARANTINE_DIR_NAME);
}

function ensurePrivateDirSync(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: QUARANTINE_DIR_MODE });
  const stat = fs.lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    const error = new Error(
      `Rule prior quarantine path is not a regular directory: ${dirPath}`,
    ) as NodeJS.ErrnoException;
    error.code = "ENOTDIR";
    throw error;
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dirPath, QUARANTINE_DIR_MODE);
    } catch {
      // Best-effort directory permission hardening.
    }
  }
}

/** 预先准备好的原件隔离路径信息（在进入改名/放置临界区前完成目录创建与路径计算）。 */
export type PreparedQuarantineTarget =
  | {
      kind: "quarantine";
      quarantinePath: string;
      siblingPath: string;
    }
  | {
      kind: "sibling-fallback";
      siblingPath: string;
    }
  | {
      kind: "error";
      code: string;
      message: string;
    };

/**
 * 在进入替换临界区前预先创建内部隔离区并生成目标隔离路径与同目录回退路径，
 * 使临界区内的改名与排他放置之间无需再做目录创建或哈希计算。
 * 仅在未提供 `rulesDir`、或命中跨挂载点（`EXDEV`）及隔离目录不可写（`EACCES`/`EPERM`/`EROFS`/`ENOSPC`）时允许回退同目录 `.ph-prior`；
 * 其他异常（如同名普通文件占用导致 `EEXIST`/`ENOTDIR`）一律显式返回 `kind: "error"`，绝不静默吞错回退。
 *
 * @param resolvedPath - 外部规则目标绝对路径
 * @param rulesDir - PromptHub 规则托管根目录（可选）
 * @returns 预备好的隔离路径、允许的回退路径或显式错误
 * @throws {never} 本函数不主动抛出异常
 */
export function prepareQuarantineTargetPathSync(
  resolvedPath: string,
  rulesDir?: string,
): PreparedQuarantineTarget {
  const siblingPath = buildHiddenSiblingPath(resolvedPath, "ph-prior");
  if (!rulesDir || rulesDir.trim().length === 0) {
    return { kind: "sibling-fallback", siblingPath };
  }
  try {
    const quarantineDir = getRulePriorQuarantineDir(rulesDir);
    ensurePrivateDirSync(quarantineDir);
    const normalized = normalizeComparableRulePath(resolvedPath);
    const fileName = `${targetHashPrefix(normalized)}-${Date.now()}-${process.pid}-${crypto.randomUUID()}${PRIOR_FILE_SUFFIX}`;
    return {
      kind: "quarantine",
      quarantinePath: path.join(quarantineDir, fileName),
      siblingPath,
    };
  } catch (error) {
    const code = getFsErrorCode(error) ?? "ERR";
    if (QUARANTINE_FALLBACK_ERROR_CODES.has(code)) {
      return { kind: "sibling-fallback", siblingPath };
    }
    return {
      kind: "error",
      code,
      message:
        error instanceof Error
          ? error.message
          : `Failed to prepare rule prior quarantine directory (${code})`,
    };
  }
}

/**
 * 原子将原件挪入 PromptHub 内部隔离区（同卷单步 `renameSync`，保留原 inode 且不污染目标目录）；
 * 仅在未提供 `rulesDir`、或命中跨挂载点（`EXDEV`）及隔离目录不可写（`EACCES`/`EPERM`/`EROFS`/`ENOSPC`）时回退同目录隐藏文件 `.ph-prior`。
 *
 * @param resolvedPath - 外部规则目标绝对路径
 * @param rulesDirOrPrepared - PromptHub 规则托管根目录或预备好的隔离路径
 * @returns 原子捕获结果（含是否位于内部隔离区）
 * @throws {never} 本函数不主动抛出异常
 */
export function captureTargetToQuarantineOrSiblingSync(
  resolvedPath: string,
  rulesDirOrPrepared?: string | PreparedQuarantineTarget,
):
  | {
      ok: true;
      displacedPath: string;
      isQuarantined: boolean;
    }
  | {
      ok: false;
      code: string;
      message?: string;
    } {
  const prepared =
    typeof rulesDirOrPrepared === "string"
      ? prepareQuarantineTargetPathSync(resolvedPath, rulesDirOrPrepared)
      : rulesDirOrPrepared
        ? rulesDirOrPrepared
        : prepareQuarantineTargetPathSync(resolvedPath, undefined);

  if (prepared.kind === "error") {
    return {
      ok: false,
      code: prepared.code,
      message: prepared.message,
    };
  }

  if (prepared.kind === "quarantine") {
    try {
      fs.renameSync(resolvedPath, prepared.quarantinePath);
      return {
        ok: true,
        displacedPath: prepared.quarantinePath,
        isQuarantined: true,
      };
    } catch (error) {
      const code = getFsErrorCode(error) ?? "ERR";
      if (code === "ENOENT" || !QUARANTINE_FALLBACK_ERROR_CODES.has(code)) {
        return { ok: false, code };
      }
    }
  }

  try {
    fs.renameSync(resolvedPath, prepared.siblingPath);
    return {
      ok: true,
      displacedPath: prepared.siblingPath,
      isQuarantined: false,
    };
  } catch (error) {
    return {
      ok: false,
      code: getFsErrorCode(error) ?? "ERR",
    };
  }
}

/**
 * 为已挪入内部隔离区的原件原子写入元数据描述文件，用于后续发布后与重开规则库时的迟到写入检测与恢复。
 *
 * @param priorPath - 隔离原件绝对路径
 * @param record - 隔离原件元数据
 * @throws {never} 写元数据失败时静默返回 false，不影响已落盘原件的物理保全
 */
export function writePriorQuarantineMetaSync(
  priorPath: string,
  record: RulePriorQuarantineRecord,
): boolean {
  const metaPath = `${priorPath}${META_FILE_SUFFIX}`;
  const tempMetaPath = `${metaPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempMetaPath, JSON.stringify(record), {
      encoding: "utf8",
      flag: "wx",
      mode: QUARANTINE_META_MODE,
    });
    fs.renameSync(tempMetaPath, metaPath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tempMetaPath);
    } catch {
      // Ignore cleanup error.
    }
    return false;
  }
}

/**
 * 清理指定隔离原件对应的元数据文件。
 *
 * @param priorPath - 隔离原件绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function removePriorQuarantineMetaSync(priorPath: string): void {
  try {
    fs.unlinkSync(`${priorPath}${META_FILE_SUFFIX}`);
  } catch {
    // Ignore cleanup error.
  }
}

/**
 * 精确检测被挪走的原件是否已偏离基线（包括外部进程通过提前打开的旧文件描述符进行的原地写入）。
 *
 * @param priorPath - 隔离原件绝对路径
 * @param baseline - 原始基线（`ino`/`size`/`rawSha256`）
 * @returns 原件存在性、是否发生变化及读取到的最新字节
 * @throws {never} 本函数不主动抛出异常
 */
export function inspectDisplacedPriorSync(
  priorPath: string,
  baseline: { ino: number; size: number; rawSha256: string },
): DisplacedPriorCheckResult {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(priorPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { exists: false, changed: false, invalid: false };
    }
    return { exists: true, changed: false, invalid: true };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, changed: false, invalid: true, stat };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(priorPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { exists: false, changed: false, invalid: false };
    }
    return { exists: true, changed: false, invalid: true, stat };
  }

  const sha256 = computeRawSha256(bytes);
  const changed =
    stat.ino !== baseline.ino ||
    stat.size !== baseline.size ||
    sha256 !== baseline.rawSha256;

  return {
    exists: true,
    changed,
    invalid: false,
    stat,
    bytes,
    sha256,
  };
}

/**
 * 将被挪走的原件无损归位回目标路径（优先同 inode `linkSync` + `unlinkSync`，绝不覆盖目标处已出现的更新文件）。
 * 若目标处已存在更新文件（`newer-exists`）或归位失败（`failed`），本函数**绝不删除** `displacedPath`，
 * 交由调用方统一走转存 `recovered/` 或隔离区宽限期保留策略。
 *
 * @param displacedPath - 隔离原件路径
 * @param resolvedPath - 目标规则绝对路径
 * @param originalMode - 原文件权限位（可选）
 * @returns 归位状态
 * @throws {never} 本函数不主动抛出异常
 */
export function restoreDisplacedFileSync(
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
        return "newer-exists";
      } catch (statError) {
        if (isNotFoundError(statError)) {
          try {
            fs.renameSync(displacedPath, resolvedPath);
            if (process.platform !== "win32" && originalMode !== undefined) {
              try {
                fs.chmodSync(resolvedPath, originalMode);
              } catch {
                // Best-effort mode restore.
              }
            }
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

/** 换下当前目标文件时的隔离区保全上下文（防止恢复原件 A 时删除正被编辑器 B 打开的新文件）。 */
export interface QuarantineReplacedTargetContext {
  rulesDir?: string;
  ruleId: RuleFileId;
  carrier: QuarantineRuleCarrier;
  jsonField?: string;
}

/** 撤回刚写入目标并归位原件的结构化结果。 */
export type ReclaimWrittenTargetResult =
  | { status: "restored" }
  | { status: "target-changed" }
  | { status: "failed"; code?: string; reason?: string }
  | { status: "quarantine-error"; code: string; message: string };

/**
 * 安全撤回 PromptHub 刚写入的新目标文件并无损归位原件：
 * - 准备或移入内部隔离目录时严格遵守错误码回退限制（仅未传 `rulesDir`、`EXDEV`/`EACCES`/`EPERM`/`EROFS`/`ENOSPC` 允许回退同目录 `.ph-rollback`）；
 *   遇到非约定隔离目录异常（如同名普通文件占位触发 `EEXIST`/`ENOTDIR`）时，绝不降级删除目标文件，原地保留可恢复目标并返回 `quarantine-error`；
 * - 仅在 `resolvedPath` 当前仍严格匹配 `writtenSha256`（经过挪移二次校验确认未被第三方替换）时，
 *   才将 `displacedPath`（保持原 inode）归位回 `resolvedPath`；若目标已被第三方改写或删除，绝不覆盖；
 * - 若被换下的目标文件在挪移窗口内收到其他编辑器（如编辑器 B）的写入且归位受阻于新文件（如进程 C 占用返回 `EEXIST`），
 *   连同元数据原子转存至 `.prior-quarantine/recovered/` 永久保留（保持原 inode 与链接数），确认已有可读副本前绝不清理；
 * - 若被换下的目标文件位于内部隔离区且尚未变化，写入 `writtenSha256: ""` 的仅归档元数据保留完整宽限期，绝不提前删除。
 *
 * @param params - 目标路径、已写入摘要、隔离原件信息及可选被换下文件保全上下文
 * @returns 结构化归位结果
 * @throws {never} 本函数不主动抛出异常
 */
export async function reclaimWrittenTargetAndRestorePrior(params: {
  resolvedPath: string;
  writtenSha256: string;
  displacedPath: string | null;
  displacedMode?: number;
  quarantineReplaced?: QuarantineReplacedTargetContext;
}): Promise<ReclaimWrittenTargetResult> {
  let currentStat: fs.Stats;
  try {
    currentStat = fs.lstatSync(params.resolvedPath);
  } catch (statError) {
    if (isNotFoundError(statError)) {
      return { status: "target-changed" };
    }
    const code = getFsErrorCode(statError) ?? "ERR";
    return {
      status: "failed",
      code,
      reason:
        statError instanceof Error
          ? statError.message
          : `Failed to stat target file before rollback (${code})`,
    };
  }
  if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
    return { status: "target-changed" };
  }

  let currentBytes: Buffer;
  try {
    currentBytes = fs.readFileSync(params.resolvedPath);
  } catch (readError) {
    if (isNotFoundError(readError)) {
      return { status: "target-changed" };
    }
    const code = getFsErrorCode(readError) ?? "ERR";
    return {
      status: "failed",
      code,
      reason:
        readError instanceof Error
          ? readError.message
          : `Failed to read target file before rollback (${code})`,
    };
  }
  if (computeRawSha256(currentBytes) !== params.writtenSha256) {
    return { status: "target-changed" };
  }

  const preparedReplaced: PreparedQuarantineTarget = params.quarantineReplaced
    ?.rulesDir
    ? prepareQuarantineTargetPathSync(
        params.resolvedPath,
        params.quarantineReplaced.rulesDir,
      )
    : {
        kind: "sibling-fallback",
        siblingPath: buildHiddenSiblingPath(params.resolvedPath, "ph-rollback"),
      };
  if (preparedReplaced.kind === "error") {
    return {
      status: "quarantine-error",
      code: preparedReplaced.code,
      message: preparedReplaced.message,
    };
  }

  const capturedReplaced = captureTargetToQuarantineOrSiblingSync(
    params.resolvedPath,
    preparedReplaced,
  );
  if ("code" in capturedReplaced) {
    if (capturedReplaced.code === "ENOENT") {
      return { status: "target-changed" };
    }
    return {
      status: "quarantine-error",
      code: capturedReplaced.code,
      message:
        capturedReplaced.message ??
        `Failed to move replaced target into rule prior quarantine (${capturedReplaced.code})`,
    };
  }

  const scrapPath = capturedReplaced.displacedPath;
  const keepReplacedInQuarantine =
    capturedReplaced.isQuarantined && Boolean(params.quarantineReplaced);
  let scrapOwnershipTransferred = false;

  const buildReplacedRecord = (
    stat: fs.Stats | undefined,
  ): RulePriorQuarantineRecord | undefined => {
    if (!params.quarantineReplaced) {
      return undefined;
    }
    // `writtenSha256: ""` 表示此文件是被恢复/回滚换下的副本：若已收到或后续收到其他编辑器（如编辑器 B）的迟到写入，
    // 绝不反过来覆盖目标路径上的文件，而是转存 `.prior-quarantine/recovered/` 永久保留双方内容。
    return {
      version: 1,
      ruleId: params.quarantineReplaced.ruleId,
      targetPath: params.resolvedPath,
      normalizedTargetPath: normalizeComparableRulePath(params.resolvedPath),
      carrier: params.quarantineReplaced.carrier,
      ...(params.quarantineReplaced.jsonField
        ? { jsonField: params.quarantineReplaced.jsonField }
        : {}),
      baselineIno: stat?.ino ?? currentStat.ino,
      baselineSize: stat?.size ?? currentStat.size,
      baselineRawSha256: params.writtenSha256,
      baselineMode: (stat?.mode ?? currentStat.mode) & PERMISSION_BITS_MASK,
      writtenSha256: "",
      createdAtMs: Date.now(),
      priorFileName: path.basename(scrapPath),
    };
  };

  const preserveChangedScrap = (stat: fs.Stats | undefined): void => {
    const record = buildReplacedRecord(stat);
    const archivedPath = preserveLateWriteToRecoveredDirSync(
      params.quarantineReplaced?.rulesDir,
      scrapPath,
      record,
    );
    if (archivedPath) {
      scrapOwnershipTransferred = true;
      return;
    }
    if (keepReplacedInQuarantine && record) {
      writePriorQuarantineMetaSync(scrapPath, record);
    }
    // 已确认包含外部新写入时，即使转存失败也绝不在 finally 删除原文件。
    scrapOwnershipTransferred = true;
  };

  const retainUnchangedScrap = (stat: fs.Stats): void => {
    if (keepReplacedInQuarantine) {
      const record = buildReplacedRecord(stat);
      if (record) {
        writePriorQuarantineMetaSync(scrapPath, record);
      }
      scrapOwnershipTransferred = true;
      return;
    }
    const finalScrapCheck = inspectDisplacedPriorSync(scrapPath, {
      ino: stat.ino,
      size: stat.size,
      rawSha256: params.writtenSha256,
    });
    if (finalScrapCheck.changed || finalScrapCheck.invalid) {
      preserveChangedScrap(finalScrapCheck.stat ?? stat);
    }
  };

  try {
    let scrapStat: fs.Stats;
    let scrapBytes: Buffer;
    try {
      scrapStat = fs.lstatSync(scrapPath);
      scrapBytes = fs.readFileSync(scrapPath);
    } catch (readError) {
      if (isNotFoundError(readError)) {
        scrapOwnershipTransferred = true;
        return { status: "target-changed" };
      }
      // 无法安全确认被换下文件未变化时绝不删除，保留供排查或对账。
      preserveChangedScrap(undefined);
      const code = getFsErrorCode(readError) ?? "ERR";
      return {
        status: "failed",
        code,
        reason:
          readError instanceof Error
            ? readError.message
            : "failed to inspect replaced target",
      };
    }

    const scrapMode = scrapStat.mode & PERMISSION_BITS_MASK;
    if (
      scrapStat.isSymbolicLink() ||
      !scrapStat.isFile() ||
      computeRawSha256(scrapBytes) !== params.writtenSha256
    ) {
      const putBack = restoreDisplacedFileSync(
        scrapPath,
        params.resolvedPath,
        scrapMode,
      );
      if (putBack === "restored") {
        scrapOwnershipTransferred = true;
        return { status: "target-changed" };
      }
      // 归位受阻（例如进程 C 已在原路径放置更新文件）：保留原 inode 并连同元数据转存 recovered/，绝不删除 B 的新内容。
      preserveChangedScrap(scrapStat);
      return { status: "target-changed" };
    }

    if (!params.displacedPath) {
      retainUnchangedScrap(scrapStat);
      return { status: "restored" };
    }

    const restoreOutcome = restoreDisplacedFileSync(
      params.displacedPath,
      params.resolvedPath,
      params.displacedMode,
    );
    if (restoreOutcome === "restored") {
      retainUnchangedScrap(scrapStat);
      return { status: "restored" };
    }
    if (restoreOutcome === "newer-exists") {
      retainUnchangedScrap(scrapStat);
      return { status: "target-changed" };
    }

    // 归位原件失败时，尝试把刚挪走的 scrapPath 放回；若放回也受阻，按是否已变化分别转存 recovered/ 或留在隔离区，绝不删除。
    const putBack = restoreDisplacedFileSync(
      scrapPath,
      params.resolvedPath,
      scrapMode,
    );
    if (putBack === "restored") {
      scrapOwnershipTransferred = true;
      return { status: "failed", reason: "failed to restore prior target" };
    }
    const postCheck = inspectDisplacedPriorSync(scrapPath, {
      ino: scrapStat.ino,
      size: scrapStat.size,
      rawSha256: params.writtenSha256,
    });
    if (postCheck.changed || postCheck.invalid) {
      preserveChangedScrap(postCheck.stat ?? scrapStat);
    } else {
      retainUnchangedScrap(scrapStat);
    }
    return {
      status: "failed",
      reason: "failed to restore prior or replaced target",
    };
  } finally {
    if (!scrapOwnershipTransferred) {
      if (keepReplacedInQuarantine) {
        const fallbackRecord = buildReplacedRecord(undefined);
        if (fallbackRecord) {
          writePriorQuarantineMetaSync(scrapPath, fallbackRecord);
        }
      } else {
        const finalCheck = inspectDisplacedPriorSync(scrapPath, {
          ino: currentStat.ino,
          size: currentStat.size,
          rawSha256: params.writtenSha256,
        });
        if (finalCheck.exists && !finalCheck.changed && !finalCheck.invalid) {
          await fsp.rm(scrapPath, { force: true }).catch(() => undefined);
        }
      }
    }
  }
}

/**
 * 统一处理无法归位回目标路径的被挪走原件（适用于排他放置 `EEXIST` 冲突退出、写库失败且目标已被第三方修改等场景）：
 * - 若原件已发生变化，直接转存 `.prior-quarantine/recovered/` 永久保留；
 * - 若原件尚未变化且位于内部隔离区（`isQuarantined === true`），绝不提前 `rm`，而是写入 `writtenSha256: ""` 的仅归档元数据保留原 inode（`nlink >= 1`）享受完整宽限期，后续迟到写入自动归档且绝不反盖目标路径上的新文件；
 * - 仅对跨挂载点/不可写回退产生的同目录 `.ph-prior` 且确认未变化时执行清理。
 *
 * @param params - 隔离原件路径、是否处于隔离区及元数据
 * @throws {never} 本函数不主动抛出异常
 */
export async function retainOrCleanupUnrestorablePrior(params: {
  displacedPath: string;
  isQuarantined: boolean;
  rulesDir?: string;
  baseline: { ino: number; size: number; rawSha256: string };
  record: RulePriorQuarantineRecord;
}): Promise<void> {
  const check = inspectDisplacedPriorSync(params.displacedPath, params.baseline);
  if (!check.exists) {
    removePriorQuarantineMetaSync(params.displacedPath);
    return;
  }
  if (check.changed) {
    preserveLateWriteToRecoveredDirSync(params.rulesDir, params.displacedPath, {
      ...params.record,
      writtenSha256: "",
    });
    return;
  }
  if (params.isQuarantined) {
    // 保留在内部隔离区供宽限期内对账，标记 writtenSha256: ""（仅归档，绝不反盖更新的目标文件）。
    writePriorQuarantineMetaSync(params.displacedPath, {
      ...params.record,
      writtenSha256: "",
    });
    return;
  }
  await fsp.rm(params.displacedPath, { force: true }).catch(() => undefined);
  removePriorQuarantineMetaSync(params.displacedPath);
}

/**
 * 将无法直接归位回原路径（因原路径同时被第三方改写或删除）的迟到写入原件转存到内部永久可恢复目录，绝不静默丢弃。
 *
 * @param rulesDir - 规则托管根目录
 * @param priorPath - 含迟到写入的隔离原件路径
 * @param record - 对应元数据
 * @returns 可恢复目录内的新路径（失败返回 `null`）
 * @throws {never} 本函数不主动抛出异常
 */
export function preserveLateWriteToRecoveredDirSync(
  rulesDir: string | undefined,
  priorPath: string,
  record?: RulePriorQuarantineRecord,
): string | null {
  if (!rulesDir || rulesDir.trim().length === 0) {
    return null;
  }
  try {
    const recoveredDir = path.join(
      getRulePriorQuarantineDir(rulesDir),
      RECOVERED_SUBDIR_NAME,
    );
    ensurePrivateDirSync(recoveredDir);
    const destName = `${path.basename(priorPath, PRIOR_FILE_SUFFIX)}.recovered${PRIOR_FILE_SUFFIX}`;
    const destPath = path.join(recoveredDir, destName);
    try {
      fs.renameSync(priorPath, destPath);
    } catch (renameError) {
      if (getFsErrorCode(renameError) !== "EXDEV") {
        throw renameError;
      }
      // 跨卷场景：以排他方式复制并核验新副本可读且字节完整后，再清理源路径。
      fs.copyFileSync(priorPath, destPath, fs.constants.COPYFILE_EXCL);
      const srcBytes = fs.readFileSync(priorPath);
      const dstBytes = fs.readFileSync(destPath);
      if (computeRawSha256(srcBytes) !== computeRawSha256(dstBytes)) {
        try {
          fs.unlinkSync(destPath);
        } catch {
          // Ignore cleanup error.
        }
        return null;
      }
      try {
        fs.unlinkSync(priorPath);
      } catch {
        // Ignore source cleanup error after verified copy.
      }
    }
    if (!fs.existsSync(destPath)) {
      return null;
    }
    if (record) {
      writePriorQuarantineMetaSync(destPath, {
        ...record,
        writtenSha256: "",
        priorFileName: destName,
      });
    }
    removePriorQuarantineMetaSync(priorPath);
    return destPath;
  } catch {
    return null;
  }
}

function parseQuarantineRecord(
  metaPath: string,
): RulePriorQuarantineRecord | null {
  try {
    const raw = fs.readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RulePriorQuarantineRecord>;
    if (
      parsed.version !== 1 ||
      typeof parsed.ruleId !== "string" ||
      typeof parsed.targetPath !== "string" ||
      typeof parsed.normalizedTargetPath !== "string" ||
      typeof parsed.carrier !== "string" ||
      typeof parsed.baselineIno !== "number" ||
      typeof parsed.baselineSize !== "number" ||
      typeof parsed.baselineRawSha256 !== "string" ||
      typeof parsed.baselineMode !== "number" ||
      typeof parsed.writtenSha256 !== "string" ||
      typeof parsed.createdAtMs !== "number" ||
      typeof parsed.priorFileName !== "string"
    ) {
      return null;
    }
    return parsed as RulePriorQuarantineRecord;
  } catch {
    return null;
  }
}

function listQuarantineEntriesForTarget(
  rulesDir: string,
  targetPath: string,
  ruleId: RuleFileId,
): Array<{
  metaPath: string;
  priorPath: string;
  record: RulePriorQuarantineRecord;
}> {
  const quarantineDir = getRulePriorQuarantineDir(rulesDir);
  let names: string[];
  try {
    names = fs.readdirSync(quarantineDir);
  } catch {
    return [];
  }

  const normalized = normalizeComparableRulePath(targetPath);
  const prefix = `${targetHashPrefix(normalized)}-`;
  const matched: Array<{
    metaPath: string;
    priorPath: string;
    record: RulePriorQuarantineRecord;
  }> = [];

  for (const name of names) {
    if (!name.endsWith(META_FILE_SUFFIX)) {
      continue;
    }
    if (!name.startsWith(prefix)) {
      continue;
    }
    const metaPath = path.join(quarantineDir, name);
    const record = parseQuarantineRecord(metaPath);
    if (!record) {
      continue;
    }
    if (
      record.normalizedTargetPath !== normalized &&
      record.ruleId !== ruleId
    ) {
      continue;
    }
    const priorPath = path.join(quarantineDir, record.priorFileName);
    matched.push({ metaPath, priorPath, record });
  }

  matched.sort((left, right) => right.record.createdAtMs - left.record.createdAtMs);
  return matched;
}

function parseLateWriteBytesForCarrier(
  bytes: Buffer,
  record: RulePriorQuarantineRecord,
): QuarantinedLateWriteSnapshot {
  let rawText: string;
  try {
    rawText = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return { kind: "invalid" };
  }

  if (record.carrier === "alma-profile") {
    const parsed = parseAlmaProfileRawText(rawText);
    if (parsed.invalid || parsed.content === null) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      carrier: record.carrier,
      targetContent: parsed.content,
      hasManagedBlock: parsed.hasManagedBlock,
      targetFingerprint: computePresentTargetFingerprint(
        record.carrier,
        parsed.content,
        parsed.hasManagedBlock,
      ),
    };
  }

  if (record.carrier === "json-field" && record.jsonField) {
    const parsed = parseJsonFieldRuleRawText(rawText, record.jsonField);
    if (parsed.invalid || parsed.content === null) {
      return { kind: "invalid" };
    }
    return {
      kind: "valid",
      carrier: record.carrier,
      jsonField: record.jsonField,
      targetContent: parsed.content,
      targetFingerprint: computePresentTargetFingerprint(
        record.carrier,
        parsed.content,
      ),
    };
  }

  return {
    kind: "valid",
    carrier: record.carrier,
    targetContent: rawText,
    targetFingerprint: computePresentTargetFingerprint(record.carrier, rawText),
  };
}

/**
 * 严格只读检测内部隔离区是否存在已发生迟到写入的原件（用于 `readRuleContent(..., { readonly: true })`，零写盘、零写库）。
 *
 * @param rulesDir - PromptHub 规则托管根目录
 * @param meta - 规则元数据
 * @returns 若发现尚未归位的迟到写入则返回其解析快照，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function inspectQuarantinedLateWriteReadonly(
  rulesDir: string,
  meta: StoredRuleMeta,
): QuarantinedLateWriteSnapshot | null {
  if (!meta.targetPath) {
    return null;
  }
  const entries = listQuarantineEntriesForTarget(
    rulesDir,
    meta.targetPath,
    meta.id,
  );
  if (entries.length === 0) {
    return null;
  }

  let currentDiskSha256: string | null = null;
  try {
    const stat = fs.lstatSync(meta.targetPath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      currentDiskSha256 = computeRawSha256(fs.readFileSync(meta.targetPath));
    }
  } catch {
    currentDiskSha256 = null;
  }

  for (const entry of entries) {
    const check = inspectDisplacedPriorSync(entry.priorPath, {
      ino: entry.record.baselineIno,
      size: entry.record.baselineSize,
      rawSha256: entry.record.baselineRawSha256,
    });
    if (!check.exists || check.invalid || !check.changed || !check.bytes) {
      continue;
    }
    if (currentDiskSha256 !== entry.record.writtenSha256) {
      continue;
    }
    return parseLateWriteBytesForCarrier(check.bytes, entry.record);
  }
  return null;
}

/**
 * 对账并恢复指定规则在内部隔离区内的历史原件：
 * - 若任意隔离原件在保存返回后收到了外部旧文件描述符的迟到写入，自动在核验磁盘未被他人改写的前提下无损归位回目标路径（或转存至 `recovered/` 永久保留）；
 * - 对宽限期内仍未变化的原件继续保留；仅对超出宽限期或超过每目标保留上限且二次核验仍未变化的陈旧原件执行清理。
 *
 * @param rulesDir - PromptHub 规则托管根目录
 * @param meta - 规则元数据
 * @returns 是否将迟到写入归位回了目标文件
 * @throws {never} 本函数不主动抛出异常
 */
export async function reconcileQuarantinedPriorsForRule(
  rulesDir: string,
  meta: StoredRuleMeta,
): Promise<{ restoredLateWrite: boolean }> {
  if (!meta.targetPath) {
    return { restoredLateWrite: false };
  }
  const entries = listQuarantineEntriesForTarget(
    rulesDir,
    meta.targetPath,
    meta.id,
  );
  if (entries.length === 0) {
    return { restoredLateWrite: false };
  }

  const resolvedTarget = path.resolve(meta.targetPath);
  const now = Date.now();
  let restoredLateWrite = false;

  for (const entry of entries) {
    const check = inspectDisplacedPriorSync(entry.priorPath, {
      ino: entry.record.baselineIno,
      size: entry.record.baselineSize,
      rawSha256: entry.record.baselineRawSha256,
    });

    if (!check.exists) {
      removePriorQuarantineMetaSync(entry.priorPath);
      continue;
    }
    if (check.invalid) {
      continue;
    }

    if (check.changed) {
      if (!restoredLateWrite && entry.record.writtenSha256.length > 0) {
        const outcome = await reclaimWrittenTargetAndRestorePrior({
          resolvedPath: resolvedTarget,
          writtenSha256: entry.record.writtenSha256,
          displacedPath: entry.priorPath,
          displacedMode: entry.record.baselineMode,
          quarantineReplaced: {
            rulesDir,
            ruleId: entry.record.ruleId,
            carrier: entry.record.carrier,
            jsonField: entry.record.jsonField,
          },
        });
        if (outcome.status === "restored") {
          removePriorQuarantineMetaSync(entry.priorPath);
          restoredLateWrite = true;
          continue;
        }
        if (outcome.status === "quarantine-error") {
          // 隔离目录出现非约定异常时原地保留当前目标与本隔离原件，绝不误删。
          continue;
        }
      }
      // 目标路径已被更新或已有更新的迟到写入归位，绝不丢弃此份迟到写入，转存永久可恢复目录。
      preserveLateWriteToRecoveredDirSync(
        rulesDir,
        entry.priorPath,
        entry.record,
      );
      continue;
    }

    // 宽限期（10 分钟）内绝不因条数上限提前清理未变化原件，防止连续保存破坏外部已打开的旧 inode。
    const ageMs = now - entry.record.createdAtMs;
    if (ageMs < PRIOR_QUARANTINE_RETENTION_MS) {
      continue;
    }

    // 清理超过宽限期的陈旧原件前做最后一次核验，绝不删掉刚收到迟到写入或无法核验的文件。
    const recheck = inspectDisplacedPriorSync(entry.priorPath, {
      ino: entry.record.baselineIno,
      size: entry.record.baselineSize,
      rawSha256: entry.record.baselineRawSha256,
    });
    if (recheck.invalid) {
      continue;
    }
    if (recheck.changed) {
      preserveLateWriteToRecoveredDirSync(
        rulesDir,
        entry.priorPath,
        entry.record,
      );
      continue;
    }
    await fsp.rm(entry.priorPath, { force: true }).catch(() => undefined);
    removePriorQuarantineMetaSync(entry.priorPath);
  }

  return { restoredLateWrite };
}
