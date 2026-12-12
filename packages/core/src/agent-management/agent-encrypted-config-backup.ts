import {
  createManagedAgentConfigBackup,
  readEncryptedConfigBackup,
  type AgentConfigEncryption,
} from "./agent-config-backup-store";

export { readEncryptedConfigBackup, type AgentConfigEncryption };

interface EncryptedConfigBackupOptions {
  backupRoot: string;
  agentId: string;
  sourcePath: string;
  encryption: AgentConfigEncryption;
  now?: Date;
}

export function createEncryptedConfigBackup(
  options: EncryptedConfigBackupOptions & { content: string },
): Promise<string>;
export function createEncryptedConfigBackup(
  options: EncryptedConfigBackupOptions & { content: null },
): Promise<null>;
export function createEncryptedConfigBackup(
  options: EncryptedConfigBackupOptions & { content: string | null },
): Promise<string | null>;
/**
 * 写入加密 Agent 配置备份并复用统一集中备份仓库（自动记录标准化元数据并执行同目标 `sha256` 去重）。
 *
 * @param options - 备份根目录、Agent ID、源路径、待备份正文与加密器
 * @returns 加密备份文件绝对路径，`content` 为 `null` 时返回 `null`
 */
export async function createEncryptedConfigBackup(
  options: EncryptedConfigBackupOptions & { content: string | null },
): Promise<string | null> {
  if (options.content === null) {
    return null;
  }
  const written = await createManagedAgentConfigBackup({
    backupRoot: options.backupRoot,
    agentId: options.agentId,
    sourcePath: options.sourcePath,
    content: options.content,
    mode: "encrypted",
    encryption: options.encryption,
    now: options.now,
  });
  if (!written) {
    return null;
  }
  return written.backupPath;
}
