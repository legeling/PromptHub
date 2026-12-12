import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import {
  assertInsideBackupRoot,
  assertSafeSegment,
  isCanonicalAbsolutePath,
  isSafeSegment,
  lstatOrNull,
  normalizeTargetKey,
  sha256HexBuffer,
} from "./agent-config-backup-fs";
import {
  createManagedAgentConfigBackup,
  verifyManagedAgentConfigBackupIntegrity,
  type AgentConfigEncryption,
} from "./agent-config-backup-store";
import {
  classifyPromptHubArtifactFile,
  DEFAULT_STALE_TEMP_AGE_MS,
  MAX_MIGRATABLE_ARTIFACT_BYTES,
  type LegacyPromptHubArtifactCategory,
} from "./agent-legacy-artifact-classification";
import {
  assertValidScanDirectoryPath,
  buildLegacyArtifactEntryId,
  ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
  ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED,
  ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
  ERR_LEGACY_ARTIFACT_DELETE_FAILED,
  ERR_LEGACY_ARTIFACT_MISSING,
  ERR_LEGACY_ARTIFACT_MODIFIED,
  ERR_LEGACY_ARTIFACT_NOT_FOUND,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  ERR_LEGACY_ARTIFACT_PROTECTED,
  ERR_LEGACY_ARTIFACT_SIZE_INVALID,
  hasExcludedDirectorySegment,
  isFilesystemRootPath,
  requireNonNegativeSafeInteger,
  SIBLING_PREFIX_CONNECTOR,
  type LegacyPromptHubArtifactEntry,
  type LegacyPromptHubArtifactPreviewResult,
} from "./agent-legacy-artifact-scan";

export {
  ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
  ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED,
  ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
  ERR_LEGACY_ARTIFACT_DELETE_FAILED,
  ERR_LEGACY_ARTIFACT_MISSING,
  ERR_LEGACY_ARTIFACT_MODIFIED,
  ERR_LEGACY_ARTIFACT_NOT_FOUND,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  ERR_LEGACY_ARTIFACT_PROTECTED,
  ERR_LEGACY_ARTIFACT_SIZE_INVALID,
  isFilesystemRootPath,
  isHomeOrAncestorPath,
  previewLegacyPromptHubArtifacts,
  resolveDefaultBuiltinAgentScanTargets,
  type AgentLegacyScanRootInput,
  type LegacyArtifactScanTarget,
  type LegacyArtifactScopeKind,
  type LegacyPromptHubArtifactCategorySummary,
  type LegacyPromptHubArtifactEntry,
  type LegacyPromptHubArtifactPreviewResult,
  type ScanLegacyPromptHubArtifactsOptions,
} from "./agent-legacy-artifact-scan";

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

export interface ExecuteLegacyPromptHubArtifactPlanOptions {
  preview: LegacyPromptHubArtifactPreviewResult;
  backupRoot: string;
  selectedEntryIds?: string[];
  allowedScanRoots?: string[];
  allowedExternalMcpPaths?: string[];
  migrationBackupMode?: "plain" | "encrypted";
  encryption?: AgentConfigEncryption;
  staleTempAgeMs?: number;
  dryRun?: boolean;
  now?: Date;
}

export type LegacyArtifactExecutionStatus =
  | "migrated"
  | "deleted"
  | "planned"
  | "rejected"
  | "skipped"
  | "failed";

