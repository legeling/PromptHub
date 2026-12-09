import fs from "node:fs";
import path from "node:path";

/** 磁盘空间不足错误码。 */
export const WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE =
  "INSUFFICIENT_DISK_SPACE";

/** 数据库快照与 VACUUM 所需临时空间倍率（副本 + VACUUM 临时文件 + 安全冗余）。 */
const DATABASE_TEMP_MULTIPLIER = 3;

/** 临时暂存分区额外保留余量（64 MiB）。 */
const TEMP_PARTITION_HEADROOM_BYTES = 64 * 1024 * 1024;

/** 目标归档分区额外保留余量（64 MiB）。 */
const DESTINATION_PARTITION_HEADROOM_BYTES = 64 * 1024 * 1024;

/** 归档容器元数据与 Store/Deflate 头部开销估算系数（+2%）。 */
const ARCHIVE_CONTAINER_OVERHEAD_RATIO = 1.02;

/** 单条 ZIP64 中央目录 + 本地头预估字节开销（256 B）。 */
const ESTIMATED_ZIP_ENTRY_OVERHEAD_BYTES = 256;

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = 1024 * 1024;
const BYTES_PER_GIB = 1024 * 1024 * 1024;

/** 恢复预检每个分区额外保留余量（64 MiB）。 */
const RESTORE_PARTITION_HEADROOM_BYTES = 64 * 1024 * 1024;

/** 磁盘空间预检失败分区类型。 */
export type WorkspaceSnapshotSpaceTarget =
  | "destination"
  | "temporary"
  | "shared";

/** 恢复预检空间不足分区类型。 */
export type RestoreSnapshotSpaceTarget = "active" | "cache" | "shared";

/** 磁盘空间预检结果明细（用于日志审计与调试）。 */
export interface WorkspaceSnapshotSpaceCheckResult {
  destinationRequiredBytes: number;
  destinationAvailableBytes: number;
  tempRequiredBytes: number;
  tempAvailableBytes: number;
  sameFilesystem: boolean;
}

/** 磁盘空间预检输入选项。 */
export interface WorkspaceSnapshotSpaceCheckOptions {
  destinationPath: string;
  tempRootPath: string;
  totalPayloadBytes: number;
  totalFiles: number;
  databaseBytes: number;
  /** 外链 Skill 在暂存目录中落盘副本的估算字节数（默认 0）。 */
  externalSkillBytes?: number;
  includeMedia: boolean;
  /** 可注入可用空间探测函数（仅用于测试确定性拦截）。 */
  getAvailableBytes?: (existingDirectoryPath: string) => Promise<number>;
  /** 可注入设备 ID 探测函数（用于测试同盘/跨盘计算）。 */
  getFilesystemDeviceId?: (existingDirectoryPath: string) => Promise<number>;
}

/** 恢复前磁盘空间预检输入选项（同步覆盖活动工作区盘与缓存解压盘）。 */
export interface RestoreSnapshotSpaceCheckOptions {
  activeRoot: string;
  cacheRoot: string;
  activeInventoryBytes: number;
  extractedPayloadBytes: number;
  /** 可注入可用空间探测函数（兼容同步与异步实现）。 */
  getAvailableBytes?: (
    existingDirectoryPath: string,
  ) => number | Promise<number>;
  /** 可注入文件系统设备 ID 探测函数（用于同盘合并/异盘分算测试）。 */
  getFilesystemDeviceId?: (
    existingDirectoryPath: string,
  ) => number | Promise<number>;
}

/** 恢复前磁盘空间预检结果明细。 */
export interface RestoreSnapshotSpaceCheckResult {
  activeRequiredBytes: number;
  activeAvailableBytes: number;
  cacheRequiredBytes: number;
  cacheAvailableBytes: number;
  sameFilesystem: boolean;
}

/**
 * 将字节数格式化为人类可读的容量字符串（B / KiB / MiB / GiB）。
 *
 * @param bytes - 非负字节数
 * @returns 格式化后的容量描述
 * @throws {Error} 本函数不主动抛出异常
 */
export function formatHumanBytes(bytes: number): string {
  const safeBytes = Math.max(0, bytes);
  if (safeBytes >= BYTES_PER_GIB) {
    return `${(safeBytes / BYTES_PER_GIB).toFixed(2)} GiB`;
  }
  if (safeBytes >= BYTES_PER_MIB) {
    return `${(safeBytes / BYTES_PER_MIB).toFixed(1)} MiB`;
  }
  if (safeBytes >= BYTES_PER_KIB) {
    return `${(safeBytes / BYTES_PER_KIB).toFixed(1)} KiB`;
  }
  return `${Math.round(safeBytes)} B`;
}

/**
 * 磁盘可用空间不足时抛出的结构化错误，携带明确的需求、可用量、差值与可执行建议。
 */
