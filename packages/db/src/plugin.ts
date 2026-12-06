import type {
  PluginLibraryEntry,
  PluginVersion,
} from "@prompthub/shared/types/plugin";
import type Database from "./adapter";

export const PLUGIN_SCHEMA_VERSION = 9;
export const PLUGIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  installed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_versions (
  id TEXT PRIMARY KEY NOT NULL,
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK(version > 0),
  created_at TEXT NOT NULL,
  note TEXT,
  metadata_json TEXT NOT NULL,
  has_package_snapshot INTEGER NOT NULL CHECK(has_package_snapshot IN (0,1)),
  UNIQUE(plugin_id, version)
);
`;

export interface StoredPluginVersion {
  version: Omit<PluginVersion, "packageSnapshot">;
  hasPackageSnapshot: boolean;
}

export interface PluginDeltaMutation {
  upsertedPlugins?: PluginLibraryEntry[];
  deletedPluginIds?: string[];
  insertedVersions?: StoredPluginVersion[];
  deletedVersions?: Array<{ pluginId: string; versionId: string }>;
  replacedPluginVersions?: Array<{
    pluginId: string;
    versions: StoredPluginVersion[];
  }>;
}
interface PluginRow {
  id: string;
  name: string;
  installed_at: number;
  updated_at: number;
  metadata_json: string;
}
interface VersionRow {
  id: string;
  plugin_id: string;
  version: number;
  created_at: string;
  note: string | null;
  metadata_json: string;
  has_package_snapshot: number;
}

function metadata(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid Plugin metadata JSON");
  return parsed as Record<string, unknown>; // JSON shape is validated before reconstruction by the domain owner.
}

function rowToPlugin(row: PluginRow): PluginLibraryEntry {
  return {
    ...metadata(row.metadata_json),
    id: row.id,
    name: row.name,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  } as PluginLibraryEntry; // Core validates the reconstructed sparse metadata.
}

function rowToStoredVersion(row: VersionRow): StoredPluginVersion {
  const version: Omit<PluginVersion, "packageSnapshot"> = {
    id: row.id,
    pluginId: row.plugin_id,
    version: row.version,
    createdAt: row.created_at,
    plugin: metadata(row.metadata_json) as unknown as PluginLibraryEntry,
  };
  if (row.note !== null) {
    version.note = row.note;
  }
  return {
    version,
    hasPackageSnapshot: row.has_package_snapshot === 1,
  };
}

export class PluginDB {
  constructor(private readonly db: Database.Database) {}

  /**
   * 按 ID 查询单个插件的元数据记录。
   *
   * @param pluginId 插件 ID
   * @returns 匹配的插件元数据；不存在时返回 `null`
   * @throws {Error} 当元数据 JSON 非法或数据库查询失败时抛出
   */
  get(pluginId: string): PluginLibraryEntry | null {
    const row = this.db.get(
      "SELECT * FROM plugins WHERE id = ?",
      pluginId,
    ) as PluginRow | undefined;
    if (!row) {
      return null;
    }
    return rowToPlugin(row);
  }

  list(): PluginLibraryEntry[] {
    const rows = this.db.all(
      "SELECT * FROM plugins ORDER BY id",
    ) as PluginRow[]; // Fixed owned table columns.
    return rows.map(rowToPlugin);
  }

  versions(): StoredPluginVersion[] {
    const rows = this.db.all(
      "SELECT * FROM plugin_versions ORDER BY plugin_id, version",
    ) as VersionRow[]; // Fixed owned table columns.
    return rows.map(rowToStoredVersion);
  }

  /**
   * 仅按 `plugin_id` 过滤查询目标插件的历史版本元数据行，避免扫描无关插件。
   *
   * @param pluginId 插件 ID
   * @returns 按版本号升序排列的存储版本列表
   * @throws {Error} 当元数据 JSON 非法或数据库查询失败时抛出
   */
  versionsByPlugin(pluginId: string): StoredPluginVersion[] {
    const rows = this.db.all(
      "SELECT * FROM plugin_versions WHERE plugin_id = ? ORDER BY version",
      pluginId,
    ) as VersionRow[];
    return rows.map(rowToStoredVersion);
  }

  /**
   * 查询指定插件当前已落库的最大版本号，用于无全表扫描递增版本号。
   *
   * @param pluginId 插件 ID
   * @returns 当前最大版本号；尚无版本时返回 `0`
   * @throws {Error} 当数据库查询失败时抛出
   */
  maxVersionNumber(pluginId: string): number {
    const row = this.db.get(
      "SELECT COALESCE(MAX(version), 0) AS max_version FROM plugin_versions WHERE plugin_id = ?",
      pluginId,
    ) as { max_version: number } | undefined;
    if (!row || typeof row.max_version !== "number") {
      return 0;
    }
    return row.max_version;
  }

  /**
   * 在当前或新事务中写入/更新单个插件记录（不触碰无关插件和版本表）。
   *
   * @param plugin 插件元数据对象
   * @returns 无返回值
   * @throws {Error} 当写入违反约束或数据库出错时抛出
   */
  upsertPlugin(plugin: PluginLibraryEntry): void {
    const { id, name, installedAt, updatedAt, ...rest } = plugin;
    this.db.run(
      `INSERT INTO plugins (id,name,installed_at,updated_at,metadata_json) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, installed_at=excluded.installed_at,
      updated_at=excluded.updated_at, metadata_json=excluded.metadata_json`,
      id,
      name,
      installedAt,
      updatedAt,
      JSON.stringify(rest),
    );
  }

  /**
   * 删除指定插件行（外键 `ON DELETE CASCADE` 会自动级联删除该插件的版本行）。
   *
   * @param pluginId 插件 ID
   * @returns 是否确实删除了记录
   * @throws {Error} 当数据库删除失败时抛出
   */
  deletePlugin(pluginId: string): boolean {
    const result = this.db.run("DELETE FROM plugins WHERE id = ?", pluginId);
    return result.changes > 0;
  }

  /**
   * 插入单条插件版本记录（不清空或重写其他插件的版本行）。
   *
   * @param entry 待落库的版本元数据与快照标记
   * @returns 无返回值
   * @throws {Error} 当主键/唯一键冲突、外键不存在或数据库出错时抛出
   */
  insertVersion(entry: StoredPluginVersion): void {
    let snapshotFlag = 0;
    if (entry.hasPackageSnapshot) {
      snapshotFlag = 1;
    }
    let noteValue: string | null = null;
    if (entry.version.note !== undefined) {
      noteValue = entry.version.note;
    }
    this.db.run(
      `INSERT INTO plugin_versions (id,plugin_id,version,created_at,note,metadata_json,has_package_snapshot)
      VALUES (?,?,?,?,?,?,?)`,
      entry.version.id,
      entry.version.pluginId,
      entry.version.version,
      entry.version.createdAt,
      noteValue,
      JSON.stringify(entry.version.plugin),
      snapshotFlag,
    );
  }

  /**
   * 定点删除指定插件的单条历史版本记录。
   *
   * @param pluginId 插件 ID
   * @param versionId 版本 ID
   * @returns 是否确实删除了记录
   * @throws {Error} 当数据库删除失败时抛出
   */
  deleteVersion(pluginId: string, versionId: string): boolean {
    const result = this.db.run(
      "DELETE FROM plugin_versions WHERE plugin_id = ? AND id = ?",
      pluginId,
      versionId,
    );
    return result.changes > 0;
  }

  /**
   * 在单次事务中按增量方式提交插件及版本的定点增删改，避免全表清空重写。
   *
   * @param delta 增量变更集合
   * @returns 无返回值
   * @throws {Error} 当任一步 SQL 失败时回滚整个事务并向上抛出异常
   */
  applyDelta(delta: PluginDeltaMutation): void {
    const run = () => {
      for (const pluginId of delta.deletedPluginIds ?? []) {
        this.deletePlugin(pluginId);
      }
      for (const plugin of delta.upsertedPlugins ?? []) {
        this.upsertPlugin(plugin);
      }
      for (const target of delta.deletedVersions ?? []) {
        this.deleteVersion(target.pluginId, target.versionId);
      }
      for (const replacement of delta.replacedPluginVersions ?? []) {
        this.db.run(
          "DELETE FROM plugin_versions WHERE plugin_id = ?",
          replacement.pluginId,
        );
        for (const entry of replacement.versions) {
          this.insertVersion(entry);
        }
      }
      for (const entry of delta.insertedVersions ?? []) {
        this.insertVersion(entry);
      }
    };
    if (this.db.inTransaction) {
      run();
      return;
    }
    this.db.transaction(run)();
  }

  replace(
    plugins: PluginLibraryEntry[],
    versions: StoredPluginVersion[],
  ): void {
    this.db.transaction(() => {
      const accepted = new Set(plugins.map((plugin) => plugin.id));
      for (const plugin of this.list())
        if (!accepted.has(plugin.id))
          this.db.run("DELETE FROM plugins WHERE id = ?", plugin.id);
      for (const plugin of plugins) {
        this.upsertPlugin(plugin);
      }
      this.db.run("DELETE FROM plugin_versions");
      for (const entry of versions) {
        this.insertVersion(entry);
      }
    })();
  }
}
