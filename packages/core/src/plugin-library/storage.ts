import fs from "fs";

import type {
  PluginLibraryEntry,
  PluginLibraryFile,
  PluginLibrarySnapshot,
  PluginMarketPreview,
  PluginMetadataUpdate,
  PluginVersion,
  PluginVersionFile,
  PluginVersionRollbackResult,
} from "@prompthub/shared/types/plugin";

import {
  CorePluginError,
  type PluginMarketCacheFile,
  getLegacyPluginMarketCacheFilePath,
  getPluginMarketCacheFilePath,
  nowIso,
  nowMs,
  parseJsonObject,
  safePluginUserNotes,
  safePluginUserTags,
  safeString,
  writeJsonFileAtomic,
} from "./shared";
import {
  createPluginVersionId,
  defaultLibrary,
  defaultMarketCache,
  defaultPluginVersions,
  normalizeLibrary,
  normalizeMarketCache,
  normalizePluginSafetyReport,
  normalizePluginVersionsFile,
  sortPluginVersions,
} from "./normalization";
import { buildPreviewCacheEntry } from "./marketplace";
import {
  readPluginPackageSnapshot,
  removePluginMaterialization,
  remapRestoredPluginPackage,
  writePluginPackageSnapshot,
} from "./package-materialization";
import { getUserDataPath } from "../runtime-paths";
import { getDatabase } from "@prompthub/db";
import { PluginStorage } from "../plugin-storage";

export class PluginLibraryStorage {
  private owner(): PluginStorage {
    return new PluginStorage(getDatabase(), getUserDataPath());
  }

  read(): PluginLibraryFile {
    const plugins = this.owner().read();
    return { ...defaultLibrary(), plugins,
      updatedAt: new Date(Math.max(0, ...plugins.map((plugin) => plugin.updatedAt))).toISOString() };
  }

  write(library: PluginLibraryFile): PluginLibraryFile {
    const next = normalizeLibrary(library);
    this.owner().writeLibraryDelta(next.plugins);
    const restored = this.read();
    const paths = new Map(
      restored.plugins.map((plugin) => [plugin.id, plugin.managedPath]),
    );
    for (const plugin of next.plugins) {
      if (paths.get(plugin.id) !== plugin.managedPath) {
        removePluginMaterialization(plugin.managedPath);
      }
    }
    return restored;
  }

  readVersions(): PluginVersionFile {
    const versions = this.owner().readVersions();
    return { ...defaultPluginVersions(), versions,
      updatedAt: versions.map((version) => version.createdAt).sort().at(-1) ?? new Date(0).toISOString() };
  }

  writeVersions(versionsFile: PluginVersionFile): PluginVersionFile {
    const next = normalizePluginVersionsFile(versionsFile);
    this.owner().write(this.read().plugins, next.versions);
    return this.readVersions();
  }

  /**
   * 按插件 ID 读取历史版本列表，先在 SQLite 中按 `plugin_id` 过滤再仅读取目标插件快照。
   *
   * @param pluginId 插件 ID
   * @returns 按版本号倒序排列的插件历史版本列表
   * @throws {CorePluginError} 当 `pluginId` 为空时抛出
   */
  getPluginVersions(pluginId: string): PluginVersion[] {
    const normalizedPluginId = safeString(pluginId);
    if (!normalizedPluginId) {
      throw new CorePluginError("INVALID_INPUT", "Plugin ID 不能为空");
    }
    return sortPluginVersions(
      this.owner().readVersionsForPlugin(normalizedPluginId),
    );
  }

  /**
   * 为单个插件创建快照版本，走单插件事务与定点暂存路径（不触碰其他插件）。
   *
   * @param pluginId 插件 ID
   * @param note 可选版本备注
   * @returns 创建并落库后的插件版本对象
   * @throws {CorePluginError} 当 `pluginId` 为空或插件不存在时抛出
   */
  createPluginVersion(pluginId: string, note?: string): PluginVersion {
    const normalizedPluginId = safeString(pluginId);
    if (!normalizedPluginId) {
      throw new CorePluginError("INVALID_INPUT", "Plugin ID 不能为空");
    }
    const owner = this.owner();
    const plugin = owner.readOne(normalizedPluginId);
    if (!plugin) {
      throw new CorePluginError("NOT_FOUND", `Plugin 不存在: ${pluginId}`);
    }

    const versionNumber = owner.nextVersionNumber(plugin.id);
    const packageSnapshot = readPluginPackageSnapshot(plugin);
    const version: PluginVersion = {
      id: createPluginVersionId(plugin.id, versionNumber),
      pluginId: plugin.id,
      version: versionNumber,
      note: safeString(note),
      createdAt: nowIso(),
      plugin,
      packageSnapshot,
    };
    return owner.createVersion(plugin, version);
  }

  rollbackPluginVersion(
    pluginId: string,
    version: number,
  ): PluginVersionRollbackResult | null {
    const normalizedPluginId = safeString(pluginId);
    if (!normalizedPluginId) {
      throw new CorePluginError("INVALID_INPUT", "Plugin ID 不能为空");
    }
    if (!Number.isFinite(version) || version < 1) {
      throw new CorePluginError(
        "INVALID_INPUT",
        "Plugin version 必须从 1 开始",
      );
    }

    const restoredVersion = this.getPluginVersions(normalizedPluginId).find(
      (item) => item.version === version,
    );
    if (!restoredVersion || !this.owner().readOne(normalizedPluginId)) {
      return null;
    }
    return this.persistPluginRollback(
      normalizedPluginId,
      version,
      restoredVersion,
    );
  }

