import type {
  CreateFolderDTO,
  Folder,
  UpdateFolderDTO,
} from "@prompthub/shared/types";
import { collectPrivateFolderIds } from "@prompthub/shared/utils/folder-visibility";

import {
  ensureNoUnknownOptions,
  parseCsv,
  parseNumberOption,
  takeFlag,
  takeOption,
} from "./args";
import { CliError, EXIT_CODES } from "./types";

const USAGE_ERROR_CODE = "USAGE_ERROR";
const FLAG_NAME = "--name";
const FLAG_ICON = "--icon";
const FLAG_PARENT_ID = "--parent-id";
const FLAG_ORDER = "--order";
const FLAG_IDS = "--ids";
const FLAG_PRIVATE = "--private";
const FLAG_PUBLIC = "--public";
const FLAG_HIDE_IN_ALL = "--hide-in-all";
const FLAG_SHOW_IN_ALL = "--show-in-all";

const ERROR_REORDER_REQUIRES_IDS = "folder reorder 需要 --ids";
const ERROR_CREATE_REQUIRES_NAME = "folder create 需要 --name";
const ERROR_UPDATE_REQUIRES_FIELD = "folder update 至少需要一个更新字段";
const ERROR_PRIVATE_AND_HIDE_IN_ALL_CONFLICT =
  "--private 与 --hide-in-all 不能同时指定（私密文件夹默认已从全部提示词中隐藏）";
const ERROR_EXISTING_PRIVATE_FOLDER_HIDE_IN_ALL =
  "私密文件夹默认已从全部提示词中隐藏，不能启用 --hide-in-all；如需切换请同时指定 --public";
const ERROR_PRIVATE_PARENT_HIDE_IN_ALL =
  "私密文件夹的子目录默认已从全部提示词中隐藏，不能启用 --hide-in-all";

/**
 * 解析 `folder reorder` 的 `--ids` 参数并校验非空。
 *
 * @param args - 命令行参数列表（就地消费）
 * @returns 待重排的文件夹 ID 列表
 * @throws {CliError} 当存在未知参数或缺少有效 `--ids` 时抛出用法错误
 */
export function parseFolderIdsOption(args: string[]): string[] {
  const ids = parseCsv(takeOption(args, FLAG_IDS));
  ensureNoUnknownOptions(args);

  if (!ids || ids.length === 0) {
    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_REORDER_REQUIRES_IDS,
      EXIT_CODES.USAGE,
    );
  }

  return ids;
}

/**
 * 解析成对布尔开关参数，同时传入互斥参数时报错。
 *
 * @param args - 命令行参数列表（就地消费）
 * @param enableFlag - 设为 true 的开关名
 * @param disableFlag - 设为 false 的开关名
 * @returns 解析出的布尔值；未传入任何开关时返回 `undefined`
 * @throws {CliError} 当同时传入互斥开关时抛出用法错误
 */
function parseBooleanToggleOption(
  args: string[],
  enableFlag: string,
  disableFlag: string,
): boolean | undefined {
  const enabled = takeFlag(args, enableFlag);
  const disabled = takeFlag(args, disableFlag);

  if (enabled && disabled) {
    throw new CliError(
      USAGE_ERROR_CODE,
      `${enableFlag} 与 ${disableFlag} 不能同时指定`,
      EXIT_CODES.USAGE,
    );
  }

  if (enabled) {
    return true;
  }

  if (disabled) {
    return false;
  }

  return undefined;
}

/**
 * 校验单次命令中 `--private` 与 `--hide-in-all` 不得同时启用。
 *
 * 私密文件夹本身已经从「全部提示词」默认视图中隔离，参数解析层即显式拒绝互斥组合，
 * 避免静默吞掉参数或向 SQLite 写入矛盾状态。
 *
 * @param isPrivate - 解析出的私密开关状态
 * @param hideInAll - 解析出的在全部中隐藏开关状态
 * @throws {CliError} 当 `isPrivate === true` 且 `hideInAll === true` 时抛出用法错误
 */
