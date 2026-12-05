import { describe, expect, it } from "vitest";
import { createPrompt } from "../src/web-data";
import {
  emptySnapshot,
  normalizeSnapshot,
  SnapshotConflictError,
  SnapshotValidationError,
} from "../src/sync";

const TEST_USER_ID = "audit-user";
const TEST_USER_ROLE = "user";
const INITIAL_EXPORTED_AT = "2026-01-01T00:00:00.000Z";
const FIRST_PROMPT_TITLE = "first";
const SECOND_PROMPT_TITLE = "second";
const CONCURRENT_READ_BARRIER = 2;
const HTTP_STATUS_CREATED = 201;
const SINGLE_ROW_CHANGE = 1;
const ZERO_ROW_CHANGE = 0;
const EXPECTED_PERSISTED_COUNT = 1;
const UPDATE_SQL_PREFIX = "UPDATE sync_snapshots";
const CAS_WHERE_CLAUSE = "WHERE user_id = ? AND payload_json = ?";
const UPSERT_DO_NOTHING_CLAUSE = "ON CONFLICT(user_id) DO NOTHING";
const PROMISE_STATUS_FULFILLED = "fulfilled";
const PROMISE_STATUS_REJECTED = "rejected";
const FUTURE_SNAPSHOT_VERSION = "future-v999";
const INVALID_PROMPTS_VALUE = "invalid";

interface MockContextInput {
  db: D1Database;
  title: string;
}

interface ConcurrentD1Fixture {
  db: D1Database;
  readStoredPayload: () => string;
}

/**
 * 构造带并发读屏障与真实 CAS 条件的内存 D1 替身。
 *
 * 两条并发请求在读取同一基线快照后再放行写入，用以证明 `saveSnapshot` 的
 * `WHERE user_id = ? AND payload_json = ?` 条件更新能够拦截过期覆写而不丢数据。
 *
 * @param initialPayload 初始持久化 JSON 字符串
 * @returns 包含 D1 替身与最新载荷读取器的测试夹具
 * @throws {Error} 本构造器不主动抛出异常
 */
function createBarrierCasD1(initialPayload: string): ConcurrentD1Fixture {
  let storedPayload = initialPayload;
  let completedReads = 0;
  let releaseBarrier: (() => void) | undefined;
  const bothReadsFinished = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const db = {
    prepare(sql: string) {
      let boundValues: unknown[] = [];

      return {
        bind(...values: unknown[]) {
          boundValues = values;
          return this;
        },
        async first() {
          const snapshot = storedPayload;
          completedReads += 1;

          if (completedReads === CONCURRENT_READ_BARRIER && releaseBarrier !== undefined) {
            releaseBarrier();
          }

          await bothReadsFinished;

          return {
            payload_json: snapshot,
            exported_at: INITIAL_EXPORTED_AT,
            settings_updated_at: null,
          };
        },
        async run() {
          if (sql.includes(UPSERT_DO_NOTHING_CLAUSE)) {
            return {
              success: true,
              meta: {
                changes: ZERO_ROW_CHANGE,
              },
            };
          }

          if (sql.startsWith(UPDATE_SQL_PREFIX)) {
            const normalizedSql = sql.replace(/\s+/g, " ").trim();
            // 显式校验生产 UPDATE 语句必须包含精确的 CAS 相等条件，防止条件写坏后替身误放行。
            expect(normalizedSql).toContain(CAS_WHERE_CLAUSE);

            const expectedUserId = String(boundValues[boundValues.length - 2]);
            const expectedBaseline = String(boundValues[boundValues.length - 1]);
            if (expectedUserId !== TEST_USER_ID || storedPayload !== expectedBaseline) {
              return {
                success: true,
                meta: {
                  changes: ZERO_ROW_CHANGE,
                },
              };
            }

            storedPayload = String(boundValues[0]);
            return {
              success: true,
              meta: {
                changes: SINGLE_ROW_CHANGE,
              },
            };
          }

          return {
            success: true,
            meta: {
              changes: SINGLE_ROW_CHANGE,
            },
          };
        },
      };
    },
  } as unknown as D1Database;

  return {
    db,
    readStoredPayload: () => {
      return storedPayload;
    },
  };
}

/**
 * 构造调用 `createPrompt` 所需的最小 Hono 上下文对象。
 *
 * @param input 包含数据库替身与待创建 Prompt 标题的入参
 * @returns 满足 `createPrompt` 签名类型的请求上下文
 * @throws {Error} 本构造器不主动抛出异常
 */
function createPromptContext(
  input: MockContextInput,
): Parameters<typeof createPrompt>[0] {
  const context = {
    env: {
      DB: input.db,
    },
    get: () => {
      return {
        userId: TEST_USER_ID,
        role: TEST_USER_ROLE,
      };
    },
    req: {
      json: async () => {
        return {
          title: input.title,
          userPrompt: input.title,
        };
      },
    },
    json: (data: unknown, status: number) => {
      return new Response(JSON.stringify(data), {
        status,
      });
    },
  };

  return context as unknown as Parameters<typeof createPrompt>[0];
}

describe("foundation cloudflare snapshot audit (A08-A09)", () => {
  it("A08: rejects a concurrent stale create with SnapshotConflictError instead of overwriting the winner", async () => {
    const fixture = createBarrierCasD1(JSON.stringify(emptySnapshot()));

    const outcomes = await Promise.allSettled([
      createPrompt(
        createPromptContext({
          db: fixture.db,
          title: FIRST_PROMPT_TITLE,
        }),
      ),
      createPrompt(
        createPromptContext({
          db: fixture.db,
          title: SECOND_PROMPT_TITLE,
        }),
      ),
    ]);

    const fulfilled = outcomes.filter((outcome) => {
      return outcome.status === PROMISE_STATUS_FULFILLED;
    });
    const rejected = outcomes.filter((outcome) => {
      return outcome.status === PROMISE_STATUS_REJECTED;
    });

    expect(fulfilled).toHaveLength(EXPECTED_PERSISTED_COUNT);
    expect(rejected).toHaveLength(EXPECTED_PERSISTED_COUNT);

    const winner = fulfilled[0];
    if (winner.status === PROMISE_STATUS_FULFILLED) {
      expect(winner.value.status).toBe(HTTP_STATUS_CREATED);
    }

    const loser = rejected[0];
    if (loser.status === PROMISE_STATUS_REJECTED) {
      expect(loser.reason).toBeInstanceOf(SnapshotConflictError);
    }

    const persisted = normalizeSnapshot(JSON.parse(fixture.readStoredPayload()));
    expect(persisted.prompts).toHaveLength(EXPECTED_PERSISTED_COUNT);
    expect(persisted.prompts[0]?.title).toBe(FIRST_PROMPT_TITLE);
  });

  it("A09: rejects malformed or unknown-future snapshots rather than normalizing into an empty replacement", () => {
    expect(() => {
      normalizeSnapshot({
        version: FUTURE_SNAPSHOT_VERSION,
        prompts: INVALID_PROMPTS_VALUE,
        skills: {},
      });
    }).toThrow(SnapshotValidationError);
  });
});
