import type {
  CreateFolderDTO,
  Folder,
  UpdateFolderDTO,
} from "@prompthub/shared/types";

import {
  ensureNoUnknownOptions,
  parseCsv,
  parseNumberOption,
  takeFlag,
  takeOption,
} from "./args";
import { CliError, EXIT_CODES } from "./types";

export function parseFolderIdsOption(args: string[]): string[] {
  const ids = parseCsv(takeOption(args, "--ids"));
  ensureNoUnknownOptions(args);

  if (!ids || ids.length === 0) {
    throw new CliError(
      "USAGE_ERROR",
      "folder reorder 需要 --ids",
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
      "USAGE_ERROR",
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

export function resolveFolderCreateArgs(args: string[]): CreateFolderDTO {
  const name = takeOption(args, "--name");
  const icon = takeOption(args, "--icon");
  const parentId = takeOption(args, "--parent-id");
  const isPrivate = parseBooleanToggleOption(args, "--private", "--public");
  const hideInAll = parseBooleanToggleOption(
    args,
    "--hide-in-all",
    "--show-in-all",
  );
  ensureNoUnknownOptions(args);

  if (!name?.trim()) {
    throw new CliError(
      "USAGE_ERROR",
      "folder create 需要 --name",
      EXIT_CODES.USAGE,
    );
  }

  return {
    name: name.trim(),
    icon,
    parentId,
    isPrivate,
    hideInAll,
  };
}

export function resolveFolderUpdateArgs(args: string[]): UpdateFolderDTO {
  const name = takeOption(args, "--name");
  const icon = takeOption(args, "--icon");
  const parentId = takeOption(args, "--parent-id");
  const order = parseNumberOption(takeOption(args, "--order"), "--order");
  const isPrivate = parseBooleanToggleOption(args, "--private", "--public");
  const hideInAll = parseBooleanToggleOption(
    args,
    "--hide-in-all",
    "--show-in-all",
  );
  ensureNoUnknownOptions(args);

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
      "USAGE_ERROR",
      "folder update 至少需要一个更新字段",
      EXIT_CODES.USAGE,
    );
  }

  return data;
}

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
