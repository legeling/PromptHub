import { afterEach, describe, expect, it } from "vitest";
import { DatabaseAdapter, PromptDB, SCHEMA } from "@prompthub/db";

const IN_MEMORY_DATABASE_PATH = ":memory:";
const FOREIGN_KEYS_PRAGMA = "foreign_keys = ON";
const INJECTED_VERSION_ERROR = "injected version write failure";
const REJECT_INITIAL_VERSION_TRIGGER_SQL = `
CREATE TRIGGER audit_reject_initial_version
BEFORE INSERT ON prompt_versions
BEGIN
  SELECT RAISE(ABORT, '${INJECTED_VERSION_ERROR}');
END;
`;
const FAILED_PROMPT_TITLE = "failed create";
const FAILED_PROMPT_BODY = "body";
const EXPECTED_REMAINING_COUNT = 0;

let activeDatabase: DatabaseAdapter.Database | undefined;

/**
 * 创建带完整 schema 与外键约束的隔离内存 SQLite 实例。
 *
 * @returns 已初始化的数据库实例
 * @throws {Error} 当 SQLite 适配器初始化或执行建表语句失败时抛出异常
 */
function createInitializedMemoryDatabase(): DatabaseAdapter.Database {
  const database = new DatabaseAdapter(IN_MEMORY_DATABASE_PATH);
  database.exec(SCHEMA);
  database.pragma(FOREIGN_KEYS_PRAGMA);
  return database;
}

afterEach(() => {
  if (activeDatabase !== undefined) {
    activeDatabase.close();
    activeDatabase = undefined;
  }
});

describe("foundation domain atomicity audit (A10)", () => {
  it("A10: rolls back the base Prompt row when initial version insertion fails", () => {
    activeDatabase = createInitializedMemoryDatabase();

    // 通过触发器在初始版本写入阶段强制中止，证明 PromptDB.create 在同一事务内回滚主记录。
    activeDatabase.exec(REJECT_INITIAL_VERSION_TRIGGER_SQL);

    const prompts = new PromptDB(activeDatabase);

    expect(() => {
      prompts.create({
        title: FAILED_PROMPT_TITLE,
        userPrompt: FAILED_PROMPT_BODY,
      });
    }).toThrow(INJECTED_VERSION_ERROR);

    expect(prompts.getAll()).toHaveLength(EXPECTED_REMAINING_COUNT);
  });
});
