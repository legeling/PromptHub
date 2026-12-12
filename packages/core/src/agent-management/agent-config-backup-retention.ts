import {
  deleteManagedAgentConfigBackup,
  hasActiveBackupTempFiles,
  listManagedAgentConfigBackups,
  type ManagedAgentConfigBackupEntry,
} from "./agent-config-backup-store";

export const DEFAULT_AGENT_CONFIG_MAX_PER_TARGET = 10;
export const DEFAULT_AGENT_CONFIG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_AGENT_CONFIG_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

export interface AgentConfigBackupRetentionOptions {
  now?: Date;
  maxPerTarget?: number;
  maxAgeMs?: number;
  maxTotalBytes?: number;
  dryRun?: boolean;
}

export interface AgentConfigBackupRetentionResult {
  beforeBytes: number;
  afterBytes: number;
  keptIds: string[];
  removedIds: string[];
  skippedCorruptCount: number;
  errors: string[];
}

function requirePositiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function entryTimeMs(entry: ManagedAgentConfigBackupEntry): number {
  const parsed = Date.parse(entry.createdAt);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return 0;
}

function targetGroupKey(entry: ManagedAgentConfigBackupEntry): string {
  return `${entry.agentId}\0${entry.targetKey}`;
}

/**
 * 按每目标条数、最久保留天数与总体积三道上限裁剪 `<userData>/agent-config-backups`：
 * - 每个 `(agentId, targetKey)` 始终保护最近 1 份有效安全点，绝不删空最新备份；
 * - 自动跳过包含 `.tmp` 活跃事务文件的目录；
 * - 损坏元数据条目已在扫描期安全降级跳过，绝不误删未知文件。
 *
 * @param backupRoot - 集中备份根目录绝对路径
 * @param options - 保留上限配置与 `dryRun` 开关
 * @returns 裁剪前/后字节数、保留与移除 ID 列表、损坏计数及错误列表
 */
export async function pruneManagedAgentConfigBackups(
  backupRoot: string,
  options: AgentConfigBackupRetentionOptions = {},
): Promise<AgentConfigBackupRetentionResult> {
  const nowMs = (options.now ?? new Date()).getTime();
  const maxPerTarget = requirePositiveSafeInteger(
    options.maxPerTarget ?? DEFAULT_AGENT_CONFIG_MAX_PER_TARGET,
    "maxPerTarget",
  );
  const maxAgeMs = requirePositiveSafeInteger(
    options.maxAgeMs ?? DEFAULT_AGENT_CONFIG_MAX_AGE_MS,
    "maxAgeMs",
  );
  const maxTotalBytes = requirePositiveSafeInteger(
    options.maxTotalBytes ?? DEFAULT_AGENT_CONFIG_MAX_TOTAL_BYTES,
    "maxTotalBytes",
  );

  const listed = await listManagedAgentConfigBackups({ backupRoot });
  const beforeBytes = listed.totalBytes;
  if (listed.entries.length === 0) {
    return {
      beforeBytes: 0,
      afterBytes: 0,
      keptIds: [],
      removedIds: [],
      skippedCorruptCount: listed.skippedCorruptCount,
      errors: [],
    };
  }

  const protectedIds = new Set<string>();
  const perTargetCount = new Map<string, number>();
  const keptCandidates: ManagedAgentConfigBackupEntry[] = [];
  const candidateRemovals = new Set<string>();

  for (const entry of listed.entries) {
    const groupKey = targetGroupKey(entry);
    const seenCount = perTargetCount.get(groupKey) ?? 0;
    const isActiveTransaction = await hasActiveBackupTempFiles(entry.entryDir);
    if (seenCount === 0 || isActiveTransaction) {
      protectedIds.add(entry.backupId);
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenCount + 1);
      continue;
    }

    const ageMs = nowMs - entryTimeMs(entry);
    if (seenCount < maxPerTarget && ageMs <= maxAgeMs) {
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenCount + 1);
    } else {
      candidateRemovals.add(entry.backupId);
    }
  }

  let runningBytes = 0;
  for (const entry of keptCandidates) {
    runningBytes += entry.sizeBytes;
  }

  if (runningBytes > maxTotalBytes) {
    const evictable = keptCandidates
      .filter((entry) => !protectedIds.has(entry.backupId))
      .sort((left, right) => entryTimeMs(left) - entryTimeMs(right));
    for (const entry of evictable) {
      if (runningBytes <= maxTotalBytes) {
        break;
      }
      candidateRemovals.add(entry.backupId);
      runningBytes -= entry.sizeBytes;
    }
  }

  const keptIds: string[] = [];
  const removedIds: string[] = [];
  const errors: string[] = [];

  for (const entry of listed.entries) {
    if (!candidateRemovals.has(entry.backupId)) {
      keptIds.push(entry.backupId);
      continue;
    }
    if (options.dryRun) {
      removedIds.push(entry.backupId);
      continue;
    }
    try {
      await deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: entry.backupId,
      });
      removedIds.push(entry.backupId);
    } catch (error) {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      errors.push(`${entry.backupId}: ${message}`);
      keptIds.push(entry.backupId);
    }
  }

  const keptSet = new Set(keptIds);
  let afterBytes = 0;
  for (const entry of listed.entries) {
    if (keptSet.has(entry.backupId)) {
      afterBytes += entry.sizeBytes;
    }
  }

  return {
    beforeBytes,
    afterBytes,
    keptIds,
    removedIds,
    skippedCorruptCount: listed.skippedCorruptCount,
    errors,
  };
}
