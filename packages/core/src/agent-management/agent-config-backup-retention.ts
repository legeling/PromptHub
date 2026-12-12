import {
  deleteManagedAgentConfigBackup,
  listManagedAgentConfigBackups,
  verifyManagedAgentConfigBackupIntegrity,
  type AgentConfigEncryption,
  type ManagedAgentConfigBackupEntry,
} from "./agent-config-backup-store";

export const DEFAULT_AGENT_CONFIG_MAX_PER_TARGET = 10;
export const DEFAULT_AGENT_CONFIG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_AGENT_CONFIG_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const GROUP_MODE_ENCRYPTED = "encrypted";
const GROUP_MODE_PLAIN = "plain";

export interface AgentConfigBackupRetentionOptions {
  now?: Date;
  maxPerTarget?: number;
  maxAgeMs?: number;
  maxTotalBytes?: number;
  dryRun?: boolean;
  encryption?: AgentConfigEncryption;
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
  let modeTag = GROUP_MODE_PLAIN;
  if (entry.encrypted) {
    modeTag = GROUP_MODE_ENCRYPTED;
  }
  return `${entry.agentId}\0${modeTag}\0${entry.targetKey}`;
}

function hasUsableEncryption(
  encryption: AgentConfigEncryption | undefined,
): boolean {
  if (!encryption) {
    return false;
  }
  return encryption.isEncryptionAvailable();
}

/**
 * 按每目标条数、最久保留天数与总体积三道上限裁剪 `<userData>/agent-config-backups`：
 * - 明文目标保护安全点前必验载体实际 `sha256` 与 `contentBytes`，损坏条目计入 `skippedCorruptCount` 且不顶替安全点；
 * - 加密目标在传入可用 `encryption` 时实测解密并校验 `sha256`，无可用解密器时保守跳过该目标自动裁剪；
 * - 活动 `.tmp` 事务目录与损坏条目均 fail-closed 保护不被误删，绝不删光可恢复备份。
 *
 * @param backupRoot - 集中备份根目录绝对路径
 * @param options - 保留上限配置、`dryRun` 开关与可选加密器
 * @returns 裁剪前/后字节数、保留与移除 ID 列表、损坏计数及错误列表
 * @throws {Error} 保留参数非正整数或根目录路径非法时抛出异常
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
  let skippedCorruptCount = listed.skippedCorruptCount;
  if (listed.entries.length === 0) {
    return {
      beforeBytes: 0,
      afterBytes: 0,
      keptIds: [],
      removedIds: [],
      skippedCorruptCount,
      errors: [],
    };
  }

  const encryptionUsable = hasUsableEncryption(options.encryption);
  const groups = new Map<string, ManagedAgentConfigBackupEntry[]>();
  for (const entry of listed.entries) {
    const key = targetGroupKey(entry);
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }

  const managedEntries: ManagedAgentConfigBackupEntry[] = [];
  const protectedIds = new Set<string>();
  const keptCandidates: ManagedAgentConfigBackupEntry[] = [];
  const candidateRemovals = new Set<string>();

  for (const groupEntries of groups.values()) {
    const firstEntry = groupEntries[0];
    // 无法校验密文完整性时，对该加密目标整组保守跳过自动裁剪，绝不盲删历史完好副本
    if (firstEntry.encrypted && !encryptionUsable) {
      for (const entry of groupEntries) {
        managedEntries.push(entry);
        protectedIds.add(entry.backupId);
        keptCandidates.push(entry);
      }
      continue;
    }

    let hasVerifiedSafetyPoint = false;
    let validCount = 0;
    let conservativeSkipRemaining = false;

    for (const entry of groupEntries) {
      if (conservativeSkipRemaining) {
        managedEntries.push(entry);
        protectedIds.add(entry.backupId);
        keptCandidates.push(entry);
        continue;
      }

      const integrity = await verifyManagedAgentConfigBackupIntegrity({
        backupRoot,
        entry,
        encryption: options.encryption,
      });

      if (integrity === "corrupt") {
        skippedCorruptCount += 1;
        continue;
      }

      if (integrity === "unverifiable") {
        conservativeSkipRemaining = true;
        managedEntries.push(entry);
        protectedIds.add(entry.backupId);
        keptCandidates.push(entry);
        continue;
      }

      if (integrity === "in_progress") {
        // 活动写入目录不得被裁剪，但也不能充当已完成安全点顶替旧完好副本
        managedEntries.push(entry);
        protectedIds.add(entry.backupId);
        keptCandidates.push(entry);
        continue;
      }

      managedEntries.push(entry);
      if (!hasVerifiedSafetyPoint) {
        hasVerifiedSafetyPoint = true;
        protectedIds.add(entry.backupId);
        keptCandidates.push(entry);
        validCount += 1;
        continue;
      }

      const ageMs = nowMs - entryTimeMs(entry);
      if (validCount < maxPerTarget && ageMs <= maxAgeMs) {
        keptCandidates.push(entry);
        validCount += 1;
      } else {
        candidateRemovals.add(entry.backupId);
      }
    }
  }

  let beforeBytes = 0;
  for (const entry of managedEntries) {
    beforeBytes += entry.sizeBytes;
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

  for (const entry of managedEntries) {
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
  for (const entry of managedEntries) {
    if (keptSet.has(entry.backupId)) {
      afterBytes += entry.sizeBytes;
    }
  }

  return {
    beforeBytes,
    afterBytes,
    keptIds,
    removedIds,
    skippedCorruptCount,
    errors,
  };
}
