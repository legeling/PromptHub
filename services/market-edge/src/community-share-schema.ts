import type { D1DatabaseLike } from "./types";

const INITIALIZED_DATABASES = new WeakSet<D1DatabaseLike>();

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS community_shares (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    license TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT NOT NULL,
    media_json TEXT NOT NULL DEFAULT '[]',
    visibility TEXT NOT NULL DEFAULT 'public',
    token_hash TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    uses INTEGER NOT NULL DEFAULT 0,
    likes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_community_shares_kind_vis_updated
    ON community_shares (kind, visibility, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS community_share_uses (
    kind TEXT NOT NULL,
    share_id TEXT NOT NULL,
    user_hash TEXT NOT NULL,
    last_seen INTEGER NOT NULL,
    PRIMARY KEY (kind, share_id, user_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_community_share_uses_seen
    ON community_share_uses (kind, share_id, last_seen DESC)`,
  `CREATE TABLE IF NOT EXISTS community_share_likes (
    kind TEXT NOT NULL,
    share_id TEXT NOT NULL,
    user_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, share_id, user_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS community_share_reports (
    kind TEXT NOT NULL,
    share_id TEXT NOT NULL,
    user_hash TEXT NOT NULL,
    reason TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, share_id, user_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_community_share_reports_share
    ON community_share_reports (kind, share_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS community_rate_limits (
    scope TEXT NOT NULL,
    who_hash TEXT NOT NULL,
    hour_bucket INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, who_hash, hour_bucket)
  )`,
];

/**
 * 确保社区分享所需的 Cloudflare D1 表结构与索引已创建（同一 D1 实例仅执行一次）。
 *
 * @param db - D1 数据库绑定实例
 * @returns 初始化完成的 Promise
 * @throws {Error} 当 D1 DDL 执行失败时抛出异常
 */
export async function ensureCommunityShareSchema(
  db: D1DatabaseLike,
): Promise<void> {
  if (INITIALIZED_DATABASES.has(db)) {
    return;
  }
  for (const statement of SCHEMA_STATEMENTS) {
    await db.prepare(statement).run();
  }
  INITIALIZED_DATABASES.add(db);
}

/**
 * 使用单条原子 UPSERT (`ON CONFLICT ... DO UPDATE ... RETURNING count`) 按每小时固定窗口递增并校验频控，
 * 消除并发读-改-写竞争条件。
 *
 * @param db - D1 数据库绑定实例
 * @param scope - 频控作用域（如 `publish` 或 `interact`）
 * @param whoHash - 客户端 IP 的 SHA-256 哈希（不存明文 IP）
 * @param nowMs - 当前毫秒时间戳
 * @param maxPerHour - 每小时允许的最大请求次数
 * @returns 是否允许放行（超过上限时返回 `false`）
 * @throws {Error} 当 D1 原子写入失败时抛出异常
 */
export async function checkAndIncrementHourlyRateLimit(
  db: D1DatabaseLike,
  scope: string,
  whoHash: string,
  nowMs: number,
  maxPerHour: number,
): Promise<boolean> {
  const hourBucket = Math.floor(nowMs / 3_600_000);
  const row = await db
    .prepare(
      `INSERT INTO community_rate_limits (scope, who_hash, hour_bucket, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(scope, who_hash, hour_bucket)
       DO UPDATE SET count = count + 1
       RETURNING count`,
    )
    .bind(scope, whoHash, hourBucket)
    .first<{ count: number }>();

  let nextCount = maxPerHour + 1;
  if (row !== null && typeof row.count === "number") {
    nextCount = row.count;
  }
  return nextCount <= maxPerHour;
}
