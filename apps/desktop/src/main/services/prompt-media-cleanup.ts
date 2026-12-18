import fs from "node:fs";
import { shell } from "electron";
import {
  getErrnoCode,
  isMissingFileError,
  reclaimUnreferencedPromptMedia,
  type PromptMediaCleanupLogger,
  type PromptMediaCleanupResult,
  type PromptMediaFileRemovalOutcome,
} from "@prompthub/core";
import type { PromptMediaFileSet } from "@prompthub/db";
import type Database from "../database/sqlite";
import {
  getImagesDir,
  getSkillsDir,
  getUserDataPath,
  getVideosDir,
} from "../runtime-paths";

const TRASH_UNSUPPORTED_ERRNO_CODES = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
]);

/** Desktop 孤儿媒体回收可选覆盖项（供单测注入 `trashItem` 或目录路径）。 */
export interface DesktopPromptMediaCleanupOptions {
  imagesDir?: string;
  videosDir?: string;
  rootPath?: string;
  skillsDir?: string;
  trashItem?: (filePath: string) => Promise<void>;
  logger?: PromptMediaCleanupLogger;
}

/**
 * 判断系统回收站报错是否属于平台/文件系统明确不支持回收站的场景。
 *
 * @param error - `shell.trashItem` 抛出的异常
 * @returns 错误码为 `ENOSYS` / `ENOTSUP` / `EOPNOTSUPP` 时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function isTrashUnsupportedError(error: unknown): boolean {
  return TRASH_UNSUPPORTED_ERRNO_CODES.has(getErrnoCode(error));
}

/**
 * 复核目标仍为非符号链接常规文件后直接移除（仅用于无回收站环境或回收站明确不受支持时的兜底）。
 *
 * @param targetPath - 已通过共享边界校验的文件绝对路径
 * @returns 移除结果（`reclaimed` 或 `missing`）
 * @throws {Error} 复核发现软链/目录或 `unlink` 失败时向上抛出交由上层记告警
 */
async function unlinkVerifiedRegularFile(
  targetPath: string,
): Promise<PromptMediaFileRemovalOutcome> {
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return "missing";
    }

    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Refusing non-regular media target: ${targetPath}`);
  }

  try {
    await fs.promises.unlink(targetPath);
    return "reclaimed";
  } catch (error) {
    if (isMissingFileError(error)) {
      return "missing";
    }

    throw error;
  }
}

/**
 * 解析当前运行时可用的系统回收站函数（兼容单测中未提供 `shell.trashItem` 的轻量 Electron mock）。
 *
 * @param override - 可选单测注入实现
 * @returns 可调用的 `trashItem` 函数，或在无回收站运行时返回 `null`
 * @throws {never} 本函数不抛出异常
 */
function resolveTrashItemFunction(
  override: ((filePath: string) => Promise<void>) | undefined,
): ((filePath: string) => Promise<void>) | null {
  if (typeof override === "function") {
    return override;
  }

  if (shell && typeof shell.trashItem === "function") {
    return (filePath: string) => shell.trashItem(filePath);
  }

  return null;
}

/**
 * Desktop 主进程回收「本次解绑且全库零引用」的 Prompt 孤儿媒体文件。
 *
 * 回收策略：
 * - Electron 主进程环境优先调用 `shell.trashItem` 移入系统回收站；
 * - 若系统回收站返回 `ENOENT` 则视为幂等缺失；
 * - 若系统回收站因平台/文件系统不支持（`ENOSYS`/`ENOTSUP`/`EOPNOTSUPP`）失败，记录清晰告警并复核非软链后回退 `unlink`；
 * - 若因文件锁定或权限（如 Windows `EBUSY`/`EPERM`）失败，仅记录告警并保留文件原位，绝不升级为破坏性强制删除，也不阻断 DB 主事务。
 *
 * @param database - SQLite 数据库实例（应在 DB 删除/更新成功提交后调用）
 * @param candidates - 本次操作解绑的规范本地媒体候选集
 * @param options - 可选路径与回收站注入配置
 * @returns 结构化回收审计结果
 * @throws {never} 所有异常在共享回收层内收敛为告警，不阻断主流程
 */
export async function reclaimDesktopPromptMedia(
  database: Database.Database,
  candidates: PromptMediaFileSet,
  options: DesktopPromptMediaCleanupOptions = {},
): Promise<PromptMediaCleanupResult> {
  const logger = options.logger ?? console;
  const trashItem = resolveTrashItemFunction(options.trashItem);

  const removeFile = async (
    targetPath: string,
    kind: "images" | "videos",
    fileName: string,
  ): Promise<PromptMediaFileRemovalOutcome> => {
    if (trashItem === null) {
      return unlinkVerifiedRegularFile(targetPath);
    }

    try {
      await trashItem(targetPath);
      return "reclaimed";
    } catch (error) {
      if (isMissingFileError(error)) {
        return "missing";
      }

      if (isTrashUnsupportedError(error)) {
        logger.warn(
          `[prompt-media-cleanup] System trash unsupported for ${kind}/${fileName}; falling back to direct unlink`,
          error,
        );
        return unlinkVerifiedRegularFile(targetPath);
      }

      throw error;
    }
  };

  return reclaimUnreferencedPromptMedia({
    database,
    candidates,
    imagesDir: options.imagesDir ?? getImagesDir(),
    videosDir: options.videosDir ?? getVideosDir(),
    rootPath: options.rootPath ?? getUserDataPath(),
    skillsDir: options.skillsDir ?? getSkillsDir(),
    removeFile,
    logger,
  });
}
