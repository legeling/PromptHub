import { FolderDB } from "../database";
import {
  CliError,
  EXIT_CODES,
  type CliContext,
  type CliDatabaseHooks,
} from "./types";
import { FOLDER_HELP } from "./help";
import { emitSuccess } from "./io";
import {
  folderTableRows,
  parseFolderIdsOption,
  resolveFolderCreateArgs,
  resolveFolderCreateForWorkspace,
  resolveFolderUpdateArgs,
  resolveFolderUpdateForWorkspace,
} from "./folder-utils";
import { requirePositional, takeFlag } from "./args";

const NOT_FOUND_ERROR_CODE = "NOT_FOUND";
const USAGE_ERROR_CODE = "USAGE_ERROR";

/**
 * 处理 `prompthub folder <action>` 子命令。
 *
 * @param args - 去除 `folder` 后的参数列表
 * @param context - CLI 输出与服务上下文
 * @param databaseHooks - SQLite 初始化与关闭钩子
 * @throws {CliError} 当参数非法、互斥或目标文件夹不存在时抛出对应 CLI 错误
 */
export async function handleFolderCommand(
  args: string[],
  context: CliContext,
  databaseHooks: CliDatabaseHooks,
): Promise<void> {
  if (args.length === 0 || takeFlag(args, "--help") || takeFlag(args, "-h")) {
    context.io.stdout(FOLDER_HELP);
    return;
  }

  const action = requirePositional(args, 0, "folder 子命令");
  const db = databaseHooks.initDatabase();
  const folderDb = new FolderDB(db);

  if (action === "list") {
    const folders = folderDb.getAll();
    emitSuccess(context, folders, folderTableRows(folders));
    return;
  }

  if (action === "get") {
    const id = requirePositional(args, 1, "folder id");
    const folder = folderDb.getById(id);
    if (!folder) {
      throw new CliError(
        NOT_FOUND_ERROR_CODE,
        `Folder 不存在: ${id}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    emitSuccess(context, folder);
    return;
  }

  if (action === "create") {
    const createArgs = resolveFolderCreateArgs(args.slice(1));
    const normalizedCreateArgs = resolveFolderCreateForWorkspace(
      createArgs,
      folderDb.getAll(),
    );
    emitSuccess(context, folderDb.create(normalizedCreateArgs));
    return;
  }

  if (action === "update") {
    const id = requirePositional(args, 1, "folder id");
    const updateArgs = resolveFolderUpdateArgs(args.slice(2));
    const existing = folderDb.getById(id);
    if (!existing) {
      throw new CliError(
        NOT_FOUND_ERROR_CODE,
        `Folder 不存在: ${id}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    const normalizedUpdateArgs = resolveFolderUpdateForWorkspace(
      existing,
      updateArgs,
      folderDb.getAll(),
    );
    const updated = folderDb.update(id, normalizedUpdateArgs);
    if (!updated) {
      throw new CliError(
        NOT_FOUND_ERROR_CODE,
        `Folder 不存在: ${id}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    emitSuccess(context, updated);
    return;
  }

  if (action === "delete") {
    const id = requirePositional(args, 1, "folder id");
    if (!folderDb.delete(id)) {
      throw new CliError(
        NOT_FOUND_ERROR_CODE,
        `Folder 不存在: ${id}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    emitSuccess(context, { deleted: true, id });
    return;
  }

  if (action === "reorder") {
    const ids = parseFolderIdsOption(args.slice(1));
    folderDb.reorder(ids);
    emitSuccess(context, { reordered: true, ids });
    return;
  }

  throw new CliError(
    USAGE_ERROR_CODE,
    `不支持的 folder 子命令: ${action}`,
    EXIT_CODES.USAGE,
  );
}
