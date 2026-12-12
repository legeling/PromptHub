import { safeStorage } from "electron";
import { CoreSettingsStore } from "@prompthub/core/settings-store";
import { getUserDataPath } from "@prompthub/core/runtime-paths";
import {
  DEFAULT_LAUNCH_AT_STARTUP,
  DEFAULT_MINIMIZE_ON_LAUNCH,
} from "@prompthub/shared/types";
import {
  normalizeGitLabHost,
  resolveGitLabAuthConfig,
  type GitLabAuthConfig,
} from "@prompthub/shared/utils/gitlab-auth";
import type Database from "../database/sqlite";

type BooleanSettingReadResult =
  | { status: "missing" }
  | { status: "valid"; value: boolean }
  | { status: "invalid" };

function inspectBooleanSetting(
  db: Database.Database,
  key: string,
): BooleanSettingReadResult {
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    if (!row) {
      return { status: "missing" };
    }
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== "boolean") {
      return { status: "invalid" };
    }
    return { status: "valid", value: parsed };
  } catch (error) {
    console.error(`Failed to read ${key} setting:`, error);
    return { status: "invalid" };
  }
}

export function readBooleanSetting(
  db: Database.Database,
  key: string,
): boolean | null {
  const result = inspectBooleanSetting(db, key);
  if (result.status === "valid") {
    return result.value;
  }
  return null;
}

export function getLaunchAtStartupSetting(db: Database.Database): boolean {
  const result = inspectBooleanSetting(db, "launchAtStartup");
  if (result.status === "valid") {
    return result.value;
  }
  if (result.status === "missing") {
    return DEFAULT_LAUNCH_AT_STARTUP;
  }
  return false;
}

export function getMinimizeOnLaunchSetting(db: Database.Database): boolean {
  const result = inspectBooleanSetting(db, "minimizeOnLaunch");
  if (result.status === "valid") {
    return result.value;
  }
  if (result.status === "missing") {
    return DEFAULT_MINIMIZE_ON_LAUNCH;
  }
  return false;
}

export function readGithubTokenSetting(db: Database.Database): string | null {
  const token = new CoreSettingsStore({
    database: db,
    rootPath: getUserDataPath(),
    legacyEncryption: safeStorage,
  }).read().githubToken;
  if (token === undefined) return null;
  if (typeof token !== "string" || /[\r\n\x00-\x1f\x7f]/.test(token))
    return null;
  const trimmed = token.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 读取桌面端持久化的全部 Skill 网络与认证设置（含 GitHub/GitLab 凭据与代理配置）。
 *
 * @param db - SQLite 数据库连接
 * @returns 设置键值记录
 * @throws {Error} 当底层加密凭据库异常且不可忽略时由 `CoreSettingsStore` 抛出
 */
export function readDesktopSkillNetworkSettings(
  db: Database.Database,
): Record<string, unknown> {
  return new CoreSettingsStore({
    database: db,
    rootPath: getUserDataPath(),
    legacyEncryption: safeStorage,
  }).read();
}

/**
 * 读取规范化后的 GitLab 自托管主机设置（未配置或非法时返回空字符串，代表默认 `gitlab.com`）。
 *
 * @param db - SQLite 数据库连接
 * @returns 规范化后的 `host[:port]` 或空字符串
 * @throws {never} 本函数在读取异常外不主动抛出异常
 */
export function readGitlabHostSetting(db: Database.Database): string {
  const settings = readDesktopSkillNetworkSettings(db);
  return normalizeGitLabHost(settings.gitlabHost);
}

/**
 * 读取并校验持久化在设备凭据库中的 GitLab 认证配置；未设置有效 `gitlabToken` 时返回 `null`。
 *
 * @param db - SQLite 数据库连接
 * @returns 规范化后的 `GitLabAuthConfig` 或 `null`
 * @throws {Error} 当 `CoreSettingsStore` 解密校验失败时向上抛出
 */
export function readGitlabAuthSetting(
  db: Database.Database,
): GitLabAuthConfig | null {
  const settings = readDesktopSkillNetworkSettings(db);
  return resolveGitLabAuthConfig(settings);
}
