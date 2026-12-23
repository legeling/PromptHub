/**
 * SQLite Adapter
 *
 * Wraps node-sqlite3-wasm (pure WASM, no native compilation) with a
 * better-sqlite3-compatible API so all existing database code works unchanged.
 *
 * Why: better-sqlite3 is a native .node module that must be compiled per
 * platform/arch. Cross-compiling for Windows ARM64 is unreliable, causing
 * "not a valid Win32 application" errors. WASM runs on all platforms with zero
 * compilation.
 */

import sqlite3Wasm from "node-sqlite3-wasm";
import {
  PROMPT_SEARCH_SQL_NORM_FUNCTION,
  normalizePromptSearchSqlValue,
} from "./prompt-search-filter";

const SQLITE_CUSTOM_FUNCTION_OPTIONS = {
  deterministic: true,
} as const;

type WasmDatabaseConstructor = new (
  path: string,
  options?: { readOnly?: boolean },
) => {
  exec(sql: string): void;
  function(
    name: string,
    func: (value: unknown) => unknown,
    options?: { deterministic?: boolean },
  ): unknown;
  prepare(sql: string): {
    run(params?: unknown): {
      changes: number;
      lastInsertRowid: number | bigint;
    };
    get(params?: unknown): unknown;
    all(params?: unknown): unknown[];
    finalize?: () => void;
  };
  close(): void;
  inTransaction?: boolean;
};

const WasmDatabase = sqlite3Wasm.Database as WasmDatabaseConstructor;

type WasmStatement = ReturnType<
  InstanceType<WasmDatabaseConstructor>["prepare"]
>;

class Statement {
  private isFinalized = false;

  constructor(
    private readonly prepareStatement: () => WasmStatement,
    private stmt: WasmStatement | null,
    private readonly onRelease: () => void,
    private readonly assertAvailable: () => void,
  ) {}

  /**
   * 按 WASM 驱动要求拆分零个、单个及多个参数。
   * @throws {never} 仅调整参数形状。
   */
  private normalizeParams(params: unknown[]): unknown[] | unknown {
    if (params.length === 0) {
      return [];
    }

    if (params.length === 1) {
      return params[0];
    }

    return params;
  }

  /**
   * 执行参数化写入并返回影响行数和插入标识。
   * @throws {Error} 连接无效或执行失败。
   */
  run(...params: unknown[]): {
    changes: number;
    lastInsertRowid: number | bigint;
  } {
    return this.execute((stmt) => {
      const normalized = this.normalizeParams(params);
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.run();
      }
      return stmt.run(normalized);
    });
  }

  /**
   * 读取首条匹配记录，无结果返回空值。
   * @throws {Error} 准备语句或查询失败。
   */
  get(...params: unknown[]): unknown {
    return this.execute((stmt) => {
      const normalized = this.normalizeParams(params);
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.get();
      }
      return stmt.get(normalized);
    });
  }

  /**
   * 读取本次查询的全部匹配记录。
   * @throws {Error} 准备语句或查询失败。
   */
  all(...params: unknown[]): unknown[] {
    return this.execute((stmt) => {
      const normalized = this.normalizeParams(params);
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.all();
      }
      return stmt.all(normalized);
    });
  }

  /**
   * 执行后释放底层语句，让 WASM 及时交还数据库锁。
   * @throws {Error} 语句已释放、执行或释放失败。
   */
  private execute<T>(operation: (stmt: WasmStatement) => T): T {
    this.assertAvailable();
    if (this.isFinalized) {
      throw new Error("Statement already finalized");
    }
    const stmt = this.stmt ?? this.prepareStatement();
    try {
      return operation(stmt);
    } finally {
      // The WASM VFS retains its directory lock until the raw statement ends.
      try {
        stmt.finalize?.();
      } finally {
        this.stmt = null;
        this.onRelease();
      }
    }
  }

  /**
   * 终止语句并通知连接解除跟踪。
   * @throws {Error} 底层语句释放失败。
   */
  finalize(): void {
    if (this.isFinalized) {
      return;
    }
    this.isFinalized = true;
    try {
      this.stmt?.finalize?.();
    } finally {
      this.stmt = null;
      this.onRelease();
    }
  }
}

class DatabaseAdapter {
  private _db: InstanceType<WasmDatabaseConstructor>;
  readonly filePath: string;
  private statements = new Set<Statement>();
  private invalidation: Error | null = null;
  private commitChecks: Array<() => void> | null = null;

  /**
   * 记住首个致命错误，阻止失败连接继续提交。
   * @throws {never} 不再操作底层驱动。
   */
  invalidate(reason: Error): void {
    this.invalidation ??= reason;
  }

  /**
   * 确认当前连接未被标为失效。
   * @throws {Error} 重新抛出使连接失效的首个异常。
   */
  assertAvailable(): void {
    if (this.invalidation) {
      throw this.invalidation;
    }
  }

  get inTransaction(): boolean {
    return this._db.inTransaction ?? false;
  }

  constructor(path: string, options?: { readOnly?: boolean }) {
    this.filePath = path;
    this._db = new WasmDatabase(path, options);
    this._db.function(
      PROMPT_SEARCH_SQL_NORM_FUNCTION,
      normalizePromptSearchSqlValue,
      SQLITE_CUSTOM_FUNCTION_OPTIONS,
    );
  }

