import path from "node:path";

import {
  CoreMcpLibraryService,
  getMcpTargetPresets,
  initializeMcpStorage,
  getSecretsDir,
  type McpTargetPreset,
} from "@prompthub/core";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import type { DatabaseAdapter } from "@prompthub/db";
import { safeStorage } from "electron";

import { createLegacyMcpResourceSecretReader } from "./mcp-resource-secret-store";
import { getBuiltinAgentOverride } from "./skill-installer-utils";

/**
 * 构建桌面端统一的 MCP 目标预设列表，自动合入持久化保存的内置 Agent 自定义根与 `mcpRelativePath` 覆盖项，
 * 确保预设展示、状态查询、应用写入与移除始终指向同一份解析路径。
 *
 * @returns 桌面端当前生效的 MCP 目标预设列表
 * @throws {Error} 平台定义缺失时向上传播异常
 */
export function getDesktopMcpTargetPresets(): McpTargetPreset[] {
  return getMcpTargetPresets(
    undefined,
    undefined,
    undefined,
    Object.fromEntries(
      SKILL_PLATFORMS.map(({ id }) => [id, getBuiltinAgentOverride(id) ?? {}]),
    ),
  );
}

export function createDesktopMcpLibraryService(): CoreMcpLibraryService {
  return new CoreMcpLibraryService({
    getDefaultTargetPresets: getDesktopMcpTargetPresets,
  });
}

export function initializeDesktopMcpStorage(
  database: DatabaseAdapter.Database,
): void {
  initializeMcpStorage({
    database,
    legacySecretReader: createLegacyMcpResourceSecretReader({
      filePath: path.join(getSecretsDir(), "mcp-resource-secrets.json"),
      encryption: safeStorage,
    }),
  });
}