export class WorkspaceSnapshotSpaceError extends Error {
  public readonly code = WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE;
  public readonly targetArea: WorkspaceSnapshotSpaceTarget;
  public readonly requiredBytes: number;
  public readonly availableBytes: number;

  public constructor(params: {
    targetArea: WorkspaceSnapshotSpaceTarget;
    requiredBytes: number;
    availableBytes: number;
    includeMedia: boolean;
  }) {
    const deficitBytes = Math.max(0, params.requiredBytes - params.availableBytes);
    let advice = "Free up disk space or choose another destination drive.";
    if (params.includeMedia) {
      advice =
        "Free up disk space, choose another destination drive, or export without media.";
    }
    const message =
      `Insufficient disk space for backup (${params.targetArea}): ` +
      `requires ${formatHumanBytes(params.requiredBytes)}, ` +
      `available ${formatHumanBytes(params.availableBytes)} ` +
      `(short by ${formatHumanBytes(deficitBytes)}). ${advice}`;
    super(message);
    this.name = "WorkspaceSnapshotSpaceError";
    this.targetArea = params.targetArea;
    this.requiredBytes = params.requiredBytes;
    this.availableBytes = params.availableBytes;
  }
}

/**
 * 向上查找目标路径最近一个已存在的祖先目录，供 `statfs` 与 `stat` 安全查询。
 *
 * @param targetPath - 文件或目录绝对路径
 * @returns 已存在的最近祖先目录路径
 * @throws {Error} 当向上遍历至根仍无法确认目录存在时抛出异常
 */
export async function resolveNearestExistingDirectory(
  targetPath: string,
): Promise<string> {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      const stats = await fs.promises.stat(current);
      if (stats.isDirectory()) {
        return current;
      }
      current = path.dirname(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`Cannot locate an existing directory for path: ${targetPath}`);
      }
      current = parent;
    }
  }
}

/**
 * 使用 `fs.promises.statfs` 读取目标目录所在分区的非特权可用字节数。
 *
 * @param existingDirectoryPath - 已存在的目录路径
 * @returns 分区可用字节数（上限夹紧至 Number.MAX_SAFE_INTEGER）
 * @throws {Error} 当底层 statfs 系统调用失败时抛出异常
 */
