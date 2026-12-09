import { createHash } from "node:crypto";
import Database from "./adapter";
import { MCP_DATABASE_COPY_BATCH_ROWS } from "./mcp-transfer";
import type {
  McpServerConfig,
  McpTargetBinding,
} from "@prompthub/shared/types/mcp";
import type {
  McpEncryptedSecret,
  McpStoredSecret,
  McpStorageState,
  McpStoredServer,
  McpStoredVersion,
} from "@prompthub/shared/types/mcp-storage";

export const MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX = "mcp.paused-target-extras.";

/**
 * 为 `(bindingId, serverId)` 生成确定性的暂停目标扩展字段凭据引用键，
 * 供加密存入 `mcp_secrets` 并在恢复、删除服务或移除绑定时精准检索与清理。
 *
 * @param bindingId - MCP 目标绑定 ID
 * @param serverId - MCP 服务 ID
 * @returns 带专用前缀的 SHA-256 凭据引用键
 * @throws {never} 本函数不主动抛出异常
 */
export function buildPausedTargetExtrasSecretRef(
  bindingId: string,
  serverId: string,
): string {
  const bindingHash = createHash("sha256").update(bindingId).digest("hex");
  const serverHash = createHash("sha256").update(serverId).digest("hex");
  return `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}${bindingHash}.${serverHash}`;
}

interface ServerRow {
  id: string;
  name: string;
  display_name: string;
  transport: McpServerConfig["transport"];
  enabled: number;
  paused?: number;
  is_favorite: number;
  tags_json: string | null;
  notes: string | null;
  config_json: string;
  source_json: string;
  created_at: number;
  updated_at: number;
  current_version: number;
  max_version: number;
}
interface VersionRow {
  server_id: string;
  version: number;
  created_at: string;
  note: string | null;
  restored_from_version: number | null;
  semantic_digest: string;
  content_sha256: string;
  content_path: string;
}
interface ReferenceRow {
  field: "env" | "headers" | "oauth";
  entry_key: string;
  secret_ref: string;
}
interface ScopedReferenceRow extends ReferenceRow {
  server_id: string;
}
interface BindingRow {
  id: string;
  target: McpTargetBinding["target"];
  scope: McpTargetBinding["scope"];
  path: string;
  enabled: number;
  created_at: number;
  updated_at: number;
  last_applied_at: number | null;
}
interface BindingServerRow {
  binding_id?: string;
  server_id: string;
  entry_digest_json: string | null;
}
export interface McpLibraryReadSnapshot {
  servers: McpStoredServer[];
  bindings: McpTargetBinding[];
  currentVersionsByServerId: Map<string, McpStoredVersion>;
  secretsByRef?: Map<string, McpStoredSecret>;
}
interface SecretRow {
  ref: string;
  server_id: string;
  availability: "available" | "unavailable";
  key_id: string;
  iv: string;
  ciphertext: string;
  auth_tag: string;
}
interface StateRow {
  format_version: 1;
  device_id: string;
  key_id: string;
  adopted_at: string;
}

