import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { D1Like, D1Result, D1Stmt } from '../../src/types.ts';

// A D1-compatible database on top of node:sqlite, so the real SQL of the bot runs in the tests.

class FakeStmt implements D1Stmt {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly params: unknown[];
  constructor(db: DatabaseSync, sql: string, params: unknown[]) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...values: unknown[]): D1Stmt {
    return new FakeStmt(this.db, this.sql, values);
  }
  async first<T>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.params as never[]));
    return (row ?? null) as T | null;
  }
  async all<T>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...(this.params as never[]));
    return { results: rows as T[], success: true, meta: {} };
  }
  async run(): Promise<D1Result> {
    const info = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
  execute(): D1Result {
    const info = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export class FakeD1 implements D1Like {
  readonly sqlite: DatabaseSync;
  queries = 0;
  constructor() {
    this.sqlite = new DatabaseSync(':memory:');
    // every migration in file-name order, like `wrangler d1 migrations apply` and railway/sqlite.ts do
    const dir = new URL('../../migrations/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => /^\d+.*\.sql$/.test(f)).sort()) this.sqlite.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  prepare(sql: string): D1Stmt {
    return new FakeStmt(this.sqlite, sql, []);
  }
  /** Like D1: all statements in one transaction. */
  async batch(statements: D1Stmt[]): Promise<D1Result[]> {
    this.queries += 1;
    this.sqlite.exec('BEGIN');
    try {
      const out = statements.map((s) => (s as FakeStmt).execute());
      this.sqlite.exec('COMMIT');
      return out;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
  rows<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.sqlite.prepare(sql).all(...(params as never[])) as T[];
  }
  row<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
    return this.sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
  }
  exec(sql: string): void {
    this.sqlite.exec(sql);
  }
}
