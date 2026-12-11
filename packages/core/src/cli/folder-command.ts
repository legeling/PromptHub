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
const ACTION_LIST = "list";
const ACTION_GET = "get";
const ACTION_CREATE = "create";
const ACTION_UPDATE = "update";
const ACTION_DELETE = "delete";
const ACTION_REORDER = "reorder";

/**
 * 延迟初始化并打开文件夹 SQLite 数据访问层。
 *
 * 仅在纯命令行子命令校验与参数解析全部通过后再调用，避免冲突或非法参数在报错前
 * 于空目录新建数据库文件或触发旧库结构迁移。
 *
 * @param databaseHooks - SQLite 初始化与关闭钩子
 * @returns 已绑定当前数据库的 `FolderDB` 实例
 * @throws {Error} 当底层数据库初始化失败时向上抛出异常
 */
function openFolderDb(databaseHooks: CliDatabaseHooks): FolderDB {
  const db = databaseHooks.initDatabase();
  return new FolderDB(db);
}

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

  if (action === ACTION_LIST) {
    const folderDb = openFolderDb(databaseHooks);
    const folders = folderDb.getAll();
    emitSuccess(context, folders, folderTableRows(folders));
    return;
  }

  if (action === ACTION_GET) {
    const id = requirePositional(args, 1, "folder id");
    const folderDb = openFolderDb(databaseHooks);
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

  if (action === ACTION_CREATE) {
    const createArgs = resolveFolderCreateArgs(args.slice(1));
    const folderDb = openFolderDb(databaseHooks);
    const normalizedCreateArgs = resolveFolderCreateForWorkspace(
      createArgs,
      folderDb.getAll(),
    );
    emitSuccess(context, folderDb.create(normalizedCreateArgs));
    return;
  }

  if (action === ACTION_UPDATE) {
    const id = requirePositional(args, 1, "folder id");
    const updateArgs = resolveFolderUpdateArgs(args.slice(2));
    const folderDb = openFolderDb(databaseHooks);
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

  if (action === ACTION_DELETE) {
    const id = requirePositional(args, 1, "folder id");
    const folderDb = openFolderDb(databaseHooks);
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

  if (action === ACTION_REORDER) {
    const ids = parseFolderIdsOption(args.slice(1));
    const folderDb = openFolderDb(databaseHooks);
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