function rejectNullBytes(value: unknown): void {
  if (typeof value === "string" && value.includes("\0"))
    throw new Error("MCP storage input contains a null byte");
  if (Array.isArray(value)) value.forEach(rejectNullBytes);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      rejectNullBytes(key);
      rejectNullBytes(item);
    }
  }
}
function serverFromRow(row: ServerRow): McpStoredServer {
  // SQLite rows and JSON are decoded only at this storage boundary; Core validates the domain contract.
  const config: Partial<McpServerConfig> = JSON.parse(row.config_json);
  const server: McpServerConfig = {
    ...config,
    id: row.id,
    name: row.name,
    displayName: row.display_name,
    transport: row.transport,
    enabled: row.enabled === 1,
    isFavorite: row.is_favorite === 1,
    source: JSON.parse(row.source_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.tags_json !== null) {
    server.tags = JSON.parse(row.tags_json);
  }
  if (row.notes !== null) {
    server.notes = row.notes;
  }
  if (row.paused === 1) {
    server.paused = true;
  }
  return {
    server,
    currentVersion: row.current_version,
    maxVersion: row.max_version,
  };
}

export class McpDB {
  constructor(private readonly database: Database.Database) {}

  transaction<T>(operation: () => T): T {
    return this.database.transaction(() => {
      // Reserve the SQLite writer before reading a mutable MCP graph.
      this.database.run(
        "UPDATE mcp_storage_state SET adopted_at = adopted_at WHERE singleton = 1",
      );
      return operation();
    })();
  }
  state(): McpStorageState | null {
    // Adapter returns untyped SQLite rows; the schema fixes these columns and types.
    const row = this.database.get(
      "SELECT * FROM mcp_storage_state WHERE singleton = 1",
    ) as StateRow | undefined;
    return row
      ? {
          formatVersion: row.format_version,
          deviceId: row.device_id,
          keyId: row.key_id,
          adoptedAt: row.adopted_at,
        }
      : null;
  }
  putState(state: McpStorageState): void {
    rejectNullBytes(state);
    this.database.run(
      `INSERT INTO mcp_storage_state VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET format_version = excluded.format_version,
         device_id = excluded.device_id, key_id = excluded.key_id, adopted_at = excluded.adopted_at`,
      state.formatVersion,
      state.deviceId,
      state.keyId,
      state.adoptedAt,
    );
  }
  server(identifier: string): McpStoredServer | null {
    rejectNullBytes(identifier);
    // Adapter rows are typed at the schema boundary.
    const row = this.database.get(
      "SELECT * FROM mcp_servers WHERE id = ? OR name = ? ORDER BY id = ? DESC LIMIT 1",
      identifier,
      identifier,
      identifier,
    ) as ServerRow | undefined;
    return row ? serverFromRow(row) : null;
  }
  servers(): McpStoredServer[] {
    // Adapter rows are typed at the schema boundary.
    return (
      this.database.all("SELECT * FROM mcp_servers ORDER BY id") as ServerRow[]
    ).map(serverFromRow);
  }
  nameExists(name: string, exceptId: string): boolean {
    rejectNullBytes([name, exceptId]);
    return Boolean(
      this.database.get(
        "SELECT 1 FROM mcp_servers WHERE name = ? AND id <> ? LIMIT 1",
        name,
        exceptId,
      ),
    );
  }
  putServers(inputs: McpStoredServer[]): void {
    rejectNullBytes(inputs);
    this.database.transaction(() => {
      const occupied = new Set([
        ...this.servers().map((row) => row.server.name),
        ...inputs.map((row) => row.server.name),
      ]);
      let sequence = 0;
      // Release changed names inside this transaction without deleting rows or their credentials.
      for (const input of inputs) {
        let temporary: string;
        do {
          temporary = `__prompthub_name_transfer_${sequence++}`;
        } while (occupied.has(temporary));
        occupied.add(temporary);
        this.database.run(
          "UPDATE mcp_servers SET name = ? WHERE id = ?",
          temporary,
          input.server.id,
        );
      }
      for (const input of inputs) this.putServer(input);
    })();
  }
  putServer(input: McpStoredServer): void {
    rejectNullBytes(input);
    const {
      id,
      name,
      displayName,
      transport,
      enabled,
      paused,
      isFavorite,
      tags,
      notes,
      source,
      createdAt,
      updatedAt,
      ...config
    } = input.server;
    this.database.run(
      `INSERT INTO mcp_servers (id, name, display_name, transport, enabled, paused, is_favorite,
       tags_json, notes, config_json, source_json, created_at, updated_at, current_version, max_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, display_name = excluded.display_name,
       transport = excluded.transport, enabled = excluded.enabled, paused = excluded.paused,
       is_favorite = excluded.is_favorite,
       tags_json = excluded.tags_json, notes = excluded.notes, config_json = excluded.config_json,
       source_json = excluded.source_json, updated_at = excluded.updated_at,
       current_version = excluded.current_version, max_version = excluded.max_version`,
      id,
      name,
      displayName,
      transport,
      Number(enabled),
      Number(paused === true),
      Number(isFavorite ?? false),
      tags === undefined ? null : JSON.stringify(tags),
      notes ?? null,
      JSON.stringify(config),
      JSON.stringify(source),
      createdAt,
      updatedAt,
      input.currentVersion,
      input.maxVersion,
    );
  }
  setServerPausedFlag(id: string, paused: boolean, updatedAt: number): boolean {
    rejectNullBytes(id);
    const result = this.database.run(
      "UPDATE mcp_servers SET paused = ?, updated_at = ? WHERE id = ?",
      Number(paused),
      updatedAt,
      id,
    );
    return result.changes > 0;
  }
  deleteServer(id: string): void {
    this.database.run("DELETE FROM mcp_servers WHERE id = ?", id);
  }

  private buildVersionFromRow(
    row: VersionRow,
    refs: ReferenceRow[],
  ): McpStoredVersion {
    const secretReferences: McpStoredVersion["secretReferences"] = {
      env: {},
      headers: {},
    };
    for (const ref of refs) {
      let bucket = secretReferences[ref.field];
      if (!bucket) {
        bucket = {};
        secretReferences[ref.field] = bucket;
      }
      Object.defineProperty(bucket, ref.entry_key, {
        value: ref.secret_ref,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    const result: McpStoredVersion = {
      serverId: row.server_id,
      version: row.version,
      createdAt: row.created_at,
      semanticDigest: row.semantic_digest,
      contentSha256: row.content_sha256,
      contentPath: row.content_path,
      secretReferences,
    };
    if (row.note !== null) {
      result.note = row.note;
    }
    if (row.restored_from_version !== null) {
      result.restoredFromVersion = row.restored_from_version;
    }
    return result;
  }

  private versionFromRow(row: VersionRow): McpStoredVersion {
    // Adapter rows are typed at the schema boundary.
    const refs = this.database.all(
      "SELECT field, entry_key, secret_ref FROM mcp_version_secrets WHERE server_id = ? AND version = ?",
      row.server_id,
      row.version,
    ) as ReferenceRow[];
    return this.buildVersionFromRow(row, refs);
  }

  private secretFromRow(row: SecretRow): McpStoredSecret {
    if (row.availability === "unavailable") {
      return {
        ref: row.ref,
        serverId: row.server_id,
        availability: "unavailable",
      };
    }
    return {
      ref: row.ref,
      serverId: row.server_id,
      availability: "available",
      keyId: row.key_id,
      iv: row.iv,
      ciphertext: row.ciphertext,
      authTag: row.auth_tag,
    };
  }

  /**
   * 在单次一致性读事务内批量读取所有 MCP 服务、目标绑定、当前版本元数据及其凭据引用
   * （按需附带密文记录），彻底消除 `2N` 逐项查询与重复扫表。
   *
   * @param options 读取选项；`includeSecrets` 为 `true` 时同时批取当前版本引用的密文行
   * @returns 同一读快照下的服务列表、绑定列表、当前版本映射及可选凭据映射
   * @throws {Error} 当数据库查询或 JSON 解析失败时抛出
   */
  readLibrarySnapshot(
    options: { includeSecrets?: boolean } = {},
  ): McpLibraryReadSnapshot {
    const run = (): McpLibraryReadSnapshot => {
      const servers = this.servers();
      const bindings = this.bindings();
      const versionRows = this.database.all(
        `SELECT v.*
         FROM mcp_versions v
         INNER JOIN mcp_servers s
           ON s.id = v.server_id AND s.current_version = v.version`,
      ) as VersionRow[];
      const refRows = this.database.all(
        `SELECT ms.server_id, ms.field, ms.entry_key, ms.secret_ref
         FROM mcp_version_secrets ms
         INNER JOIN mcp_servers s
           ON s.id = ms.server_id AND s.current_version = ms.version`,
      ) as ScopedReferenceRow[];

      const refsByServerId = new Map<string, ReferenceRow[]>();
      for (const refRow of refRows) {
        let list = refsByServerId.get(refRow.server_id);
        if (!list) {
          list = [];
          refsByServerId.set(refRow.server_id, list);
        }
        list.push({
          field: refRow.field,
          entry_key: refRow.entry_key,
          secret_ref: refRow.secret_ref,
        });
      }

      const currentVersionsByServerId = new Map<string, McpStoredVersion>();
      for (const versionRow of versionRows) {
        const refs = refsByServerId.get(versionRow.server_id) ?? [];
        currentVersionsByServerId.set(
          versionRow.server_id,
          this.buildVersionFromRow(versionRow, refs),
        );
      }

      if (!options.includeSecrets) {
        return {
          servers,
          bindings,
          currentVersionsByServerId,
        };
      }

      const secretRows = this.database.all(
        `SELECT sc.*
         FROM mcp_secrets sc
         WHERE sc.ref IN (
           SELECT ms.secret_ref
           FROM mcp_version_secrets ms
           INNER JOIN mcp_servers s
             ON s.id = ms.server_id AND s.current_version = ms.version
         )`,
      ) as SecretRow[];
      const secretsByRef = new Map<string, McpStoredSecret>();
      for (const secretRow of secretRows) {
        secretsByRef.set(secretRow.ref, this.secretFromRow(secretRow));
      }

      return {
        servers,
        bindings,
        currentVersionsByServerId,
        secretsByRef,
      };
    };

    if (this.database.inTransaction) {
      return run();
    }
    return this.database.transaction(run)();
  }
  version(id: string, version: number): McpStoredVersion | null {
    // Adapter rows are typed at the schema boundary.
    const row = this.database.get(
      "SELECT * FROM mcp_versions WHERE server_id = ? AND version = ?",
      id,
      version,
    ) as VersionRow | undefined;
    return row ? this.versionFromRow(row) : null;
  }
  versionPage(
    id: string,
    offset: number,
    limit: number,
  ): { total: number; items: McpStoredVersion[] } {
    // Adapter rows are typed at the schema boundary.
    const total = this.database.get(
      "SELECT COUNT(*) AS count FROM mcp_versions WHERE server_id = ?",
      id,
    ) as { count: number };
    const rows = this.database.all(
      "SELECT * FROM mcp_versions WHERE server_id = ? ORDER BY version DESC LIMIT ? OFFSET ?",
      id,
      limit,
      offset,
    ) as VersionRow[];
    return {
      total: total.count,
      items: rows.map((row) => this.versionFromRow(row)),
    };
  }
  putVersion(version: McpStoredVersion): void {
    rejectNullBytes(version);
    this.database.run(
      "INSERT INTO mcp_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      version.serverId,
      version.version,
      version.createdAt,
      version.note ?? null,
      version.restoredFromVersion ?? null,
      version.semanticDigest,
      version.contentSha256,
      version.contentPath,
    );
    for (const field of ["env", "headers", "oauth"] as const) {
      for (const [key, ref] of Object.entries(
        version.secretReferences[field] ?? {},
      )) {
        this.database.run(
          "INSERT INTO mcp_version_secrets VALUES (?, ?, ?, ?, ?)",
          version.serverId,
          version.version,
          field,
          key,
          ref,
        );
      }
    }
  }
  updateVersionNote(id: string, version: number, note: string): void {
    rejectNullBytes(note);
    this.database.run(
      "UPDATE mcp_versions SET note = ? WHERE server_id = ? AND version = ?",
      note,
      id,
      version,
    );
  }
  deleteVersion(id: string, version: number): void {
    this.database.run(
      "DELETE FROM mcp_versions WHERE server_id = ? AND version = ?",
      id,
      version,
    );
  }
  hasContentPath(contentPath: string): boolean {
    return Boolean(
      this.database.get(
        "SELECT 1 FROM mcp_versions WHERE content_path = ?",
        contentPath,
      ),
    );
  }
  changeContentPath(previousPath: string, nextPath: string): void {
    rejectNullBytes(nextPath);
    this.database.run(
      "UPDATE mcp_versions SET content_path = ? WHERE content_path = ?",
      nextPath,
      previousPath,
    );
  }
  *historicalContents(): Generator<
    Pick<
      McpStoredVersion,
      "serverId" | "version" | "contentPath" | "contentSha256"
    >
  > {
    let cursor = 0;
    for (;;) {
      // Adapter rows are typed at the schema boundary; rowid is used only for bounded iteration.
      const rows = this.database.all(
        "SELECT rowid AS position, server_id, version, content_path, content_sha256 FROM mcp_versions WHERE rowid > ? ORDER BY rowid LIMIT ?",
        cursor,
        MCP_DATABASE_COPY_BATCH_ROWS,
      ) as Array<{
        position: number;
        server_id: string;
        version: number;
        content_path: string;
        content_sha256: string;
      }>;
      if (!rows.length) return;
      for (const row of rows) {
        cursor = row.position;
        yield {
          serverId: row.server_id,
          version: row.version,
          contentPath: row.content_path,
          contentSha256: row.content_sha256,
        };
      }
    }
  }
  pruneSecrets(): void {
    const pausedPrefixPattern = `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`;
    this.database.run(
      "DELETE FROM mcp_secrets WHERE ref NOT LIKE ? AND ref NOT IN (SELECT secret_ref FROM mcp_version_secrets)",
      pausedPrefixPattern,
    );
    const pausedSecretRows = this.database.all(
      "SELECT ref FROM mcp_secrets WHERE ref LIKE ?",
      pausedPrefixPattern,
    ) as Array<{ ref: string }>;
    if (pausedSecretRows.length === 0) {
      return;
    }
    const activeBindings = this.database.all(
      "SELECT binding_id, server_id FROM mcp_binding_servers",
    ) as Array<{ binding_id: string; server_id: string }>;
    const validPausedRefs = new Set<string>();
    for (const row of activeBindings) {
      validPausedRefs.add(
        buildPausedTargetExtrasSecretRef(row.binding_id, row.server_id),
      );
    }
    for (const row of pausedSecretRows) {
      if (!validPausedRefs.has(row.ref)) {
        this.database.run("DELETE FROM mcp_secrets WHERE ref = ?", row.ref);
      }
    }
  }
  secret(ref: string): McpStoredSecret | null {
    // Adapter rows are typed at the schema boundary.
    const row = this.database.get(
      "SELECT * FROM mcp_secrets WHERE ref = ?",
      ref,
    ) as SecretRow | undefined;
    if (!row) {
      return null;
    }
    return this.secretFromRow(row);
  }
  hasSecretsForKey(keyId: string): boolean {
    return Boolean(
      this.database.get(
        "SELECT 1 FROM mcp_secrets WHERE key_id = ? LIMIT 1",
        keyId,
      ),
    );
  }
  putSecret(secret: McpEncryptedSecret): void {
    rejectNullBytes(secret);
    this.database.run(
      "INSERT INTO mcp_secrets VALUES (?, ?, 'available', ?, ?, ?, ?)",
      secret.ref,
      secret.serverId,
      secret.keyId,
      secret.iv,
      secret.ciphertext,
      secret.authTag,
    );
  }
  upsertSecret(secret: McpEncryptedSecret): void {
    rejectNullBytes(secret);
    this.database.run(
      "INSERT OR REPLACE INTO mcp_secrets VALUES (?, ?, 'available', ?, ?, ?, ?)",
      secret.ref,
      secret.serverId,
      secret.keyId,
      secret.iv,
      secret.ciphertext,
      secret.authTag,
    );
  }
  deleteSecret(ref: string): void {
    rejectNullBytes(ref);
    this.database.run("DELETE FROM mcp_secrets WHERE ref = ?", ref);
  }
  putUnavailableSecret(ref: string, serverId: string): void {
    rejectNullBytes([ref, serverId]);
    this.database.run(
      "INSERT INTO mcp_secrets VALUES (?, ?, 'unavailable', NULL, NULL, NULL, NULL)",
      ref,
      serverId,
    );
  }
  resolveUnavailableSecret(secret: McpEncryptedSecret): void {
    rejectNullBytes(secret);
    this.database.run(
      "UPDATE mcp_secrets SET availability = 'available', key_id = ?, iv = ?, ciphertext = ?, auth_tag = ? WHERE ref = ? AND server_id = ? AND availability = 'unavailable'",
      secret.keyId,
      secret.iv,
      secret.ciphertext,
      secret.authTag,
      secret.ref,
      secret.serverId,
    );
  }
  unavailableSecrets(): Array<{ ref: string; serverId: string }> {
    // Adapter rows are typed at the schema boundary.
    const rows = this.database.all(
      "SELECT ref, server_id FROM mcp_secrets WHERE availability = 'unavailable'",
    ) as Array<{ ref: string; server_id: string }>;
    return rows.map((row) => ({ ref: row.ref, serverId: row.server_id }));
  }
  hasUnavailableSecrets(): boolean {
    return Boolean(
      this.database.get(
        "SELECT 1 FROM mcp_secrets WHERE availability = 'unavailable' LIMIT 1",
      ),
    );
  }
  /**
   * 批量读取全部 MCP 目标绑定及其关联服务列表，以两次查询取代逐绑定 N+1 查询。
   *
   * @returns 按绑定 ID 升序排列的绑定配置列表
   * @throws {Error} 当数据库查询或摘要 JSON 解析失败时抛出
   */
  bindings(): McpTargetBinding[] {
    // Adapter rows are typed at the schema boundary.
    const bindingRows = this.database.all(
      "SELECT * FROM mcp_bindings ORDER BY id",
    ) as BindingRow[];
    if (bindingRows.length === 0) {
      return [];
    }
    const serverRows = this.database.all(
      "SELECT binding_id, server_id, entry_digest_json FROM mcp_binding_servers ORDER BY binding_id, position",
    ) as Array<Required<Pick<BindingServerRow, "binding_id">> & BindingServerRow>;
    const serversByBindingId = new Map<string, BindingServerRow[]>();
    for (const entry of serverRows) {
      let bucket = serversByBindingId.get(entry.binding_id);
      if (!bucket) {
        bucket = [];
        serversByBindingId.set(entry.binding_id, bucket);
      }
      bucket.push(entry);
    }
    return bindingRows.map((row) => {
      const servers = serversByBindingId.get(row.id) ?? [];
      const entryDigests: Record<string, NonNullable<McpTargetBinding["entryDigests"]>[string]> = {};
      let hasDigests = false;
      for (const entry of servers) {
        if (entry.entry_digest_json !== null) {
          entryDigests[entry.server_id] = JSON.parse(entry.entry_digest_json);
          hasDigests = true;
        }
      }
      const binding: McpTargetBinding = {
        id: row.id,
        target: row.target,
        scope: row.scope,
        path: row.path,
        enabled: row.enabled === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        serverIds: servers.map((entry) => entry.server_id),
      };
      if (hasDigests) {
        binding.entryDigests = entryDigests;
      }
      if (row.last_applied_at !== null) {
        binding.lastAppliedAt = row.last_applied_at;
      }
      return binding;
    });
  }
  putBinding(binding: McpTargetBinding): void {
    rejectNullBytes(binding);
    this.database.run(
      "INSERT OR REPLACE INTO mcp_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      binding.id,
      binding.target,
      binding.scope,
      binding.path,
      Number(binding.enabled),
      binding.createdAt,
      binding.updatedAt,
      binding.lastAppliedAt ?? null,
    );
    binding.serverIds.forEach((id, position) =>
      this.database.run(
        "INSERT INTO mcp_binding_servers VALUES (?, ?, ?, ?)",
        binding.id,
        id,
        position,
        binding.entryDigests?.[id] === undefined
          ? null
          : JSON.stringify(binding.entryDigests[id]),
      ),
    );
  }
  clearBindings(): void {
    this.database.run("DELETE FROM mcp_bindings");
  }
}