  /**
   * Run a PRAGMA statement.
   * - SET form  (e.g. 'foreign_keys = ON')  → executes, returns void
   * - GET form  (e.g. 'table_info(prompts)') → returns row array
   * 查询或更新当前连接的 SQLite 参数。
   * @throws {Error} 驱动不支持参数或查询失败。
   */
  pragma(source: string): unknown {
    this.assertAvailable();
    if (source.includes("=")) {
      this._db.exec(`PRAGMA ${source}`);
      return undefined;
    }
    const stmt = this._db.prepare(`PRAGMA ${source}`);
    try {
      return stmt.all();
    } finally {
      stmt.finalize?.();
    }
  }

  /**
   * 执行不带绑定参数的 SQL。
   * @throws {Error} 连接不可用或 SQL 执行失败。
   */
  exec(sql: string): void {
    this.assertAvailable();
    this._db.exec(sql);
  }

  /**
   * 按 WASM 驱动要求拆分零个、单个及多个参数。
   * @throws {never} 仅调整参数形状。
   */
  private normalizeParams(params: unknown[]): unknown[] | unknown {
    if (params.length === 0) {
      return [];
    }

    if (params.length === 1) {
      return params[0];
    }

    return params;
  }

  /**
   * 执行参数化写入并返回影响行数和插入标识。
   * @throws {Error} 连接无效或执行失败。
   */
  run(
    sql: string,
    ...params: unknown[]
  ): { changes: number; lastInsertRowid: number | bigint } {
    this.assertAvailable();
    const stmt = this._db.prepare(sql);
    const normalized = this.normalizeParams(params);

    try {
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.run();
      }
      return stmt.run(normalized);
    } finally {
      stmt.finalize?.();
    }
  }

  /**
   * 读取首条匹配记录，无结果返回空值。
   * @throws {Error} 准备语句或查询失败。
   */
  get(sql: string, ...params: unknown[]): unknown {
    this.assertAvailable();
    const stmt = this._db.prepare(sql);
    const normalized = this.normalizeParams(params);

    try {
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.get();
      }
      return stmt.get(normalized);
    } finally {
      stmt.finalize?.();
    }
  }

  /**
   * 读取本次查询的全部匹配记录。
   * @throws {Error} 准备语句或查询失败。
   */
  all(sql: string, ...params: unknown[]): unknown[] {
    this.assertAvailable();
    const stmt = this._db.prepare(sql);
    const normalized = this.normalizeParams(params);

    try {
      if (Array.isArray(normalized) && normalized.length === 0) {
        return stmt.all();
      }
      return stmt.all(normalized);
    } finally {
      stmt.finalize?.();
    }
  }

  /**
   * 为当前连接创建受跟踪的可复用语句。
   * @throws {Error} 数据库失效或无法编译 SQL。
   */
  prepare(sql: string): Statement {
    this.assertAvailable();
    let statement: Statement;
    statement = new Statement(
      () => {
        this.assertAvailable();
        return this._db.prepare(sql);
      },
      this._db.prepare(sql),
      () => this.statements.delete(statement),
      () => this.assertAvailable(),
    );
    this.statements.add(statement);
    return statement;
  }

  /**
   * 把校验交给持有实际 COMMIT 的最外层。Web 归属和恢复子图要在同一事务写完后才可判定。
   * @throws {Error} 非适配器事务无法拦截最终提交，拒绝登记。
   */
  beforeCommit(check: () => void): void {
    if (!this.commitChecks || !this.inTransaction) {
      throw new Error("A managed transaction is required for commit checks");
    }
    this.commitChecks.push(check);
  }

  /**
   * 事务回调只执行同步 SQL。嵌套调用共享提交前检查，失败在最外层整笔回滚。
   * @throws {Error} 业务错误、校验冲突和事务错误原样抛出，回滚失败保留两份原因。
   */
  transaction<T extends (...args: unknown[]) => unknown>(fn: T): T {
    return ((...args: unknown[]) => {
      this.assertAvailable();
      if (this.inTransaction) {
        return fn(...args);
      }

      this._db.exec("BEGIN");
      this.commitChecks = [];
      try {
        const result = fn(...args);
        for (const check of this.commitChecks) {
          check();
        }
        this._db.exec("COMMIT");
        return result;
      } catch (error) {
        this.rollbackIfNeeded(error);
        throw error;
      } finally {
        this.commitChecks = null;
      }
    }) as T;
  }

  /**
   * SQLite 遇到 I/O 错误可能已自行回滚，避免二次回滚掩盖原始错误。
   * @throws {AggregateError} 连接仍处于事务且回滚失败。
   */
  private rollbackIfNeeded(cause: unknown): void {
    if (!this.inTransaction) {
      return;
    }
    try {
      this._db.exec("ROLLBACK");
    } catch (rollbackError) {
      const failure = new AggregateError(
        [cause, rollbackError],
        "Database rollback failed",
      );
      this.invalidate(failure);
      throw failure;
    }
  }

  /**
   * 释放本连接持有的语句并关闭底层数据库。
   * @throws {Error} 驱动无法释放资源。
   */
  close(): void {
    let closeError: unknown;
    for (const statement of [...this.statements]) {
      try {
        statement.finalize();
      } catch (error) {
        closeError ??= error;
      }
    }
    try {
      this._db.close();
    } catch (error) {
      closeError ??= error;
    }
    if (closeError) {
      throw closeError;
    }
  }
}

// Export a namespace so existing code can use `Database.Database` as the instance type,
// matching the better-sqlite3 pattern: `let db: Database.Database`
namespace DatabaseAdapter {
  export type Database = DatabaseAdapter;
}

export default DatabaseAdapter;
