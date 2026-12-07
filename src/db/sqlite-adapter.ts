import { createRequire } from 'node:module';

export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);

/**
 * Opens a SQLite database using the runtime's native zero-dependency engine:
 * - `bun:sqlite` under Bun
 * - `node:sqlite` (`DatabaseSync`) under Node.js >= 22.5
 */
export function openSqliteDatabase(dbPath: string): SqliteDatabase {
  const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';

  if (isBun) {
    const { Database } = require('bun:sqlite') as {
      Database: new (path: string) => {
        exec(sql: string): void;
        query(sql: string): {
          run(...params: unknown[]): unknown;
          get(...params: unknown[]): Record<string, unknown> | null;
          all(...params: unknown[]): Array<Record<string, unknown>>;
        };
        close(): void;
      };
    };

    const db = new Database(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');

    return {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => {
        const stmt = db.query(sql);
        return {
          run: (...params: unknown[]) => stmt.run(...params),
          get: (...params: unknown[]) => {
            const row = stmt.get(...params);
            return row ?? undefined;
          },
          all: (...params: unknown[]) => stmt.all(...params),
        };
      },
      close: () => db.close(),
    };
  }

  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...params: unknown[]): unknown;
        get(...params: unknown[]): Record<string, unknown> | undefined;
        all(...params: unknown[]): Array<Record<string, unknown>>;
      };
      close(): void;
    };
  };

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  return {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => db.prepare(sql),
    close: () => db.close(),
  };
}
