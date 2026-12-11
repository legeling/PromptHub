import type {
  CrossDeviceCredentialCategory,
  CrossDeviceMigrationBlockerCode,
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationRepairErrorCode,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";

/** 启动恢复查询参数名称（与主进程 `loadURL` / `loadFile` 保持一致）。 */
export const STARTUP_RECOVERY_QUERY_PARAM = "startupRecovery";

/** Prompt 工作区冲突恢复模式标识。 */
export const STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE = "prompt-workspace";

/** 跨机目录直搬恢复模式标识。 */
export const STARTUP_RECOVERY_MODE_CROSS_DEVICE = "cross-device-migration";

/** 后端预留或未来可能返回的架构版本阻断别名（与 `DATABASE_NEWER_SCHEMA` 同属升级提示）。 */
const UNSUPPORTED_SCHEMA_VERSION_ALIAS = "UNSUPPORTED_SCHEMA_VERSION";

/** 启动恢复入口模式类型。 */
export type StartupRecoveryMode =
  | typeof STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE
  | typeof STARTUP_RECOVERY_MODE_CROSS_DEVICE;

/** 阻断项的人话文案键对。 */
export interface BlockerGuidanceKeys {
  titleKey: string;
  descriptionKey: string;
}

/** 修复前后凭据分类拆分计数。 */
export interface RepairCredentialBreakdown {
  totalCount: number;
  settingsCount: number;
  mcpCount: number;
  agentCount: number;
}

/** 诊断阶段凭据受影响摘要。 */
export interface DiagnosticCredentialSummary {
  danglingReferenceCount: number;
  hasSettingsImpact: boolean;
  hasMcpImpact: boolean;
  hasAgentImpact: boolean;
  hasPathRebind: boolean;
  hasUnreadableVault: boolean;
  categories: readonly CrossDeviceCredentialCategory[];
}

const SETTINGS_CREDENTIAL_CATEGORY_SET: ReadonlySet<CrossDeviceCredentialCategory> =
  new Set([
    "ai_provider_keys",
    "webdav_sync",
    "s3_sync",
    "self_hosted_sync",
    "github_token",
    "gitlab_token",
    "network_proxy",
    "sync_connection",
  ]);

const CREDENTIAL_CATEGORY_KEY_MAP: Record<
  CrossDeviceCredentialCategory,
  string
> = {
  ai_provider_keys: "crossDeviceMigration.categories.aiProviderKeys",
  webdav_sync: "crossDeviceMigration.categories.webdavSync",
  s3_sync: "crossDeviceMigration.categories.s3Sync",
  self_hosted_sync: "crossDeviceMigration.categories.selfHostedSync",
  github_token: "crossDeviceMigration.categories.githubToken",
  gitlab_token: "crossDeviceMigration.categories.gitlabToken",
  network_proxy: "crossDeviceMigration.categories.networkProxy",
  sync_connection: "crossDeviceMigration.categories.syncConnection",
  mcp_secrets: "crossDeviceMigration.categories.mcpSecrets",
  agent_provider_keys: "crossDeviceMigration.categories.agentProviderKeys",
};

const BLOCKER_GUIDANCE_KEY_MAP: Record<
  CrossDeviceMigrationBlockerCode,
  BlockerGuidanceKeys
> = {
  ENCRYPTION_UNAVAILABLE: {
    titleKey: "crossDeviceMigration.blockers.encryptionUnavailableTitle",
    descriptionKey: "crossDeviceMigration.blockers.encryptionUnavailableDesc",
  },
  DATABASE_IN_USE: {
    titleKey: "crossDeviceMigration.blockers.databaseInUseTitle",
    descriptionKey: "crossDeviceMigration.blockers.databaseInUseDesc",
  },
  SECRET_FILE_UNREADABLE: {
    titleKey: "crossDeviceMigration.blockers.secretFileUnreadableTitle",
    descriptionKey: "crossDeviceMigration.blockers.secretFileUnreadableDesc",
  },
  MCP_HISTORY_INCOMPLETE: {
    titleKey: "crossDeviceMigration.blockers.mcpHistoryIncompleteTitle",
    descriptionKey: "crossDeviceMigration.blockers.mcpHistoryIncompleteDesc",
  },
  UNSUPPORTED_VAULT_VERSION: {
    titleKey: "crossDeviceMigration.blockers.unsupportedVersionTitle",
    descriptionKey: "crossDeviceMigration.blockers.unsupportedVersionDesc",
  },
  DATABASE_NEWER_SCHEMA: {
    titleKey: "crossDeviceMigration.blockers.unsupportedVersionTitle",
    descriptionKey: "crossDeviceMigration.blockers.unsupportedVersionDesc",
  },
  UNSUPPORTED_STORAGE_METADATA: {
    titleKey: "crossDeviceMigration.blockers.unsupportedVersionTitle",
    descriptionKey: "crossDeviceMigration.blockers.unsupportedVersionDesc",
  },
  DATABASE_CORRUPT: {
    titleKey: "crossDeviceMigration.blockers.databaseCorruptTitle",
    descriptionKey: "crossDeviceMigration.blockers.databaseCorruptDesc",
  },
  DATABASE_MISSING: {
    titleKey: "crossDeviceMigration.blockers.databaseMissingTitle",
    descriptionKey: "crossDeviceMigration.blockers.databaseMissingDesc",
  },
  UNSAFE_STORAGE_PATH: {
    titleKey: "crossDeviceMigration.blockers.unsafeStoragePathTitle",
    descriptionKey: "crossDeviceMigration.blockers.unsafeStoragePathDesc",
  },
};

const FALLBACK_BLOCKER_GUIDANCE_KEYS: BlockerGuidanceKeys = {
  titleKey: "crossDeviceMigration.blockers.genericTitle",
  descriptionKey: "crossDeviceMigration.blockers.genericDesc",
};

/**
 * 从窗口查询字符串解析主进程注入的启动恢复模式。
 *
 * @param search - `window.location.search` 查询字符串
 * @returns 命中已知启动恢复模式时返回模式标识，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveStartupRecoveryMode(
  search: string,
): StartupRecoveryMode | null {
  const mode = new URLSearchParams(search).get(STARTUP_RECOVERY_QUERY_PARAM);
  if (mode === STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE) {
    return STARTUP_RECOVERY_MODE_PROMPT_WORKSPACE;
  }

  if (mode === STARTUP_RECOVERY_MODE_CROSS_DEVICE) {
    return STARTUP_RECOVERY_MODE_CROSS_DEVICE;
  }

  return null;
}

/**
 * 将不可自动修复的阻断码映射为面向普通用户的标题与操作指引 i18n 键。
 *
 * @param blocker - 后端诊断返回的安全护栏阻断码
 * @returns 对应的标题与说明文案键
 * @throws {never} 本函数不主动抛出异常
 */
export function getBlockerGuidanceKeys(
  blocker: CrossDeviceMigrationBlockerCode | string,
): BlockerGuidanceKeys {
  if (blocker === UNSUPPORTED_SCHEMA_VERSION_ALIAS) {
    return BLOCKER_GUIDANCE_KEY_MAP.DATABASE_NEWER_SCHEMA;
  }

  if (blocker in BLOCKER_GUIDANCE_KEY_MAP) {
    return BLOCKER_GUIDANCE_KEY_MAP[blocker as CrossDeviceMigrationBlockerCode];
  }

  return FALLBACK_BLOCKER_GUIDANCE_KEYS;
}

/**
 * 获取单个待重填凭据类别的友好显示文案键。
 *
 * @param category - 脱敏后的凭据类别码
 * @returns 对应的 i18n 文案键
 * @throws {never} 本函数不主动抛出异常
 */
export function getCredentialCategoryLabelKey(
  category: CrossDeviceCredentialCategory,
): string {
  return CREDENTIAL_CATEGORY_KEY_MAP[category];
}

/**
 * 根据只读诊断结果汇总修复前受影响的凭据域与目录绑定状态，用于向用户清晰说明影响范围。
 *
 * @param diagnostic - 只读跨机迁移诊断结果
 * @returns 面向界面展示的受影响摘要
 * @throws {never} 本函数不主动抛出异常
 */
export function summarizeDiagnosticCredentials(
  diagnostic: CrossDeviceMigrationDiagnostic,
): DiagnosticCredentialSummary {
  let hasSettingsImpact = false;
  let hasMcpImpact = false;
  let hasAgentImpact = false;

  for (const category of diagnostic.credentialCategoriesToReenter) {
    if (SETTINGS_CREDENTIAL_CATEGORY_SET.has(category)) {
      hasSettingsImpact = true;
    }

    if (category === "mcp_secrets") {
      hasMcpImpact = true;
    }

    if (category === "agent_provider_keys") {
      hasAgentImpact = true;
    }
  }

  if (diagnostic.issues.includes("MCP_SECRETS_UNREADABLE")) {
    hasMcpImpact = true;
  }

  if (diagnostic.issues.includes("AGENT_SECRETS_UNREADABLE")) {
    hasAgentImpact = true;
  }

  if (diagnostic.issues.includes("VAULT_UNREADABLE")) {
    hasSettingsImpact = true;
  }

  const hasPathRebind =
    diagnostic.issues.includes("LAYOUT_ROOT_IDENTITY_MISMATCH") ||
    diagnostic.issues.includes("AUTHORITY_ROOT_IDENTITY_MISMATCH");

  const hasUnreadableVault =
    diagnostic.vaultPresent && !diagnostic.vaultReadable;

  return {
    danglingReferenceCount: Math.max(0, diagnostic.danglingReferenceCount),
    hasSettingsImpact,
    hasMcpImpact,
    hasAgentImpact,
    hasPathRebind,
    hasUnreadableVault,
    categories: diagnostic.credentialCategoriesToReenter,
  };
}

/**
 * 从修复结果摘要中拆分出设置、MCP 与 Agent 三类已清理凭据计数。
 *
 * @param result - 跨机迁移受控自愈执行结果
 * @returns 保证非负的分类计数对象
 * @throws {never} 本函数不主动抛出异常
 */
export function computeRepairCredentialBreakdown(
  result: CrossDeviceMigrationRepairResult,
): RepairCredentialBreakdown {
  const totalCount = Math.max(0, result.clearedReferenceCount);
  const mcpCount = Math.max(0, result.clearedMcpSecretCount);
  const agentCount = Math.max(0, result.clearedAgentSecretCount);
  const settingsCount = Math.max(0, totalCount - mcpCount - agentCount);

  return {
    totalCount,
    settingsCount,
    mcpCount,
    agentCount,
  };
}

/**
 * 收集修复过程中被原子重命名保留下来的原加密文件备份名（仅含安全文件名）。
 *
 * @param result - 跨机迁移受控自愈执行结果
 * @returns 已保留的备份文件名列表
 * @throws {never} 本函数不主动抛出异常
 */
export function collectRepairBackupFileNames(
  result: CrossDeviceMigrationRepairResult,
): string[] {
  const names: string[] = [];

  if (result.vaultBackedUp && result.vaultBackupFileName) {
    names.push(result.vaultBackupFileName);
  }

  if (result.agentSecretsBackedUp && result.agentSecretsBackupFileName) {
    names.push(result.agentSecretsBackupFileName);
  }

  return names;
}

/**
 * 将修复失败时返回的结构化错误码映射为安全的本地化说明键，严禁透传原始路径或内部异常细节。
 *
 * @param errorCode - 后端返回的受控修复失败码
 * @returns 面向用户的安全报错说明 i18n 键
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveRepairFailureDescriptionKey(
  errorCode?: CrossDeviceMigrationRepairErrorCode | string,
): string {
  if (!errorCode || errorCode === "REPAIR_FAILED") {
    return "crossDeviceMigration.errors.repairFailed";
  }

  if (errorCode === "NOTHING_TO_REPAIR") {
    return "crossDeviceMigration.errors.nothingToRepair";
  }

  return getBlockerGuidanceKeys(errorCode).descriptionKey;
}