  private persistPluginRollback(
    pluginId: string,
    version: number,
    restoredVersion: PluginVersion,
  ): PluginVersionRollbackResult {
    const safetyVersion = this.createPluginVersion(
      pluginId,
      `Rollback before restoring v${version}`,
    );
    let restoredPackage: ReturnType<typeof writePluginPackageSnapshot> | undefined;
    if (restoredVersion.packageSnapshot) {
      restoredPackage = writePluginPackageSnapshot(
        restoredVersion.packageSnapshot,
      );
    }
    const restoredPlugin = remapRestoredPluginPackage(
      {
        ...restoredVersion.plugin,
        updatedAt: nowMs(),
      },
      restoredPackage,
    );
    const persisted = this.owner().upsertPluginPackage(restoredPlugin);
    if (restoredPlugin.managedPath !== persisted.managedPath) {
      removePluginMaterialization(restoredPlugin.managedPath);
    }
    const published = this.read();
    const plugin = published.plugins.find((entry) => entry.id === pluginId);
    if (!plugin) {
      throw new Error("Published Plugin rollback is missing its Plugin");
    }
    return {
      plugin,
      library: published,
      restoredVersion,
      safetyVersion,
    };
  }

  /**
   * 定点删除单个插件的一条历史版本（含其快照目录），不重读或重写其他插件。
   *
   * @param pluginId 插件 ID
   * @param versionId 版本 ID
   * @returns 是否删除成功
   * @throws {CorePluginError} 当 `pluginId` 或 `versionId` 为空时抛出
   */
  deletePluginVersion(pluginId: string, versionId: string): boolean {
    const normalizedPluginId = safeString(pluginId);
    const normalizedVersionId = safeString(versionId);
    if (!normalizedPluginId || !normalizedVersionId) {
      throw new CorePluginError("INVALID_INPUT", "Plugin version 参数不能为空");
    }
    return this.owner().deleteVersion(normalizedPluginId, normalizedVersionId);
  }

  exportSnapshot(): PluginLibrarySnapshot {
    const library = this.read();
    const packages = library.plugins.flatMap((plugin) => {
      const snapshot = readPluginPackageSnapshot(plugin);
      return snapshot ? [snapshot] : [];
    });

    return {
      library,
      packages: packages.length > 0 ? packages : undefined,
    };
  }

  restoreSnapshot(snapshot: PluginLibrarySnapshot): PluginLibraryFile {
    const packageByPluginId = new Map(
      (snapshot.packages ?? []).map((pluginPackage) => [
        pluginPackage.pluginId,
        writePluginPackageSnapshot(pluginPackage),
      ]),
    );
    const library = normalizeLibrary(snapshot.library);
    return this.write({
      ...library,
      plugins: library.plugins.map((plugin) =>
        remapRestoredPluginPackage(plugin, packageByPluginId.get(plugin.id)),
      ),
    });
  }

  readMarketCache(): PluginMarketCacheFile {
    const primaryPath = getPluginMarketCacheFilePath();
    if (fs.existsSync(primaryPath)) {
      const raw = parseJsonObject(
        fs.readFileSync(primaryPath, "utf8"),
        "Plugin market cache",
      );
      return normalizeMarketCache(raw);
    }

    const legacyPath = getLegacyPluginMarketCacheFilePath();
    if (!fs.existsSync(legacyPath)) {
      return defaultMarketCache();
    }

    const raw = parseJsonObject(
      fs.readFileSync(legacyPath, "utf8"),
      "Plugin market cache",
    );
    const migrated = normalizeMarketCache(raw);
    writeJsonFileAtomic(primaryPath, migrated);
    return migrated;
  }

  writeMarketPreviewCache(preview: PluginMarketPreview): void {
    const cache = this.readMarketCache();
    const entry = buildPreviewCacheEntry(preview);
    const nextCache: PluginMarketCacheFile = {
      ...cache,
      updatedAt: nowIso(),
      entries: {
        ...cache.entries,
        [entry.id]: entry,
      },
    };
    writeJsonFileAtomic(getPluginMarketCacheFilePath(), nextCache);
  }

  /**
   * 更新单个插件的用户元数据（收藏、标签、备注、安全扫描报告），走单插件无文件重写事务。
   *
   * @param pluginId 插件 ID
   * @param metadata 待更新的元数据片段
   * @returns 更新后的完整插件库投影
   * @throws {CorePluginError} 当目标插件不存在时抛出
   */
  updatePluginMetadata(
    pluginId: string,
    metadata: PluginMetadataUpdate,
  ): PluginLibraryFile {
    const owner = this.owner();
    const plugin = owner.readOne(pluginId);
    if (!plugin) {
      throw new CorePluginError("NOT_FOUND", `Plugin 不存在: ${pluginId}`);
    }
    let isFavorite = plugin.isFavorite === true;
    if (typeof metadata.isFavorite === "boolean") {
      isFavorite = metadata.isFavorite;
    }
    let userTags = safePluginUserTags(plugin.userTags);
    if (Array.isArray(metadata.userTags)) {
      userTags = safePluginUserTags(metadata.userTags);
    }
    let userNotes = safePluginUserNotes(plugin.userNotes);
    if (typeof metadata.userNotes === "string") {
      userNotes = metadata.userNotes;
    }
    let safetyReport = normalizePluginSafetyReport(plugin.safetyReport);
    if (metadata.safetyReport !== undefined) {
      safetyReport = normalizePluginSafetyReport(metadata.safetyReport);
    }
    const nextPlugin: PluginLibraryEntry = {
      ...plugin,
      isFavorite,
      userTags,
      userNotes,
      safetyReport,
      updatedAt: nowMs(),
    };
    owner.upsertPluginMetadata(nextPlugin);
    return this.read();
  }
}
