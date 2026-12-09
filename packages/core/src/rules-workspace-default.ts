import os from "node:os";

import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import type { BuiltinAgentOverrideConfig } from "@prompthub/shared/types";

import { readAgentManagementSettings } from "./agent-management/agent-settings-repository";
import { RuleDB, initDatabase } from "./database";
import {
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
} from "./platform-paths";
import { createRulesWorkspaceService } from "./rules-workspace";
import { getRulesDir, getUserDataPath } from "./runtime-paths";
import { assertStorageMaintenanceAvailable } from "./storage-maintenance-intent";

/**
 * 读取当前 SQLite 设置中已持久化的内置 Agent 覆盖配置，保证 CLI 默认规则工作区与
 * `agent get` 始终优先采用显式保存的自定义根目录与规则相对路径。
 *
 * @param platformId - 内置平台标识
 * @returns 对应的覆盖配置或 `undefined`
 * @throws {Error} 当数据库初始化失败或设置 JSON 损坏时抛出
 */
function readPersistedBuiltinAgentOverride(
  platformId: string,
): BuiltinAgentOverrideConfig | undefined {
  const settings = readAgentManagementSettings(initDatabase());
  return settings.builtinAgentOverrides[platformId];
}

/**
 * 结合持久化自定义根目录覆盖项解析平台根目录。
 *
 * @param platform - 内置平台定义
 * @returns 生效的平台根目录绝对路径
 * @throws {Error} 当数据库初始化失败或设置 JSON 损坏时抛出
 */
function resolveCoreRulePlatformRootDir(platform: SkillPlatform): string {
  const override = readPersistedBuiltinAgentOverride(platform.id);
  return getDefaultPlatformRootDir(
    platform,
    process.platform,
    process.env,
    os.homedir(),
    override?.rootPath,
  );
}

/**
 * 结合持久化自定义根目录与规则相对路径覆盖项解析平台全局规则文件绝对路径。
 *
 * @param platform - 内置平台定义
 * @returns 生效的全局规则文件绝对路径或 `null`
 * @throws {Error} 当数据库初始化失败或设置 JSON 损坏时抛出
 */
function resolveCoreRulePlatformGlobalRulePath(
  platform: SkillPlatform,
): string | null {
  const override = readPersistedBuiltinAgentOverride(platform.id);
  return getDefaultPlatformGlobalRulePath(
    platform,
    process.platform,
    process.env,
    os.homedir(),
    override?.rootPath,
    override?.rulesRelativePath,
  );
}

export const coreRulesWorkspaceService = createRulesWorkspaceService({
  getRulesDir,
  assertStorageAvailable: () =>
    assertStorageMaintenanceAvailable(getUserDataPath()),
  createRuleDb: () => new RuleDB(initDatabase()),
  getPlatformGlobalRulePath: resolveCoreRulePlatformGlobalRulePath,
  getPlatformRootDir: resolveCoreRulePlatformRootDir,
});

export const {
  listRuleDescriptors,
  listCachedRuleDescriptors,
  scanRuleDescriptors,
  getProjectMetaById,
  resolveRuleMeta,
  readRuleContent,
  saveRuleContent,
  deleteRuleVersion,
  createProjectRule,
  bootstrapRuleWorkspace,
  removeProjectRule,
  removeMissingProjectRules,
  exportRuleBackupRecords,
  importRuleBackupRecords,
} = coreRulesWorkspaceService;
