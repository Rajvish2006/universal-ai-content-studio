import type Database from 'better-sqlite3';
import type { Pool, PoolClient, QueryResultRow } from 'pg';

export interface DbRunResult {
  changes: number;
  lastInsertRowid: number | string | null;
}

export interface DbClient {
  readonly dialect: 'sqlite' | 'postgres';
  get<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<DbRunResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
}

/**
 * Translates SQLite positional `?` placeholders into PostgreSQL `$1, $2, ...`
 * safely while ignoring single-quoted strings, double-quoted identifiers,
 * SQL line/block comments, and `$$` dollar-quoted literals.
 */
export function translatePlaceholdersToPg(sql: string): string {
  let out = '';
  let idx = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment -- ... \n
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Single-quoted string literal (handles escaped '')
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (sql[j] === "'") {
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted identifier (handles escaped "")
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"' && sql[j + 1] === '"') {
          j += 2;
          continue;
        }
        if (sql[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Dollar-quoted literal $$...$$
    if (ch === '$' && next === '$') {
      const end = sql.indexOf('$$', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Positional placeholder ?
    if (ch === '?') {
      idx += 1;
      out += `$${idx}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const sqliteTxQueues = new WeakMap<Database.Database, Promise<void>>();

/**
 * Async wrapper around synchronous better-sqlite3 so Stage 3C services can
 * migrate incrementally and run full regression tests before switching to Neon.
 */
export class SqliteAsyncAdapter implements DbClient {
  readonly dialect = 'sqlite' as const;
  private readonly db: Database.Database;
  private inTransaction = false;

  constructor(db: Database.Database, inTransaction = false) {
    this.db = db;
    this.inTransaction = inTransaction;
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<DbRunResult> {
    const info = this.db.prepare(sql).run(...params);
    return {
      changes: Number(info.changes || 0),
      lastInsertRowid:
        info.lastInsertRowid !== undefined && info.lastInsertRowid !== null
          ? Number(info.lastInsertRowid)
          : null,
    };
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    if (this.inTransaction) {
      return fn(this);
    }
    const previous = sqliteTxQueues.get(this.db) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    sqliteTxQueues.set(this.db, next);
    await previous;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      const txAdapter = new SqliteAsyncAdapter(this.db, true);
      try {
        const result = await fn(txAdapter);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error when original error takes precedence
        }
        throw err;
      }
    } finally {
      release();
    }
  }
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

function toPgSqlAndParams(sql: string, params: readonly unknown[]): { text: string; values: unknown[] } {
  return {
    text: translatePlaceholdersToPg(sql),
    values: Array.from(params),
  };
}

/**
 * Async PostgreSQL adapter backed by pg.Pool (pooled Neon PgBouncer URL) or a
 * checked-out PoolClient inside an explicit BEGIN/COMMIT/ROLLBACK transaction.
 */
export class PostgresAdapter implements DbClient {
  readonly dialect = 'postgres' as const;
  private readonly pool: Pool | null;
  private readonly client: Queryable;
  private readonly inTransaction: boolean;

  constructor(poolOrClient: Pool | PoolClient, options?: { inTransaction?: boolean }) {
    this.inTransaction = Boolean(options?.inTransaction);
    if (!this.inTransaction && 'connect' in poolOrClient) {
      this.pool = poolOrClient as Pool;
      this.client = poolOrClient;
    } else {
      this.pool = null;
      this.client = poolOrClient;
    }
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> {
    const q = toPgSqlAndParams(sql, params);
    const res = await this.client.query<QueryResultRow>(q.text, q.values);
    return res.rows[0] as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const q = toPgSqlAndParams(sql, params);
    const res = await this.client.query<QueryResultRow>(q.text, q.values);
    return res.rows as T[];
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<DbRunResult> {
    const q = toPgSqlAndParams(sql, params);
    const res = await this.client.query<QueryResultRow>(q.text, q.values);
    const firstRow = res.rows?.[0] as { id?: number | string } | undefined;
    return {
      changes: Number(res.rowCount || 0),
      lastInsertRowid: firstRow?.id !== undefined ? firstRow.id : null,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.client.query(sql);
  }

  async transaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    if (this.inTransaction || !this.pool) {
      return fn(this);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const txAdapter = new PostgresAdapter(client, { inTransaction: true });
      const result = await fn(txAdapter);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // preserve original error
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export function asDbClient(dbOrClient: Database.Database | DbClient): DbClient {
  return 'dialect' in dbOrClient ? dbOrClient : new SqliteAsyncAdapter(dbOrClient);
}
