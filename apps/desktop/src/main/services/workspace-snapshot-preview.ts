import path from "node:path";
import { DatabaseAdapter } from "@prompthub/db";
import type { PortableSnapshotResult } from "@prompthub/core/portable-snapshot";

const COUNT_TABLES: Readonly<Record<string, string>> = {
  prompts: "prompts",
  folders: "folders",
  versions: "prompt_versions",
  promptRelations: "prompt_relations",
  outputFormatItems: "prompt_output_format_items",
  rules: "rules",
  skills: "skills",
  skillVersions: "skill_versions",
  mcpServers: "mcp_servers",
  plugins: "plugins",
};

const FILE_COUNT_PREFIXES: Readonly<Record<string, string>> = {
  skillFiles: "data/skills/",
  pluginFiles: "data/plugins/",
  images: "data/assets/images/",
  videos: "data/assets/videos/",
};

/**
 * 直接从已净化的 SQLite 数据库与归档路径列表汇总展示计数（无需将文件先全量拷贝进快照目录）。
 *
 * @param databasePath - 只读 SQLite 数据库绝对路径
 * @param archivePaths - 归档条目相对路径列表
 * @returns 各类业务记录与文件计数映射
 * @throws {Error} 当数据库打开或查询失败时抛出异常
 */
export function workspaceSnapshotCountsFromDatabase(
  databasePath: string,
  archivePaths: readonly string[],
): Record<string, number> {
  const db = new DatabaseAdapter(databasePath, { readOnly: true });
  try {
    const present = new Set(
      (
        db.all("SELECT name FROM sqlite_master WHERE type='table'") as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    const counts: Record<string, number> = {};
    for (const [key, table] of Object.entries(COUNT_TABLES)) {
      if (!present.has(table)) {
        counts[key] = 0;
        continue;
      }
      const row = db.get(`SELECT COUNT(*) AS count FROM "${table}"`) as {
        count: number;
      };
      counts[key] = row.count;
    }

    // 平台自动发现会生成空的默认规则行，不计入用户已保存的 Rules 数量；数据库本身仍完整保留全部行。
    if (present.has("rules")) {
      const row = db.get(
        "SELECT COUNT(*) AS count FROM rules WHERE scope = 'project' OR platform_id LIKE 'custom:%' OR current_version > 0 OR content_hash <> ''",
      ) as { count: number };
      counts.rules = row.count;
    }

    for (const [key, prefix] of Object.entries(FILE_COUNT_PREFIXES)) {
      counts[key] = archivePaths.filter((entryPath) =>
        entryPath.startsWith(prefix),
      ).length;
    }

    return counts;
  } finally {
    db.close();
  }
}

/**
 * 根据已落盘的工作区便携快照生成预览计数摘要，供导入预览与远端传输展示使用。
 *
 * @param snapshot - 已校验的工作区便携快照结果
 * @returns 预览摘要对象
 * @throws {Error} 当快照数据库不可读或损坏时抛出异常
 */
export function workspaceSnapshotPreview(snapshot: PortableSnapshotResult): {
  kind: "prompthub-workspace-snapshot-preview";
  exportedAt: string;
  counts: Record<string, number>;
} {
  const databasePath = path.join(snapshot.path, "data/prompthub.db");
  const archivePaths = snapshot.manifest.entries.map((entry) => entry.path);
  const counts = workspaceSnapshotCountsFromDatabase(
    databasePath,
    archivePaths,
  );
  return {
    kind: "prompthub-workspace-snapshot-preview",
    exportedAt: snapshot.manifest.createdAt,
    counts,
  };
}
