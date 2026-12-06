import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  PluginDB,
  type DatabaseAdapter,
  type StoredPluginVersion,
} from "@prompthub/db";
import type {
  PluginFileSnapshot,
  PluginLibraryEntry,
  PluginVersion,
} from "@prompthub/shared/types/plugin";
import { collectPluginPackageFiles } from "./canonical-plugin-library";
import {
  createPortablePluginResourceEntry,
  parsePluginResourceSnapshot,
} from "./plugin-resource-schema";
import { encodeCanonicalResourceDirectory } from "./canonical-resource-path";
import {
  assertStoragePathComponentsSafe,
  resolveRuntimeStorageContext,
} from "./runtime-storage-context";
import {
  publishSqliteEntries,
  recoverSqliteEntryPublication,
} from "./sqlite-entry-publication";
import type { CanonicalEntryMutation } from "./canonical-entry-publication";

const OPERATION_KEY = "plugin-storage";

export function pluginFilesPath(
  root: string,
  id: string,
  identityRoot = root,
): string {
  return path.join(
    resolveRuntimeStorageContext(root, { identityRoot }).dataPath,
    "plugin-files",
    encodeCanonicalResourceDirectory(id),
  );
}

function snapshotFiles(directory: string): PluginFileSnapshot[] {
  if (!fs.existsSync(directory))
    throw new Error("Stored Plugin package is missing");
  return collectPluginPackageFiles(directory).map((file) => {
    const bytes = fs.readFileSync(file.sourcePath);
    return {
      relativePath: file.path,
      contentBase64: bytes.toString("base64"),
      size: bytes.length,
    };
  });
}
function writeFiles(directory: string, files: PluginFileSnapshot[]): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const destination = path.join(directory, file.relativePath);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.writeFileSync(destination, Buffer.from(file.contentBase64, "base64"), {
      flag: "wx",
      mode: 0o600,
    });
  }
}

export class PluginStorage {
  private readonly repository: PluginDB;
  constructor(
    private readonly database: DatabaseAdapter.Database,
    private readonly root: string,
    private readonly identityRoot = root,
  ) {
    this.repository = new PluginDB(database);
    recoverSqliteEntryPublication(database, root, OPERATION_KEY);
  }

  /**
   * 按插件 ID 读取并校验单条插件元数据记录。
   *
   * @param pluginId 插件 ID
   * @returns 校验通过的插件元数据；不存在时返回 `null`
   * @throws {Error} 当插件元数据不合法或数据库读取失败时抛出
   */
  readOne(pluginId: string): PluginLibraryEntry | null {
    const plugin = this.repository.get(pluginId);
    if (!plugin) {
      return null;
    }
    createPortablePluginResourceEntry(plugin);
    return plugin;
  }

  read(): PluginLibraryEntry[] {
    return this.repository.list().map((plugin) => {
      createPortablePluginResourceEntry(plugin);
      return plugin;
    });
  }

  private hydrateStoredVersion(stored: StoredPluginVersion): PluginVersion {
    const { version, hasPackageSnapshot } = stored;
    let files: PluginFileSnapshot[] = [];
    if (hasPackageSnapshot) {
      files = snapshotFiles(
        path.join(
          pluginFilesPath(this.root, version.pluginId, this.identityRoot),
          "versions",
          String(version.version),
        ),
      );
    }
    const versionInput: PluginVersion = {
      ...version,
    };
    if (hasPackageSnapshot) {
      versionInput.packageSnapshot = { pluginId: version.pluginId, files };
    }
    const parsed = parsePluginResourceSnapshot({
      plugin: version.plugin,
      versions: [versionInput],
      files: [],
    });
    return parsed.versions[0];
  }

  readVersions(): PluginVersion[] {
    return this.repository
      .versions()
      .map((stored) => this.hydrateStoredVersion(stored));
  }

