import path from "node:path";
import { getCacheDir, getDataDir, getUserDataPath } from "@prompthub/core";
import {
  SKILL_PLATFORMS,
  type SkillPlatform,
  type SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import type Database from "../database/sqlite";
import { SkillDB } from "../database/skill";
import {
  getPlatformSkillsDir,
  resolvePlatformPath,
} from "./skill-installer-utils";
import {
  type AntigravityMigrationCheckpoint,
  ANTIGRAVITY_LINK_MIGRATION,
  migrateAntigravitySkillLinksV1,
} from "./migrations/antigravity-skill-links-v1";
import {
  type AntigravityCliMigrationCheckpoint,
  ANTIGRAVITY_CLI_SKILLS_MIGRATION,
  migrateAntigravityCliSkillsV1,
} from "./migrations/antigravity-cli-skills-v1";

const LEGACY_ANTIGRAVITY_SKILLS_TEMPLATE = "~/.gemini/antigravity/skills";
const LEGACY_ANTIGRAVITY_CLI_SKILLS_TEMPLATE =
  "~/.gemini/antigravity-cli/skills";

/**
 * 解析当前运行操作系统对应的平台路径模板键。
 *
 * @returns `darwin` / `win32` / `linux`
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveCurrentOsKey(): SkillPlatformOsKey {
  if (process.platform === "win32") {
    return "win32";
  }
  if (process.platform === "darwin") {
    return "darwin";
  }
  return "linux";
}

/**
 * 计算平台默认 Skills 目录的规范化绝对路径，用于判定用户是否显式覆写了自定义目标目录。
 *
 * @param platform - 平台定义对象
 * @returns 默认 Skills 目录绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveDefaultSkillsDir(platform: SkillPlatform): string {
  const osKey = resolveCurrentOsKey();
  const rootTemplate = platform.rootDir[osKey] || platform.rootDir.linux;
  return path.join(
    resolvePlatformPath(rootTemplate),
    ...platform.skillsRelativePath.split(/[\\/]+/).filter(Boolean),
  );
}

/**
 * 检查指定启动迁移记录是否已落库执行。
 *
 * @param database - SQLite 数据库实例
 * @param migrationName - 迁移名称
 * @returns 是否已执行
 * @throws {Error} 数据库查询失败时抛出异常
 */
function isMigrationApplied(
  database: Database.Database,
  migrationName: string,
): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 FROM schema_migrations WHERE name = ?")
      .get(migrationName),
  );
}

/**
 * 记录启动迁移完成回执。
 *
 * @param database - SQLite 数据库实例
 * @param migrationName - 迁移名称
 * @throws {Error} 数据库写入失败时抛出异常
 */
function markMigrationApplied(
  database: Database.Database,
  migrationName: string,
): void {
  database
    .prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)")
    .run(migrationName, Date.now());
}

/**
 * 在工作区水合完成后、业务开放前执行平台 Skill 历史目录的一次性可恢复升级迁移：
 * 1. `antigravity-skill-links-v1`：旧 `~/.gemini/antigravity/skills` → `~/.gemini/config/skills`；
 * 2. `antigravity-cli-skills-v1`：旧 `~/.gemini/antigravity-cli/skills` → `~/.gemini/config/skills`。
 *
 * @param database - SQLite 数据库实例
 * @param checkpoint - 可选的测试中断注入回调（用于 `antigravity-skill-links-v1` 恢复测试）
 * @param cliCheckpoint - 可选的测试中断注入回调（用于 `antigravity-cli-skills-v1` 恢复测试）
 * @returns 本次启动实际迁移或收敛的受管 Skill 总数
 * @throws {Error} 平台定义缺失、路径冲突、激活写入失败或恢复失败时抛出异常（此时绝不写入完成标记）
 */
export function upgradeSkillPlatformDataOnStartup(
  database: Database.Database,
  checkpoint?: (phase: AntigravityMigrationCheckpoint) => void,
  cliCheckpoint?: (phase: AntigravityCliMigrationCheckpoint) => void,
): number {
  let totalMigrated = 0;
  let cachedSkills: ReturnType<SkillDB["getAll"]> | null = null;
  const loadSkills = () => {
    if (cachedSkills === null) {
      cachedSkills = new SkillDB(database).getAll();
    }
    return cachedSkills;
  };

  if (!isMigrationApplied(database, ANTIGRAVITY_LINK_MIGRATION)) {
    const antigravity = SKILL_PLATFORMS.find(
      (entry) => entry.id === "antigravity",
    );
    if (!antigravity) {
      throw new Error("Antigravity platform definition is missing");
    }
    const currentDefault = resolveDefaultSkillsDir(antigravity);
    const destination = getPlatformSkillsDir(antigravity);
    // 用户显式覆写了自定义目标目录时不覆盖其配置。
    if (path.resolve(destination) === path.resolve(currentDefault)) {
      totalMigrated += migrateAntigravitySkillLinksV1({
        profile: getUserDataPath(),
        oldRoot: resolvePlatformPath(LEGACY_ANTIGRAVITY_SKILLS_TEMPLATE),
        newRoot: destination,
        managedSkillsRoot: path.join(getDataDir(), "skills"),
        workspaceRoot: path.join(getCacheDir(), "skill-workspaces"),
        skills: loadSkills(),
        checkpoint,
      });
      markMigrationApplied(database, ANTIGRAVITY_LINK_MIGRATION);
    }
  }

  if (!isMigrationApplied(database, ANTIGRAVITY_CLI_SKILLS_MIGRATION)) {
    const antigravityCli = SKILL_PLATFORMS.find(
      (entry) => entry.id === "antigravity-cli",
    );
    if (!antigravityCli) {
      throw new Error("Antigravity CLI platform definition is missing");
    }
    const currentDefault = resolveDefaultSkillsDir(antigravityCli);
    const destination = getPlatformSkillsDir(antigravityCli);
    if (path.resolve(destination) === path.resolve(currentDefault)) {
      totalMigrated += migrateAntigravityCliSkillsV1({
        profile: getUserDataPath(),
        oldRoot: resolvePlatformPath(LEGACY_ANTIGRAVITY_CLI_SKILLS_TEMPLATE),
        newRoot: destination,
        managedSkillsRoot: path.join(getDataDir(), "skills"),
        workspaceRoot: path.join(getCacheDir(), "skill-workspaces"),
        skills: loadSkills(),
        checkpoint: cliCheckpoint,
      });
      markMigrationApplied(database, ANTIGRAVITY_CLI_SKILLS_MIGRATION);
    }
  }

  return totalMigrated;
}