export interface LegacyArtifactExecutionItemResult {
  entryId: string;
  filePath: string | null;
  agentId: string | null;
  category: LegacyPromptHubArtifactCategory | null;
  status: LegacyArtifactExecutionStatus;
  freedBytes: number;
  centralBackupId: string | null;
  centralBackupPath: string | null;
  centralBackupDeduplicated: boolean;
  sha256: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface ExecuteLegacyPromptHubArtifactPlanResult {
  dryRun: boolean;
  executedAt: string;
  migratedCount: number;
  deletedCount: number;
  plannedCount: number;
  rejectedCount: number;
  skippedCount: number;
  failedCount: number;
  freedBytes: number;
  results: LegacyArtifactExecutionItemResult[];
}

function buildAllowedScanRootKeys(
  allowedScanRoots: string[] | undefined,
): Set<string> {
  const keys = new Set<string>();
  if (!allowedScanRoots) {
    return keys;
  }
  for (const root of allowedScanRoots) {
    const valid = assertValidScanDirectoryPath(root);
    keys.add(normalizeTargetKey(valid));
  }
  return keys;
}

interface AuthorizedExternalMcpScope {
  dirKey: string;
  filePrefix: string;
}

function buildAllowedExternalMcpScopes(
  allowedExternalMcpPaths: string[] | undefined,
): AuthorizedExternalMcpScope[] {
  if (!allowedExternalMcpPaths || allowedExternalMcpPaths.length === 0) {
    return [];
  }
  const scopes: AuthorizedExternalMcpScope[] = [];
  for (const mcpPath of allowedExternalMcpPaths) {
    if (!isCanonicalAbsolutePath(mcpPath)) {
      throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    }
    const mcpDir = path.dirname(mcpPath);
    if (isFilesystemRootPath(mcpDir)) {
      throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    }
    const baseName = path.basename(mcpPath);
    scopes.push({
      dirKey: normalizeTargetKey(mcpDir),
      filePrefix: `${baseName}${SIBLING_PREFIX_CONNECTOR}`,
    });
  }
  return scopes;
}

function isPathAuthorizedByScanRoots(
  entry: LegacyPromptHubArtifactEntry,
  allowedRootKeys: Set<string>,
  allowedExternalMcpScopes: AuthorizedExternalMcpScope[],
): boolean {
  if (
    !isSafeSegment(entry.agentId) ||
    !isCanonicalAbsolutePath(entry.scanRoot) ||
    isFilesystemRootPath(entry.scanRoot) ||
    !isCanonicalAbsolutePath(entry.filePath)
  ) {
    return false;
  }
  // 校验 entryId 与 (agentId, filePath) 绑定关系，阻断保留原 ID 篡改目标路径的替换攻击
  if (entry.entryId !== buildLegacyArtifactEntryId(entry.agentId, entry.filePath)) {
    return false;
  }
  try {
    assertInsideBackupRoot(entry.scanRoot, entry.filePath);
  } catch {
    return false;
  }
  if (entry.filePath === entry.scanRoot) {
    return false;
  }
  if (hasExcludedDirectorySegment(entry.scanRoot, entry.filePath)) {
    return false;
  }

  const scanRootKey = normalizeTargetKey(entry.scanRoot);
  let authorized = allowedRootKeys.has(scanRootKey);
  if (!authorized && allowedExternalMcpScopes.length > 0) {
    const parentDirKey = normalizeTargetKey(path.dirname(entry.filePath));
    const baseName = path.basename(entry.filePath);
    if (parentDirKey === scanRootKey) {
      for (const scope of allowedExternalMcpScopes) {
        if (
          scope.dirKey === parentDirKey &&
          baseName.startsWith(scope.filePrefix)
        ) {
          authorized = true;
          break;
        }
      }
    }
  }
  if (!authorized) {
    return false;
  }

  if (hasUnsafeEnvironmentRootSymlink(entry.filePath)) {
    return false;
  }
  return true;
}

/**
 * 校验并按句柄实读原文件，确认非软链、文件身份（`dev:ino`）、大小、`mtimeMs` 与内容 `sha256` 均与预期一致。
 *
 * @param filePath - 待核对的原文件绝对路径
 * @param expected - 预期的文件身份、大小、时间戳与内容摘要（可选）
 * @returns 校验通过时返回读取到的字节缓冲区与实时状态；任一项不符返回 `null`
 * @throws {never} 读盘或身份校验失败均返回 `null`
 */
async function readAndVerifyFileIdentityAndHash(
  filePath: string,
  expected: {
    sizeBytes: number;
    mtimeMs: number;
    fileDev: number;
    fileIno: number;
    sha256: string | null;
  },
): Promise<{ buffer: Buffer; sha256: string } | null> {
  const pathStat = await lstatOrNull(filePath);
  if (
    !pathStat ||
    pathStat.isSymbolicLink() ||
    !pathStat.isFile() ||
    pathStat.dev !== expected.fileDev ||
    pathStat.ino !== expected.fileIno ||
    pathStat.size !== expected.sizeBytes ||
    pathStat.mtimeMs !== expected.mtimeMs
  ) {
    return null;
  }

  let openFlags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === "number") {
    openFlags = openFlags | fsConstants.O_NOFOLLOW;
  }
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, openFlags);
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile() ||
      fdStat.dev !== expected.fileDev ||
      fdStat.ino !== expected.fileIno ||
      fdStat.size !== expected.sizeBytes ||
      fdStat.mtimeMs !== expected.mtimeMs
    ) {
      return null;
    }
    const buffer = await handle.readFile();
    if (buffer.length !== expected.sizeBytes) {
      return null;
    }
    const digest = sha256HexBuffer(buffer);
    if (expected.sha256 !== null && digest !== expected.sha256) {
      return null;
    }
    return {
      buffer,
      sha256: digest,
    };
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
  }
}

