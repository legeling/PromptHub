import Database from "./adapter";
import { v4 as uuidv4 } from "uuid";
import type {
  Folder,
  FolderVisibility,
  CreateFolderDTO,
  UpdateFolderDTO,
} from "@prompthub/shared/types";

/** 文件夹 `hide_in_all` 列迁移版本号。 */
export const FOLDER_HIDE_IN_ALL_SCHEMA_VERSION = 11;

const SQLITE_BOOLEAN_TRUE = 1;
const SQLITE_BOOLEAN_FALSE = 0;

interface PragmaTableColumn {
  name: string;
}

interface FolderRow {
  id: string;
  owner_user_id: string | null;
  visibility: string;
  name: string;
  icon: string | null;
  parent_id: string | null;
  sort_order: number;
  is_private: number;
  hide_in_all: number;
  created_at: number;
  updated_at: number;
}

/**
 * 将布尔标志转为 SQLite 整数（`1` / `0`）。
 *
 * @param value - 可选布尔值，缺省视为 `false`
 * @returns SQLite 整型布尔标志
 * @throws {never} 本函数为纯值转换，不抛出异常
 */
function toSqliteBooleanFlag(value: boolean | undefined): number {
  if (value === true) {
    return SQLITE_BOOLEAN_TRUE;
  }

  return SQLITE_BOOLEAN_FALSE;
}

/**
 * 将 SQLite 整型布尔列还原为布尔值。
 *
 * @param value - 数据库读取的整数或空值
 * @returns 对应布尔状态，非真值一律视为 `false`
 * @throws {never} 本函数为纯值转换，不抛出异常
 */
function fromSqliteBooleanFlag(value: number | null | undefined): boolean {
  return Boolean(value);
}

/**
 * 幂等为存量 `folders` 表补充 `hide_in_all` 持久化列（安全重跑、不触碰存量目录与排序数据）。
 *
 * @param database - 已打开的 SQLite 数据库实例
 * @throws {Error} 当 SQLite `ALTER TABLE` 执行失败时向上抛出异常
 */
export function migrateFolderHideInAll(database: Database.Database): void {
  const columns = (
    database.pragma("table_info(folders)") as PragmaTableColumn[]
  ).map((column) => column.name);

  if (columns.length === 0 || columns.includes("hide_in_all")) {
    return;
  }

  database.run(
    "ALTER TABLE folders ADD COLUMN hide_in_all INTEGER NOT NULL DEFAULT 0",
  );
}

// Stable-ID import updates must not cascade-delete dependent records.
const UPSERT_FOLDER_SQL = `INSERT INTO folders (
  id, owner_user_id, visibility, name, icon, parent_id, sort_order, is_private, hide_in_all, created_at, updated_at
) VALUES (
  @id, @owner_user_id, @visibility, @name, @icon, @parent_id, @sort_order, @is_private, @hide_in_all, @created_at, @updated_at
) ON CONFLICT(id) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  visibility = excluded.visibility,
  name = excluded.name,
  icon = excluded.icon,
  parent_id = excluded.parent_id,
  sort_order = excluded.sort_order,
  is_private = excluded.is_private,
  hide_in_all = excluded.hide_in_all,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at`;

export class FolderDB {
  constructor(protected readonly db: Database.Database) {}