  /**
   * 先按 `plugin_id` 在 SQLite 中过滤版本元数据，再仅读取该目标插件的快照文件。
   * 无关插件的磁盘打开数为 0，完整保留 schema 校验与文件完整性校验。
   *
   * @param pluginId 插件 ID
   * @returns 该插件的历史版本列表（含快照文件）
   * @throws {Error} 当目标快照目录缺失或版本元数据非法时抛出
   */
  readVersionsForPlugin(pluginId: string): PluginVersion[] {
    return this.repository
      .versionsByPlugin(pluginId)
      .map((stored) => this.hydrateStoredVersion(stored));
  }

  /**
   * 通过 SQL 聚合获取指定插件的下一个递增版本号，避免读取任何版本快照文件。
   *
   * @param pluginId 插件 ID
   * @returns 下一个可用版本号（从 1 开始）
   * @throws {Error} 当数据库查询失败时抛出
   */
  nextVersionNumber(pluginId: string): number {
    return this.repository.maxVersionNumber(pluginId) + 1;
  }

  private buildPersistedPlugin(
    portable: PluginLibraryEntry,
    hasFiles: boolean,
    retained: PluginLibraryEntry | undefined,
  ): PluginLibraryEntry {
    const managedDir = pluginFilesPath(
      this.root,
      portable.id,
      this.identityRoot,
    );
    const packagePath = path.join(managedDir, "current");
    const source: PluginLibraryEntry["source"] = {
      ...portable.source,
    };
    if (retained?.source.url) {
      source.url = retained.source.url;
    }
    const result: PluginLibraryEntry = {
      ...portable,
      source,
    };
    if (hasFiles) {
      result.managedPath = managedDir;
      result.localPackagePath = packagePath;
    }
    if (retained?.distributedTargetIds) {
      result.distributedTargetIds = retained.distributedTargetIds;
    }
    return result;
  }