function makeItemResult(
  partial: Partial<LegacyArtifactExecutionItemResult> & {
    entryId: string;
    status: LegacyArtifactExecutionStatus;
  },
): LegacyArtifactExecutionItemResult {
  return {
    entryId: partial.entryId,
    filePath: partial.filePath ?? null,
    agentId: partial.agentId ?? null,
    category: partial.category ?? null,
    status: partial.status,
    freedBytes: partial.freedBytes ?? 0,
    centralBackupId: partial.centralBackupId ?? null,
    centralBackupPath: partial.centralBackupPath ?? null,
    centralBackupDeduplicated: partial.centralBackupDeduplicated ?? false,
    sha256: partial.sha256 ?? null,
    errorCode: partial.errorCode ?? null,
    errorMessage: partial.errorMessage ?? null,
  };
}

function selectEntriesToExecute(
  preview: LegacyPromptHubArtifactPreviewResult,
  selectedEntryIds: string[] | undefined,
): Array<{
  entryId: string;
  entry: LegacyPromptHubArtifactEntry | null;
}> {
  if (selectedEntryIds === undefined) {
    return preview.entries
      .filter((entry) => entry.actionable)
      .map((entry) => ({
        entryId: entry.entryId,
        entry,
      }));
  }

  const byId = new Map<string, LegacyPromptHubArtifactEntry>();
  for (const entry of preview.entries) {
    byId.set(entry.entryId, entry);
  }

  const seen = new Set<string>();
  const selected: Array<{
    entryId: string;
    entry: LegacyPromptHubArtifactEntry | null;
  }> = [];
  for (const entryId of selectedEntryIds) {
    if (seen.has(entryId)) {
      continue;
    }
    seen.add(entryId);
    selected.push({
      entryId,
      entry: byId.get(entryId) ?? null,
    });
  }
  return selected;
}

function sanitizeExecutionError(error: unknown): {
  code: string;
  message: string;
} {
  if (error instanceof Error) {
    const knownCode = error.message;
    if (/^[A-Z0-9_]{4,80}$/u.test(knownCode)) {
      return {
        code: knownCode,
        message: knownCode,
      };
    }
    return {
      code: ERR_LEGACY_ARTIFACT_DELETE_FAILED,
      message: error.message,
    };
  }
  return {
    code: ERR_LEGACY_ARTIFACT_DELETE_FAILED,
    message: String(error),
  };
}

/**
 * 显式执行预览确认后的历史残留迁移与清理计划（支持 `dryRun` 与按条目 ID 精确勾选）：
 * - 执行前始终按实时文件 `lstat`、静止时间阈值与文件名重新分类，强制硬拒绝 `protected-marker` 与 `active-in-progress`（即便调用方强传 ID 或篡改预览对象）；
 * - `migrate-to-central` 先按原始 `Buffer` 写入集中备份仓库并复验磁盘完整性与 `sha256`，确认落盘后再 `fs.unlink` 删除源文件；若源文件预览后被外部修改或迁入失败，原样保留源文件；
 * - `cleanup-stale-temp` 复验非软链、白名单范围、静止时间阈值与未修改后再删除；单项失败隔离记录，不阻断其余合法项。
 *
 * @param options - 预览快照、集中备份根目录、勾选条目、可选白名单根目录、`dryRun` 与加密器
 * @returns 逐条执行回执与分类计数汇总
 * @throws {Error} 顶层配置参数非法（如 `allowedScanRoots` 含非法路径或时钟非法）时抛出异常
 */