async function readAvailablePartitionBytes(
  existingDirectoryPath: string,
): Promise<number> {
  const stats = await fs.promises.statfs(existingDirectoryPath, {
    bigint: true,
  });
  const available = stats.bavail * stats.bsize;
  if (available > BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(available);
}

/**
 * 读取已存在目录的底层设备标识（dev），用于判断目标盘与临时缓存盘是否位于同一分区。
 *
 * @param existingDirectoryPath - 已存在的目录路径
 * @returns 文件系统设备标识
 * @throws {Error} 当底层 stat 失败时抛出异常
 */
async function readFilesystemDeviceId(
  existingDirectoryPath: string,
): Promise<number> {
  const stats = await fs.promises.stat(existingDirectoryPath);
  return stats.dev;
}

/**
 * 在开始打包与关闭数据库前，预检目标归档分区与临时数据库快照分区的可用磁盘空间。
 * 空间不足时立即 fail-closed 抛出 `WorkspaceSnapshotSpaceError`，严禁写到一半爆盘。
 *
 * @param options - 路径、预估体积与可选测试注入钩子
 * @returns 空间预检统计明细
 * @throws {WorkspaceSnapshotSpaceError} 当任一分区可用空间不足时抛出结构化空间不足错误
 */
export async function assertWorkspaceSnapshotDiskSpace(
  options: WorkspaceSnapshotSpaceCheckOptions,
): Promise<WorkspaceSnapshotSpaceCheckResult> {
  const destinationDir = await resolveNearestExistingDirectory(
    path.dirname(path.resolve(options.destinationPath)),
  );
  const tempDir = await resolveNearestExistingDirectory(
    path.resolve(options.tempRootPath),
  );

  const getAvailable = options.getAvailableBytes ?? readAvailablePartitionBytes;
  const getDeviceId = options.getFilesystemDeviceId ?? readFilesystemDeviceId;

  const destinationAvailableBytes = await getAvailable(destinationDir);
  const tempAvailableBytes = await getAvailable(tempDir);
  const destinationDev = await getDeviceId(destinationDir);
  const tempDev = await getDeviceId(tempDir);
  const sameFilesystem = destinationDev === tempDev;

  const entryOverheadBytes =
    options.totalFiles * ESTIMATED_ZIP_ENTRY_OVERHEAD_BYTES;
  const destinationRequiredBytes =
    Math.ceil(options.totalPayloadBytes * ARCHIVE_CONTAINER_OVERHEAD_RATIO) +
    entryOverheadBytes +
    DESTINATION_PARTITION_HEADROOM_BYTES;

  // 临时目录存放净化后的 SQLite 副本与外链 Skill 暂存副本（不包含工作区大媒体目录）。
  const externalSkillBytes = Math.max(0, options.externalSkillBytes ?? 0);
  const tempRequiredBytes =
    options.databaseBytes * DATABASE_TEMP_MULTIPLIER +
    externalSkillBytes +
    TEMP_PARTITION_HEADROOM_BYTES;

  if (sameFilesystem) {
    const combinedRequiredBytes = destinationRequiredBytes + tempRequiredBytes;
    if (destinationAvailableBytes < combinedRequiredBytes) {
      throw new WorkspaceSnapshotSpaceError({
        targetArea: "shared",
        requiredBytes: combinedRequiredBytes,
        availableBytes: destinationAvailableBytes,
        includeMedia: options.includeMedia,
      });
    }
  } else {
    if (tempAvailableBytes < tempRequiredBytes) {
      throw new WorkspaceSnapshotSpaceError({
        targetArea: "temporary",
        requiredBytes: tempRequiredBytes,
        availableBytes: tempAvailableBytes,
        includeMedia: options.includeMedia,
      });
    }
    if (destinationAvailableBytes < destinationRequiredBytes) {
      throw new WorkspaceSnapshotSpaceError({
        targetArea: "destination",
        requiredBytes: destinationRequiredBytes,
        availableBytes: destinationAvailableBytes,
        includeMedia: options.includeMedia,
      });
    }
  }

  return {
    destinationRequiredBytes,
    destinationAvailableBytes,
    tempRequiredBytes,
    tempAvailableBytes,
    sameFilesystem,
  };
}

/**
 * 恢复便携快照归档前，同步预检活动工作区所在分区与缓存解压目录所在分区的可用空间。
 * 两路径位于同一分区时合并累加需求（活动盘候选+恢复副本 + 缓存解压体积）；分属不同分区时分别校验，
 * 避免解压中途或切换阶段爆盘。
 *
 * @param options - 活动目录、缓存目录、现状体量、预计解压体量与可选测试注入钩子
 * @returns 恢复前双盘空间预检结果
 * @throws {Error} 当任一分区可用空间不足时抛出包含 `Insufficient space` 的可读异常
 */
export async function assertRestoreSnapshotDiskSpace(
  options: RestoreSnapshotSpaceCheckOptions,
): Promise<RestoreSnapshotSpaceCheckResult> {
  const activeDir = await resolveNearestExistingDirectory(
    path.resolve(options.activeRoot),
  );
  const cacheDir = await resolveNearestExistingDirectory(
    path.resolve(options.cacheRoot),
  );

  const getAvailable = options.getAvailableBytes ?? readAvailablePartitionBytes;
  const getDeviceId = options.getFilesystemDeviceId ?? readFilesystemDeviceId;

  const activeAvailableBytes = await Promise.resolve(getAvailable(activeDir));
  const cacheAvailableBytes = await Promise.resolve(getAvailable(cacheDir));
  const activeDev = await Promise.resolve(getDeviceId(activeDir));
  const cacheDev = await Promise.resolve(getDeviceId(cacheDir));
  const sameFilesystem = activeDev === cacheDev;

  const extractedBytes = Math.max(0, options.extractedPayloadBytes);
  const activeInventoryBytes = Math.max(0, options.activeInventoryBytes);
  const cacheRequiredBytes = extractedBytes + RESTORE_PARTITION_HEADROOM_BYTES;
  const activeRequiredBytes =
    activeInventoryBytes + extractedBytes + RESTORE_PARTITION_HEADROOM_BYTES;

  if (sameFilesystem) {
    const combinedRequiredBytes = activeRequiredBytes + cacheRequiredBytes;
    if (activeAvailableBytes < combinedRequiredBytes) {
      throw new Error(
        `Insufficient space for portable restore (shared): ` +
          `required=${combinedRequiredBytes} (${formatHumanBytes(combinedRequiredBytes)}), ` +
          `available=${activeAvailableBytes} (${formatHumanBytes(activeAvailableBytes)})`,
      );
    }
  } else {
    if (cacheAvailableBytes < cacheRequiredBytes) {
      throw new Error(
        `Insufficient space for portable restore (cache): ` +
          `required=${cacheRequiredBytes} (${formatHumanBytes(cacheRequiredBytes)}), ` +
          `available=${cacheAvailableBytes} (${formatHumanBytes(cacheAvailableBytes)})`,
      );
    }
    if (activeAvailableBytes < activeRequiredBytes) {
      throw new Error(
        `Insufficient space for portable restore (active): ` +
          `required=${activeRequiredBytes} (${formatHumanBytes(activeRequiredBytes)}), ` +
          `available=${activeAvailableBytes} (${formatHumanBytes(activeAvailableBytes)})`,
      );
    }
  }

  return {
    activeRequiredBytes,
    activeAvailableBytes,
    cacheRequiredBytes,
    cacheAvailableBytes,
    sameFilesystem,
  };
}