function assertNoPrivateHideInAllConflict(
  isPrivate: boolean | undefined,
  hideInAll: boolean | undefined,
): void {
  if (isPrivate === true && hideInAll === true) {
    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_PRIVATE_AND_HIDE_IN_ALL_CONFLICT,
      EXIT_CODES.USAGE,
    );
  }
}

/**
 * 解析并校验 `folder create` 命令行参数。
 *
 * @param args - 命令行参数列表（就地消费）
 * @returns 校验通过的文件夹创建入参
 * @throws {CliError} 当参数未知、缺少名称或传入互斥标志时抛出用法错误
 */
export function resolveFolderCreateArgs(args: string[]): CreateFolderDTO {
  const name = takeOption(args, FLAG_NAME);
  const icon = takeOption(args, FLAG_ICON);
  const parentId = takeOption(args, FLAG_PARENT_ID);
  const isPrivate = parseBooleanToggleOption(args, FLAG_PRIVATE, FLAG_PUBLIC);
  const hideInAll = parseBooleanToggleOption(
    args,
    FLAG_HIDE_IN_ALL,
    FLAG_SHOW_IN_ALL,
  );
  ensureNoUnknownOptions(args);

  if (!name?.trim()) {
    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_CREATE_REQUIRES_NAME,
      EXIT_CODES.USAGE,
    );
  }

  assertNoPrivateHideInAllConflict(isPrivate, hideInAll);

  return {
    name: name.trim(),
    icon,
    parentId,
    isPrivate,
    hideInAll,
  };
}

/**
 * 解析并校验 `folder update` 命令行参数。
 *
 * @param args - 命令行参数列表（就地消费）
 * @returns 校验通过的文件夹更新补丁
 * @throws {CliError} 当参数未知、未提供任何字段或传入互斥标志时抛出用法错误
 */
export function resolveFolderUpdateArgs(args: string[]): UpdateFolderDTO {
  const name = takeOption(args, FLAG_NAME);
  const icon = takeOption(args, FLAG_ICON);
  const parentId = takeOption(args, FLAG_PARENT_ID);
  const order = parseNumberOption(takeOption(args, FLAG_ORDER), FLAG_ORDER);
  const isPrivate = parseBooleanToggleOption(args, FLAG_PRIVATE, FLAG_PUBLIC);
  const hideInAll = parseBooleanToggleOption(
    args,
    FLAG_HIDE_IN_ALL,
    FLAG_SHOW_IN_ALL,
  );
  ensureNoUnknownOptions(args);

  assertNoPrivateHideInAllConflict(isPrivate, hideInAll);

  const data: UpdateFolderDTO = {
    ...(name !== undefined && { name }),
    ...(icon !== undefined && { icon }),
    ...(parentId !== undefined && { parentId }),
    ...(order !== undefined && { order }),
    ...(isPrivate !== undefined && { isPrivate }),
    ...(hideInAll !== undefined && { hideInAll }),
  };

  if (Object.keys(data).length === 0) {
    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_UPDATE_REQUIRES_FIELD,
      EXIT_CODES.USAGE,
    );
  }

  return data;
}

/**
 * 结合当前工作区目录树校验 `folder create` 的私密作用域与 `hideInAll` 互斥语义。
 *
 * 与桌面端 `FolderModal` 对齐：当目标父目录位于私密作用域内时，显式传入 `--hide-in-all`
 * 直接报错拒绝，避免静默忽略用户显式标志。
 *
 * @param data - 参数解析层产出的创建入参
 * @param existingFolders - 当前数据库中的全部文件夹列表
 * @returns 校验通过的创建入参
 * @throws {CliError} 当在私密作用域下显式启用 `--hide-in-all` 时抛出用法错误
 */