export async function executeLegacyPromptHubArtifactPlan(
  options: ExecuteLegacyPromptHubArtifactPlanOptions,
): Promise<ExecuteLegacyPromptHubArtifactPlanResult> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isSafeInteger(nowMs) || Number.isNaN(nowMs)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }
  // 静止时间阈值仅取可信执行选项或默认 15 分钟安全下限，绝不信任预览对象里被压低的阈值
  const staleTempAgeMs = requireNonNegativeSafeInteger(
    options.staleTempAgeMs ?? DEFAULT_STALE_TEMP_AGE_MS,
    "staleTempAgeMs",
  );
  const dryRun = options.dryRun === true;
  const migrationMode = options.migrationBackupMode ?? "plain";
  const allowedRootKeys = buildAllowedScanRootKeys(options.allowedScanRoots);
  const allowedExternalMcpScopes = buildAllowedExternalMcpScopes(
    options.allowedExternalMcpPaths,
  );
  // 强制要求调用方提供独立非空的可信扫描白名单，缺省或为空一律拒绝执行
  if (allowedRootKeys.size === 0 && allowedExternalMcpScopes.length === 0) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }
  const resolvedBackupRoot = path.resolve(options.backupRoot);
  if (hasUnsafeEnvironmentRootSymlink(resolvedBackupRoot)) {
    throw new Error(ERR_LEGACY_ARTIFACT_PATH_INVALID);
  }

  const selectedItems = selectEntriesToExecute(
    options.preview,
    options.selectedEntryIds,
  );

  const results: LegacyArtifactExecutionItemResult[] = [];
  let migratedCount = 0;
  let deletedCount = 0;
  let plannedCount = 0;
  let rejectedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let freedBytes = 0;

  for (const item of selectedItems) {
    const entry = item.entry;
    if (!entry) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: item.entryId,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_NOT_FOUND,
          errorMessage: ERR_LEGACY_ARTIFACT_NOT_FOUND,
        }),
      );
      continue;
    }

    if (
      !isPathAuthorizedByScanRoots(
        entry,
        allowedRootKeys,
        allowedExternalMcpScopes,
      )
    ) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
        }),
      );
      continue;
    }

    const liveStat = await lstatOrNull(entry.filePath);
    if (!liveStat) {
      skippedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "skipped",
          errorCode: ERR_LEGACY_ARTIFACT_MISSING,
          errorMessage: ERR_LEGACY_ARTIFACT_MISSING,
        }),
      );
      continue;
    }

    if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
        }),
      );
      continue;
    }

    // 永远按磁盘实时文件名与修改时间重新分类，不信任外部传入的预览分类字段
    const liveFileName = path.basename(entry.filePath);
    const liveClassification = classifyPromptHubArtifactFile({
      fileName: liveFileName,
      sizeBytes: liveStat.size,
      mtimeMs: liveStat.mtimeMs,
      nowMs,
      staleTempAgeMs,
    });
    if (!liveClassification) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
          errorMessage: ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH,
        }),
      );
      continue;
    }

    if (liveClassification.category === "protected-marker") {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "protected-marker",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_PROTECTED,
          errorMessage: ERR_LEGACY_ARTIFACT_PROTECTED,
        }),
      );
      continue;
    }

    if (liveClassification.category === "active-in-progress") {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "active-in-progress",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
          errorMessage: ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
        }),
      );
      continue;
    }

    // 硬拒绝原预览中不可操作的条目，防止强传受限条目绕过预览约束
    if (entry.actionable !== true) {
      let rejectCode = ERR_LEGACY_ARTIFACT_CATEGORY_MISMATCH;
      if (entry.category === "protected-marker") {
        rejectCode = ERR_LEGACY_ARTIFACT_PROTECTED;
      } else if (entry.category === "active-in-progress") {
        rejectCode = ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS;
      } else if (entry.reason === "exceeds_size_limit") {
        rejectCode = ERR_LEGACY_ARTIFACT_SIZE_INVALID;
      }
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: entry.category,
          status: "rejected",
          errorCode: rejectCode,
          errorMessage: rejectCode,
        }),
      );
      continue;
    }

    if (
      typeof entry.fileDev !== "number" ||
      typeof entry.fileIno !== "number" ||
      liveStat.dev !== entry.fileDev ||
      liveStat.ino !== entry.fileIno ||
      liveStat.size !== entry.sizeBytes ||
      liveStat.mtimeMs !== entry.mtimeMs
    ) {
      failedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: liveClassification.category,
          status: "failed",
          errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
          errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
        }),
      );
      continue;
    }

    if (liveClassification.category === "migrate-to-central") {
      if (
        !liveClassification.actionable ||
        liveStat.size > MAX_MIGRATABLE_ARTIFACT_BYTES ||
        liveClassification.derivedSourceFileName === null
      ) {
        rejectedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "rejected",
            errorCode: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
            errorMessage: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
          }),
        );
        continue;
      }

      // migrate-to-central 强制要求存在合法非空 sha256，禁止 null 绕过完整性核验
      if (
        typeof entry.sha256 !== "string" ||
        !SHA256_HEX_PATTERN.test(entry.sha256)
      ) {
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
            errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
          }),
        );
        continue;
      }

      const derivedSourcePath = path.join(
        path.dirname(entry.filePath),
        liveClassification.derivedSourceFileName,
      );
      if (
        !isCanonicalAbsolutePath(derivedSourcePath) ||
        hasUnsafeEnvironmentRootSymlink(path.dirname(derivedSourcePath))
      ) {
        rejectedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "rejected",
            errorCode: ERR_LEGACY_ARTIFACT_PATH_INVALID,
            errorMessage: ERR_LEGACY_ARTIFACT_PATH_INVALID,
          }),
        );
        continue;
      }

      const verifiedSource = await readAndVerifyFileIdentityAndHash(
        entry.filePath,
        {
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
          fileDev: entry.fileDev,
          fileIno: entry.fileIno,
          sha256: entry.sha256,
        },
      );
      if (!verifiedSource) {
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
            errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
          }),
        );
        continue;
      }
      const rawBuffer = verifiedSource.buffer;
      const liveSha256 = verifiedSource.sha256;

      if (dryRun) {
        if (
          migrationMode === "encrypted" &&
          (!options.encryption || !options.encryption.isEncryptionAvailable())
        ) {
          failedCount += 1;
          results.push(
            makeItemResult({
              entryId: entry.entryId,
              filePath: entry.filePath,
              agentId: entry.agentId,
              category: "migrate-to-central",
              status: "failed",
              errorCode: "AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE",
              errorMessage: "AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE",
            }),
          );
          continue;
        }
        plannedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "planned",
            freedBytes: liveStat.size,
            sha256: liveSha256,
          }),
        );
        continue;
      }

      try {
        const safeAgentId = assertSafeSegment(entry.agentId);
        // 跳过集中仓库中无元数据摘要的旧版明文去重，确保迁入产出带完整 sha256 的可验证副本
        const written = await createManagedAgentConfigBackup({
          backupRoot: options.backupRoot,
          agentId: safeAgentId,
          sourcePath: derivedSourcePath,
          content: rawBuffer,
          mode: migrationMode,
          encryption: options.encryption,
          allowLegacyDeduplication: false,
          now,
        });
        if (!written) {
          throw new Error(ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED);
        }

        // 必须实读复验集中备份已完整落盘且摘要/字节数一致，再允许删除原遗留文件
        const verifiedStatus = await verifyManagedAgentConfigBackupIntegrity({
          backupRoot: options.backupRoot,
          entry: written,
          encryption: options.encryption,
        });
        if (
          verifiedStatus !== "valid" ||
          written.sha256 !== liveSha256 ||
          written.contentBytes !== rawBuffer.length
        ) {
          throw new Error(ERR_LEGACY_ARTIFACT_BACKUP_VERIFY_FAILED);
        }

        // 删除源文件前再次核对原文件身份（dev:ino、非软链）与当前字节 sha256，防止窗口期等长同时间改写丢数
        const preDeleteVerified = await readAndVerifyFileIdentityAndHash(
          entry.filePath,
          {
            sizeBytes: entry.sizeBytes,
            mtimeMs: entry.mtimeMs,
            fileDev: entry.fileDev,
            fileIno: entry.fileIno,
            sha256: liveSha256,
          },
        );
        if (!preDeleteVerified) {
          throw new Error(ERR_LEGACY_ARTIFACT_MODIFIED);
        }

        await fs.unlink(entry.filePath);
        migratedCount += 1;
        freedBytes += liveStat.size;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: safeAgentId,
            category: "migrate-to-central",
            status: "migrated",
            freedBytes: liveStat.size,
            centralBackupId: written.backupId,
            centralBackupPath: written.backupPath,
            centralBackupDeduplicated: written.deduplicated,
            sha256: liveSha256,
          }),
        );
      } catch (error) {
        const sanitized = sanitizeExecutionError(error);
        failedCount += 1;
        results.push(
          makeItemResult({
            entryId: entry.entryId,
            filePath: entry.filePath,
            agentId: entry.agentId,
            category: "migrate-to-central",
            status: "failed",
            errorCode: sanitized.code,
            errorMessage: sanitized.message,
          }),
        );
      }
      continue;
    }

    // cleanup-stale-temp：超限或缺少合法 sha256 一律硬拒绝删除，彻底封死无摘要删源风险
    if (
      !liveClassification.actionable ||
      liveStat.size > MAX_MIGRATABLE_ARTIFACT_BYTES
    ) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
          errorMessage: ERR_LEGACY_ARTIFACT_SIZE_INVALID,
        }),
      );
      continue;
    }

    if (
      typeof entry.sha256 !== "string" ||
      !SHA256_HEX_PATTERN.test(entry.sha256)
    ) {
      rejectedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "rejected",
          errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
          errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
        }),
      );
      continue;
    }

    const verifiedTemp = await readAndVerifyFileIdentityAndHash(
      entry.filePath,
      {
        sizeBytes: entry.sizeBytes,
        mtimeMs: entry.mtimeMs,
        fileDev: entry.fileDev,
        fileIno: entry.fileIno,
        sha256: entry.sha256,
      },
    );
    if (!verifiedTemp) {
      failedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "failed",
          errorCode: ERR_LEGACY_ARTIFACT_MODIFIED,
          errorMessage: ERR_LEGACY_ARTIFACT_MODIFIED,
        }),
      );
      continue;
    }

    if (dryRun) {
      plannedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "planned",
          freedBytes: liveStat.size,
          sha256: verifiedTemp.sha256,
        }),
      );
      continue;
    }

    try {
      const preUnlinkStat = await lstatOrNull(entry.filePath);
      if (
        !preUnlinkStat ||
        preUnlinkStat.isSymbolicLink() ||
        !preUnlinkStat.isFile() ||
        preUnlinkStat.dev !== entry.fileDev ||
        preUnlinkStat.ino !== entry.fileIno ||
        preUnlinkStat.size !== entry.sizeBytes ||
        preUnlinkStat.mtimeMs !== entry.mtimeMs ||
        nowMs - preUnlinkStat.mtimeMs < staleTempAgeMs
      ) {
        throw new Error(ERR_LEGACY_ARTIFACT_MODIFIED);
      }
      await fs.unlink(entry.filePath);
      deletedCount += 1;
      freedBytes += liveStat.size;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "deleted",
          freedBytes: liveStat.size,
          sha256: verifiedTemp.sha256,
        }),
      );
    } catch (error) {
      const sanitized = sanitizeExecutionError(error);
      failedCount += 1;
      results.push(
        makeItemResult({
          entryId: entry.entryId,
          filePath: entry.filePath,
          agentId: entry.agentId,
          category: "cleanup-stale-temp",
          status: "failed",
          errorCode: sanitized.code,
          errorMessage: sanitized.message,
        }),
      );
    }
  }

  return {
    dryRun,
    executedAt: now.toISOString(),
    migratedCount,
    deletedCount,
    plannedCount,
    rejectedCount,
    skippedCount,
    failedCount,
    freedBytes,
    results,
  };
}