  /**
   * Create folder
   * 创建文件夹
   */
  create(data: CreateFolderDTO): Folder {
    const id = uuidv4();
    const now = Date.now();

    // Get maximum sort order
    // 获取最大排序值
    const maxOrder = this.db
      .prepare(
        "SELECT MAX(sort_order) as max FROM folders WHERE parent_id IS ?",
      )
      .get(data.parentId || null) as { max: number | null };

    const order = (maxOrder?.max ?? -1) + 1;

    const stmt = this.db.prepare(`
      INSERT INTO folders (
        id,
        name,
        icon,
        parent_id,
        sort_order,
        is_private,
        hide_in_all,
        created_at,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      data.name,
      data.icon || null,
      data.parentId || null,
      order,
      toSqliteBooleanFlag(data.isPrivate),
      toSqliteBooleanFlag(data.hideInAll),
      now,
      now,
    );

    return this.getById(id)!;
  }

  /**
   * Get folder by ID
   * 根据 ID 获取文件夹
   */
  getById(id: string): Folder | null {
    const stmt = this.db.prepare("SELECT * FROM folders WHERE id = ?");
    const row = stmt.get(id) as FolderRow | undefined;
    return row ? this.rowToFolder(row) : null;
  }

  /**
   * Get all folders
   * 获取所有文件夹
   */
  getAll(): Folder[] {
    const stmt = this.db.prepare(
      "SELECT * FROM folders ORDER BY sort_order ASC",
    );
    const rows = stmt.all() as FolderRow[];
    return rows.map((row) => this.rowToFolder(row));
  }

  /**
   * Update folder
   * 更新文件夹
   * Performance optimized: Builds return object in memory instead of re-querying
   * 性能优化：在内存中构建返回对象，而不是重新查询
   */
  update(id: string, data: UpdateFolderDTO): Folder | null {
    const existingFolder = this.getById(id);
    if (!existingFolder) return null;

    const updates: string[] = [];
    const values: any[] = [];
    const now = Date.now();

    if (data.name !== undefined) {
      updates.push("name = ?");
      values.push(data.name);
    }
    if (data.icon !== undefined) {
      updates.push("icon = ?");
      values.push(data.icon);
    }
    if (data.parentId !== undefined) {
      updates.push("parent_id = ?");
      values.push(data.parentId);
    }
    if (data.order !== undefined) {
      updates.push("sort_order = ?");
      values.push(data.order);
    }
    if (data.isPrivate !== undefined) {
      updates.push("is_private = ?");
      values.push(toSqliteBooleanFlag(data.isPrivate));
    }
    if (data.hideInAll !== undefined) {
      updates.push("hide_in_all = ?");
      values.push(toSqliteBooleanFlag(data.hideInAll));
    }
    updates.push("updated_at = ?");
    values.push(now);

    if (updates.length === 1) return existingFolder; // Only updated_at, no actual changes

    values.push(id);

    const stmt = this.db.prepare(
      `UPDATE folders SET ${updates.join(", ")} WHERE id = ?`,
    );
    stmt.run(...values);

    // Build updated folder in memory instead of re-querying (performance optimization)
    // 在内存中构建更新后的 folder 对象，而不是重新查询（性能优化）
    const updatedFolder: Folder = {
      ...existingFolder,
      updatedAt: new Date(now).toISOString(),
      ...(data.name !== undefined && { name: data.name }),
      ...(data.icon !== undefined && { icon: data.icon }),
      ...(data.parentId !== undefined && {
        parentId: data.parentId ?? undefined,
      }),
      ...(data.order !== undefined && { order: data.order }),
      ...(data.isPrivate !== undefined && { isPrivate: data.isPrivate }),
      ...(data.hideInAll !== undefined && { hideInAll: data.hideInAll }),
    };

    return updatedFolder;
  }

  /**
   * Delete folder
   * 删除文件夹
   */
  delete(id: string): boolean {
    const stmt = this.db.prepare("DELETE FROM folders WHERE id = ?");
    const result = stmt.run(id);
    return result.changes > 0;
  }

  /**
   * Reorder folders
   * 重新排序文件夹
   */
  reorder(ids: string[]): void {
    const stmt = this.db.prepare(
      "UPDATE folders SET sort_order = ? WHERE id = ?",
    );
    const transaction = this.db.transaction(() => {
      ids.forEach((id, index) => {
        stmt.run(index, id);
      });
    });
    transaction();
  }

  insertFolderDirect(folder: Folder): void {
    this.db.prepare(UPSERT_FOLDER_SQL).run({
      "@id": folder.id,
      "@owner_user_id": folder.ownerUserId ?? null,
      "@visibility": folder.visibility ?? "private",
      "@name": folder.name,
      "@icon": folder.icon ?? null,
      "@parent_id": folder.parentId ?? null,
      "@sort_order": folder.order ?? 0,
      "@is_private": toSqliteBooleanFlag(folder.isPrivate),
      "@hide_in_all": toSqliteBooleanFlag(folder.hideInAll),
      "@created_at": folder.createdAt
        ? new Date(folder.createdAt).getTime()
        : Date.now(),
      "@updated_at": folder.updatedAt
        ? new Date(folder.updatedAt).getTime()
        : Date.now(),
    });
  }

  /**
   * Convert database row to Folder object
   * 数据库行转 Folder 对象
   */
  private rowToFolder(row: FolderRow): Folder {
    return {
      id: row.id,
      ownerUserId: row.owner_user_id ?? undefined,
      visibility: (row.visibility as FolderVisibility) ?? "private",
      name: row.name,
      icon: row.icon ?? undefined,
      parentId: row.parent_id ?? undefined,
      order: row.sort_order,
      isPrivate: fromSqliteBooleanFlag(row.is_private),
      hideInAll: fromSqliteBooleanFlag(row.hide_in_all),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at || row.created_at).toISOString(),
    };
  }
}
