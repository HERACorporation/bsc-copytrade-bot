import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { D1Like, D1Result, D1Stmt } from '../src/types.ts';
import { errMsg } from '../src/util.ts';

// The bot talks to its database through the small D1 interface of src/types.ts. On Cloudflare that is D1;
// on Railway it is this class, which keeps the same SQL in a SQLite file on a Railway volume (node:sqlite, no extra package).
//
// node:sqlite is synchronous: a method below never yields in the middle of its work, so no other query can run
// between BEGIN and COMMIT. That is what makes batch() a real all-or-nothing transaction, like D1's batch().

/** node:sqlite returns rows without a prototype; D1 returns ordinary objects, and the code should see the same thing. */
function plain(row: object): Record<string, unknown> {
  return { ...row };
}

class SqliteStmt implements D1Stmt {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly params: unknown[];
  constructor(db: DatabaseSync, sql: string, params: unknown[]) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...values: unknown[]): D1Stmt {
    return new SqliteStmt(this.db, this.sql, values);
  }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.params as never[]));
    return row ? (plain(row) as T) : null;
  }
  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const rows = this.db.prepare(this.sql).all(...(this.params as never[]));
    return { results: rows.map((row) => plain(row) as T), success: true, meta: {} };
  }
  async run(): Promise<D1Result> {
    return this.execute();
  }
  /** Runs the statement right now; batch() uses it so that every statement is inside the transaction. */
  execute(): D1Result {
    const info = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

export class SqliteD1 implements D1Like {
  readonly sqlite: DatabaseSync;
  constructor(sqlite: DatabaseSync) {
    this.sqlite = sqlite;
  }
  prepare(sql: string): D1Stmt {
    return new SqliteStmt(this.sqlite, sql, []);
  }
  /** Like D1: all statements in one transaction, and if one of them fails none of them is kept. */
  async batch(statements: D1Stmt[]): Promise<D1Result[]> {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const out = statements.map((s) => {
        if (!(s instanceof SqliteStmt)) throw new Error('batch() was given a statement of another database');
        return s.execute();
      });
      this.sqlite.exec('COMMIT');
      return out;
    } catch (error) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch {
        /* nothing is open any more; the original error is the one worth reporting */
      }
      throw error;
    }
  }
  close(): void {
    this.sqlite.close();
  }
}

/** Opens (and creates, with its folder) the database file. ':memory:' gives a throw-away database for tests. */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  sqlite.exec('PRAGMA foreign_keys = ON');
  return sqlite;
}

/**
 * Applies every migrations/NNNN_*.sql that this database has not seen yet, in file-name order, each inside its own
 * transaction, and remembers it in the table _migrations. Safe to call on every start. Returns the names it applied.
 * (D1 does the same job with `wrangler d1 migrations apply`; this is the equivalent for the SQLite file.)
 */
export function applyMigrations(sqlite: DatabaseSync, dir: string, now: number = Date.now()): string[] {
  sqlite.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const done = new Set((sqlite.prepare('SELECT name FROM _migrations').all() as { name: string }[]).map((row) => row.name));
  const files = readdirSync(dir)
    .filter((file) => /^\d+.*\.sql$/.test(file))
    .sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      sqlite.exec(sql);
      sqlite.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(file, now);
      sqlite.exec('COMMIT');
    } catch (error) {
      try {
        sqlite.exec('ROLLBACK');
      } catch {
        /* nothing is open any more */
      }
      throw new Error(`migration ${file} failed and was rolled back: ${errMsg(error)}`);
    }
    applied.push(file);
  }
  return applied;
}
