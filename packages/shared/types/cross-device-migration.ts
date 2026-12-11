/**
 * 跨机目录直搬可诊断故障码（用户直接复制 PromptHub 数据目录至新设备/新路径时触发的启动与凭据门槛）。
 */
export type CrossDeviceMigrationIssueCode =
  | "LAYOUT_ROOT_IDENTITY_MISMATCH"
  | "AUTHORITY_ROOT_IDENTITY_MISMATCH"
  | "VAULT_UNREADABLE"
  | "DANGLING_SECRET_REFERENCES"
  | "MCP_SECRETS_UNREADABLE"
  | "AGENT_SECRETS_UNREADABLE";

/**
 * 阻止执行跨机自愈的安全护栏码（用于严防误修真坏库、未来版本库、钥匙串暂不可用、文件权限异常、符号链接或并发占用）。
 */
export type CrossDeviceMigrationBlockerCode =
  | "DATABASE_MISSING"
  | "DATABASE_CORRUPT"
  | "DATABASE_NEWER_SCHEMA"
  | "UNSAFE_STORAGE_PATH"
  | "UNSUPPORTED_STORAGE_METADATA"
  | "ENCRYPTION_UNAVAILABLE"
  | "SECRET_FILE_UNREADABLE"
  | "MCP_HISTORY_INCOMPLETE"
  | "UNSUPPORTED_VAULT_VERSION"
  | "DATABASE_IN_USE";

/**
 * 自愈清理失效凭据引用后，需要用户在新设备上重新填写的凭据类别（不含任何凭据明文）。
 */
export type CrossDeviceCredentialCategory =
  | "ai_provider_keys"
  | "webdav_sync"
  | "s3_sync"
  | "self_hosted_sync"
  | "github_token"
  | "gitlab_token"
  | "network_proxy"
  | "sync_connection"
  | "mcp_secrets"
  | "agent_provider_keys";

/**
 * 跨机目录直搬诊断汇总结论码。
 */
export type CrossDeviceMigrationSummaryCode =
  | "HEALTHY"
  | "REPAIRABLE_CROSS_DEVICE_MIGRATION"
  | "BLOCKED_DATABASE_ERROR"
  | "BLOCKED_STORAGE_ERROR";

/**
 * 跨机目录直搬只读诊断报告（严格脱敏，仅含相对路径摘要、计数与分类码，不含绝对路径或任何凭据明文）。
 */
export interface CrossDeviceMigrationDiagnostic {
  /** 是否命中至少一项跨机目录直搬启动或凭据故障。 */
  detected: boolean;
  /** 是否满足全部安全护栏并允许用户显式触发一键受控自愈。 */
  canRepair: boolean;
  /** 汇总结论码，供渲染层精准展示多语提示。 */
  summaryCode: CrossDeviceMigrationSummaryCode;
  /** 命中的跨机直搬故障列表。 */
  issues: CrossDeviceMigrationIssueCode[];
  /** 阻止自愈的安全护栏列表（非空时必须拒绝修复）。 */
  blockers: CrossDeviceMigrationBlockerCode[];
  /** 受影响的存储相对路径摘要（如 `data/.authority-state.json`、`secrets/vault.enc`、`agent-secrets.json`）。 */
  affectedRelativePaths: string[];
  /** 检测到的失效或悬空凭据引用总条数（含 settings、MCP 与 Agent Provider）。 */
  danglingReferenceCount: number;
  /** 修复后需要用户重新填写的凭据类别列表（去重有序）。 */
  credentialCategoriesToReenter: CrossDeviceCredentialCategory[];
  /** SQLite 完整性检查（`integrity_check` + `foreign_key_check`）及 schema 版本是否健康。 */
  databaseHealthy: boolean;
  /** 检测到的 SQLite `user_version`；不可读时为 `null`。 */
  databaseSchemaVersion: number | null;
  /** `secrets/vault.enc` 文件是否存在。 */
  vaultPresent: boolean;
  /** `secrets/vault.enc` 是否可被当前设备解密读取（文件不存在时为 `true`）。 */
  vaultReadable: boolean;
}

/**
 * 跨机目录直搬诊断 IPC 响应结果。
 */
export type CrossDeviceMigrationDiagnosticResult =
  | {
      success: true;
      diagnostic: CrossDeviceMigrationDiagnostic;
    }
  | {
      success: false;
      error: string;
    };

/**
 * 跨机目录直搬受控自愈失败码。
 */
export type CrossDeviceMigrationRepairErrorCode =
  | CrossDeviceMigrationBlockerCode
  | "NOTHING_TO_REPAIR"
  | "REPAIR_FAILED";

/**
 * 跨机目录直搬受控自愈执行结果摘要（严格脱敏，不含本机绝对路径或凭据明文）。
 */
export interface CrossDeviceMigrationRepairResult {
  /** 本次修复是否成功完成。 */
  success: boolean;
  /** 是否实际执行了目录/凭据修复变更（无故障时为 `false`）。 */
  repaired: boolean;
  /** 是否需要重启应用以重新走完完整主进程启动链路。 */
  needsRestart: boolean;
  /** 事务内实际清理的失效凭据引用总条数（含 settings、MCP 与 Agent Provider）。 */
  clearedReferenceCount: number;
  /** 事务内清理的 MCP 失效凭据条数。 */
  clearedMcpSecretCount: number;
  /** 事务内清理的 Agent Provider 失效凭据引用条数。 */
  clearedAgentSecretCount: number;
  /** 是否将不可解密的旧 `secrets/vault.enc` 原子改名为 `.bak` 保留证据。 */
  vaultBackedUp: boolean;
  /** 若备份了旧 `vault.enc`，返回仅含文件名的备份名称（如 `vault.enc.unreadable-20261209T164500Z.bak`）。 */
  vaultBackupFileName: string | null;
  /** 是否将不可解密的旧 `agent-secrets.json` 原子改名为 `.bak` 保留证据。 */
  agentSecretsBackedUp: boolean;
  /** 若备份了旧 `agent-secrets.json`，返回仅含文件名的备份名称。 */
  agentSecretsBackupFileName: string | null;
  /** 是否重绑定了 `data/.layout-state.json` 的 `rootIdentity`。 */
  reboundLayoutState: boolean;
  /** 是否重绑定了 `data/.authority-state.json` 的 `rootIdentity`。 */
  reboundAuthorityState: boolean;
  /** 本次成功化解的故障码列表。 */
  resolvedIssues: CrossDeviceMigrationIssueCode[];
  /** 修复完成后需用户重新填写的凭据类别列表。 */
  credentialCategoriesToReenter: CrossDeviceCredentialCategory[];
  /** 修复后立即复诊得到的状态摘要（可用于确认归零健康）。 */
  diagnosticAfter?: CrossDeviceMigrationDiagnostic;
  /** 失败或被护栏拦截时的结构化错误码。 */
  errorCode?: CrossDeviceMigrationRepairErrorCode;
  /** 面向日志与前端展示的固定安全错误说明（不含敏感信息或内部路径）。 */
  error?: string;
}

/**
 * Preload 向渲染层暴露的跨机目录直搬诊断与受控自愈 API。
 */
export interface CrossDeviceMigrationApi {
  diagnose: () => Promise<CrossDeviceMigrationDiagnosticResult>;
  repair: () => Promise<CrossDeviceMigrationRepairResult>;
  restart: () => Promise<void>;
}