export function resolveFolderCreateForWorkspace(
  data: CreateFolderDTO,
  existingFolders: readonly Folder[],
): CreateFolderDTO {
  assertNoPrivateHideInAllConflict(data.isPrivate, data.hideInAll);

  if (data.hideInAll !== true || !data.parentId) {
    return data;
  }

  const privateFolderIds = collectPrivateFolderIds(existingFolders);
  if (privateFolderIds.has(data.parentId)) {
    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_PRIVATE_PARENT_HIDE_IN_ALL,
      EXIT_CODES.USAGE,
    );
  }

  return data;
}

/**
 * 结合既有文件夹与目录树对齐桌面端的私密与 `hideInAll` 互斥语义。
 *
 * 规则与桌面端 `FolderModal` / `SidebarFolderContextMenu` 完全一致：
 * 1. 更新后的目标文件夹处于私密作用域（自身私密或父目录在私密子树内）时，
 *    若本次显式传入 `--hide-in-all`，直接抛出用法错误而不静默吞参数；
 * 2. 将已设 `hideInAll === true` 的普通文件夹切为私密（`--private`）或移入私密目录，
 *    且未显式传入 `--hide-in-all` 时，自动清零 `hideInAll` 为 `false`。
 *
 * @param existing - 更新前的既有文件夹记录
 * @param data - 参数解析层产出的更新补丁
 * @param existingFolders - 当前数据库中的全部文件夹列表
 * @returns 经校验并按桌面端语义归一化后的更新补丁
 * @throws {CliError} 当对私密文件夹或其后代目录显式启用 `--hide-in-all` 时抛出用法错误
 */
export function resolveFolderUpdateForWorkspace(
  existing: Folder,
  data: UpdateFolderDTO,
  existingFolders: readonly Folder[],
): UpdateFolderDTO {
  assertNoPrivateHideInAllConflict(data.isPrivate, data.hideInAll);

  let nextIsPrivate = Boolean(existing.isPrivate);
  if (data.isPrivate !== undefined) {
    nextIsPrivate = data.isPrivate;
  }

  let nextParentId: string | undefined = existing.parentId;
  if (data.parentId !== undefined) {
    if (data.parentId === null) {
      nextParentId = undefined;
    } else {
      nextParentId = data.parentId;
    }
  }

  const simulatedFolders = existingFolders.map((folder) => {
    if (folder.id !== existing.id) {
      return folder;
    }

    return {
      ...folder,
      isPrivate: nextIsPrivate,
      parentId: nextParentId,
    };
  });
  const privateFolderIds = collectPrivateFolderIds(simulatedFolders);
  const isUnderPrivateParent = Boolean(
    nextParentId && privateFolderIds.has(nextParentId),
  );
  const isTargetInPrivateScope = nextIsPrivate || isUnderPrivateParent;

  if (!isTargetInPrivateScope) {
    return data;
  }

  if (data.hideInAll === true) {
    if (nextIsPrivate) {
      throw new CliError(
        USAGE_ERROR_CODE,
        ERROR_EXISTING_PRIVATE_FOLDER_HIDE_IN_ALL,
        EXIT_CODES.USAGE,
      );
    }

    throw new CliError(
      USAGE_ERROR_CODE,
      ERROR_PRIVATE_PARENT_HIDE_IN_ALL,
      EXIT_CODES.USAGE,
    );
  }

  if (existing.hideInAll === true && data.hideInAll === undefined) {
    return {
      ...data,
      hideInAll: false,
    };
  }

  return data;
}

/**
 * 将文件夹列表投影为 CLI 表格输出行。
 *
 * @param folders - 文件夹列表
 * @returns 适合表格渲染的平面键值对象数组
 * @throws {never} 本函数为纯数据投影，不抛出异常
 */
export function folderTableRows(
  folders: Folder[],
): Array<Record<string, unknown>> {
  return folders.map((folder) => ({
    id: folder.id,
    name: folder.name,
    icon: folder.icon,
    parentId: folder.parentId,
    order: folder.order,
    private: folder.isPrivate ?? false,
    hideInAll: folder.hideInAll ?? false,
    updatedAt: folder.updatedAt,
  }));
}