  /**
   * 为单个插件创建一条历史版本：仅校验并定点暂存该版本的 `versions/<version>` 目录，
   * 在单插件事务中插入单条 `plugin_versions` 记录，完全不触碰其他插件与现有文件。
   *
   * @param plugin 所属插件当前记录
   * @param version 待落库的新版本（含可选包快照）
   * @returns 校验并落库后的版本记录
   * @throws {Error} 当插件不存在、版本归属不匹配、快照非法或发布失败时抛出（自动回滚）
   */
  createVersion(
    plugin: PluginLibraryEntry,
    version: PluginVersion,
  ): PluginVersion {
    if (version.pluginId !== plugin.id) {
      throw new Error("Plugin version owner is absent");
    }
    if (!this.repository.get(plugin.id)) {
      throw new Error("Plugin version owner is absent");
    }
    const parsed = parsePluginResourceSnapshot({
      plugin: createPortablePluginResourceEntry(version.plugin),
      versions: [version],
      files: [],
    });
    const validatedVersion = parsed.versions[0];
    const entries: CanonicalEntryMutation[] = [];
    if (validatedVersion.packageSnapshot !== undefined) {
      const snapshotFilesToWrite = validatedVersion.packageSnapshot.files;
      const versionTargetPath = path.join(
        pluginFilesPath(this.root, plugin.id, this.identityRoot),
        "versions",
        String(validatedVersion.version),
      );
      assertStoragePathComponentsSafe(this.root, versionTargetPath);
      entries.push({
        targetPath: versionTargetPath,
        prepare(stage) {
          writeFiles(stage, snapshotFilesToWrite);
        },
      });
    }
    const { packageSnapshot, ...versionMeta } = validatedVersion;
    const storedEntry: StoredPluginVersion = {
      version: versionMeta,
      hasPackageSnapshot: packageSnapshot !== undefined,
    };
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      entries,
      commit: () => {
        this.repository.insertVersion(storedEntry);
      },
    });
    return validatedVersion;
  }

  /**
   * 定点删除单个插件的指定历史版本及其对应快照目录，不重写其他版本或插件。
   *
   * @param pluginId 插件 ID
   * @param versionId 版本 ID
   * @returns 是否找到并删除了该版本
   * @throws {Error} 当路径校验或事务发布失败时抛出
   */
  deleteVersion(pluginId: string, versionId: string): boolean {
    const existing = this.repository
      .versionsByPlugin(pluginId)
      .find((entry) => entry.version.id === versionId);
    if (!existing) {
      return false;
    }
    const entries: CanonicalEntryMutation[] = [];
    if (existing.hasPackageSnapshot) {
      const versionTargetPath = path.join(
        pluginFilesPath(this.root, pluginId, this.identityRoot),
        "versions",
        String(existing.version.version),
      );
      assertStoragePathComponentsSafe(this.root, versionTargetPath);
      entries.push({
        targetPath: versionTargetPath,
        delete: true,
      });
    }
    let deleted = false;
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      entries,
      commit: () => {
        deleted = this.repository.deleteVersion(pluginId, versionId);
      },
    });
    return deleted;
  }

  /**
   * 在单插件事务中仅更新该插件的元数据（不重读或重写磁盘包文件与版本表）。
   *
   * @param plugin 更新后的插件对象
   * @returns 落库后的插件记录
   * @throws {Error} 当插件元数据校验失败或数据库写入失败时抛出
   */
  upsertPluginMetadata(plugin: PluginLibraryEntry): PluginLibraryEntry {
    const portable = createPortablePluginResourceEntry(plugin);
    const hasFiles = Boolean(plugin.localPackagePath);
    const persisted = this.buildPersistedPlugin(portable, hasFiles, plugin);
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      entries: [],
      commit: () => {
        this.repository.upsertPlugin(persisted);
      },
    });
    return persisted;
  }

  /**
   * 在单插件事务中更新单个插件的当前包目录（`current/`）与元数据，
   * 保持该插件的 `versions/` 目录以及其他插件的所有文件与 SQL 行完全不变。
   *
   * @param plugin 待写入的插件记录
   * @returns 落库后的插件记录
   * @throws {Error} 当包目录缺失、校验失败或发布失败时抛出（自动回滚）
   */
  upsertPluginPackage(plugin: PluginLibraryEntry): PluginLibraryEntry {
    const candidate = plugin.localPackagePath ?? plugin.source.localPackagePath;
    if (candidate && !fs.existsSync(candidate)) {
      throw new Error(`Plugin package is missing: ${plugin.id}`);
    }
    let files: PluginFileSnapshot[] = [];
    if (candidate) {
      files = snapshotFiles(candidate);
    }
    const parsed = parsePluginResourceSnapshot({
      plugin: createPortablePluginResourceEntry(plugin),
      versions: [],
      files,
    });
    const managedDir = pluginFilesPath(
      this.root,
      parsed.plugin.id,
      this.identityRoot,
    );
    const currentDir = path.join(managedDir, "current");
    const entries: CanonicalEntryMutation[] = [];
    if (parsed.files.length > 0) {
      assertStoragePathComponentsSafe(this.root, currentDir);
      const snapshotFilesToWrite = parsed.files;
      entries.push({
        targetPath: currentDir,
        prepare(stage) {
          writeFiles(stage, snapshotFilesToWrite);
        },
      });
    } else if (fs.existsSync(currentDir)) {
      assertStoragePathComponentsSafe(this.root, currentDir);
      entries.push({
        targetPath: currentDir,
        delete: true,
      });
    }
    const persisted = this.buildPersistedPlugin(
      parsed.plugin,
      parsed.files.length > 0,
      plugin,
    );
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      entries,
      commit: () => {
        this.repository.upsertPlugin(persisted);
      },
    });
    return persisted;
  }

  /**
   * 以增量方式写入插件库：未改动的插件 0 磁盘读、0 磁盘写、0 SQL 写；
   * 仅对新增/变更/删除的插件执行定点暂存与单事务增量提交，保留所有既有版本历史。
   *
   * @param plugins 目标插件列表
   * @returns 无返回值
   * @throws {Error} 当存在重复插件 ID、缺失包目录或发布失败时抛出（自动回滚）
   */
  writeLibraryDelta(plugins: PluginLibraryEntry[]): void {
    const incomingIds = new Set(plugins.map((plugin) => plugin.id));
    if (incomingIds.size !== plugins.length) {
      throw new Error("Duplicate Plugin identity");
    }
    const existingList = this.repository.list();
    const existingById = new Map<string, PluginLibraryEntry>();
    for (const entry of existingList) {
      existingById.set(entry.id, entry);
    }

    const entries: CanonicalEntryMutation[] = [];
    const deletedPluginIds: string[] = [];
    const upsertedPlugins: PluginLibraryEntry[] = [];

    for (const existing of existingList) {
      if (!incomingIds.has(existing.id)) {
        const pluginDir = pluginFilesPath(
          this.root,
          existing.id,
          this.identityRoot,
        );
        assertStoragePathComponentsSafe(this.root, pluginDir);
        entries.push({
          targetPath: pluginDir,
          delete: true,
        });
        deletedPluginIds.push(existing.id);
      }
    }

    for (const plugin of plugins) {
      const existing = existingById.get(plugin.id);
      const managedDir = pluginFilesPath(
        this.root,
        plugin.id,
        this.identityRoot,
      );
      const canonicalCurrentDir = path.join(managedDir, "current");
      const candidate =
        plugin.localPackagePath ?? plugin.source.localPackagePath;
      const isAlreadyCanonical =
        existing !== undefined &&
        existing.localPackagePath === canonicalCurrentDir &&
        candidate === canonicalCurrentDir;

      if (existing !== undefined && isAlreadyCanonical && isDeepStrictEqual(existing, plugin)) {
        continue;
      }

      if (isAlreadyCanonical) {
        const portable = createPortablePluginResourceEntry(plugin);
        upsertedPlugins.push(
          this.buildPersistedPlugin(portable, true, plugin),
        );
        continue;
      }

      if (candidate && !fs.existsSync(candidate)) {
        throw new Error(`Plugin package is missing: ${plugin.id}`);
      }
      let files: PluginFileSnapshot[] = [];
      if (candidate) {
        files = snapshotFiles(candidate);
      }
      const parsed = parsePluginResourceSnapshot({
        plugin: createPortablePluginResourceEntry(plugin),
        versions: [],
        files,
      });
      if (parsed.files.length > 0) {
        assertStoragePathComponentsSafe(this.root, canonicalCurrentDir);
        const filesToWrite = parsed.files;
        entries.push({
          targetPath: canonicalCurrentDir,
          prepare(stage) {
            writeFiles(stage, filesToWrite);
          },
        });
      } else if (existing?.localPackagePath && fs.existsSync(canonicalCurrentDir)) {
        assertStoragePathComponentsSafe(this.root, canonicalCurrentDir);
        entries.push({
          targetPath: canonicalCurrentDir,
          delete: true,
        });
      }
      upsertedPlugins.push(
        this.buildPersistedPlugin(
          parsed.plugin,
          parsed.files.length > 0,
          plugin,
        ),
      );
    }

    if (deletedPluginIds.length === 0 && upsertedPlugins.length === 0) {
      return;
    }

    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      entries,
      commit: () => {
        this.repository.applyDelta({
          deletedPluginIds,
          upsertedPlugins,
        });
      },
    });
  }

  capture(): ReturnType<typeof parsePluginResourceSnapshot>[] {
    const versions = new Map<string, PluginVersion[]>();
    for (const version of this.readVersions()) {
      const group = versions.get(version.pluginId) ?? [];
      group.push(version);
      versions.set(version.pluginId, group);
    }
    return this.read().map((plugin) =>
      parsePluginResourceSnapshot({
        plugin: createPortablePluginResourceEntry(plugin),
        versions: versions.get(plugin.id) ?? [],
        files: plugin.localPackagePath
          ? snapshotFiles(plugin.localPackagePath)
          : [],
      }),
    );
  }

  preparePublication(
    plugins: PluginLibraryEntry[],
    versions: PluginVersion[],
  ): { entries: CanonicalEntryMutation[]; commit: () => void } {
    const groups = new Map<string, PluginVersion[]>(),
      ids = new Set(plugins.map((plugin) => plugin.id));
    if (
      ids.size !== plugins.length ||
      new Set(versions.map((version) => version.id)).size !== versions.length
    )
      throw new Error("Duplicate Plugin identity");
    for (const version of versions) {
      if (!ids.has(version.pluginId))
        throw new Error("Plugin version owner is absent");
      const group = groups.get(version.pluginId) ?? [];
      group.push(version);
      groups.set(version.pluginId, group);
    }
    const snapshots = plugins.map((plugin) => {
      const candidate =
        plugin.localPackagePath ?? plugin.source.localPackagePath;
      if (candidate && !fs.existsSync(candidate))
        throw new Error(`Plugin package is missing: ${plugin.id}`);
      return parsePluginResourceSnapshot({
        plugin: createPortablePluginResourceEntry(plugin),
        versions: groups.get(plugin.id) ?? [],
        files: candidate ? snapshotFiles(candidate) : [],
      });
    });
    return this.prepareSnapshots(snapshots, plugins);
  }

  prepareSnapshots(
    snapshots: ReturnType<typeof parsePluginResourceSnapshot>[],
    localPlugins = this.read(),
  ): { entries: CanonicalEntryMutation[]; commit: () => void } {
    const parsed = snapshots.map(parsePluginResourceSnapshot),
      ids = new Set(parsed.map((entry) => entry.plugin.id));
    if (ids.size !== parsed.length)
      throw new Error("Duplicate Plugin identity");
    const versionIds = parsed.flatMap((snapshot) =>
      snapshot.versions.map((version) => version.id),
    );
    if (new Set(versionIds).size !== versionIds.length)
      throw new Error("Duplicate Plugin version identity");
    const local = new Map(localPlugins.map((plugin) => [plugin.id, plugin]));
    const entries: CanonicalEntryMutation[] = parsed.map((snapshot) => ({
      targetPath: pluginFilesPath(
        this.root,
        snapshot.plugin.id,
        this.identityRoot,
      ),
      prepare(stage) {
        fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
        if (snapshot.files.length)
          writeFiles(path.join(stage, "current"), snapshot.files);
        for (const version of snapshot.versions)
          if (version.packageSnapshot)
            writeFiles(
              path.join(stage, "versions", String(version.version)),
              version.packageSnapshot.files,
            );
      },
    }));
    for (const plugin of this.read())
      if (!ids.has(plugin.id))
        entries.push({
          targetPath: pluginFilesPath(this.root, plugin.id, this.identityRoot),
          delete: true,
        });
    for (const entry of entries)
      assertStoragePathComponentsSafe(this.root, entry.targetPath);
    const plugins = parsed.map(({ plugin, files }) => {
      const retained = local.get(plugin.id),
        packagePath = path.join(
          pluginFilesPath(this.root, plugin.id, this.identityRoot),
          "current",
        );
      return {
        ...plugin,
        ...(files.length
          ? {
              managedPath: pluginFilesPath(
                this.root,
                plugin.id,
                this.identityRoot,
              ),
              localPackagePath: packagePath,
            }
          : {}),
        ...(retained?.distributedTargetIds
          ? { distributedTargetIds: retained.distributedTargetIds }
          : {}),
        source: {
          ...plugin.source,
          ...(retained?.source.url ? { url: retained.source.url } : {}),
        },
      };
    });
    const histories = parsed.flatMap((snapshot) =>
      snapshot.versions.map(({ packageSnapshot, ...version }) => ({
        version,
        hasPackageSnapshot: packageSnapshot !== undefined,
      })),
    );
    return {
      entries,
      commit: () => this.repository.replace(plugins, histories),
    };
  }

  restoreSnapshots(
    snapshots: ReturnType<typeof parsePluginResourceSnapshot>[],
  ): void {
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      ...this.prepareSnapshots(snapshots),
    });
  }

  write(plugins: PluginLibraryEntry[], versions: PluginVersion[]): void {
    const prepared = this.preparePublication(plugins, versions);
    publishSqliteEntries(this.database, {
      rootPath: this.root,
      operationKey: OPERATION_KEY,
      ...prepared,
    });
  }
}
