// SQLite through Node's built-in node:sqlite. Migrations are the .sql files in migrations/,
// applied in name order; each one runs once, and is recorded in schema_migrations.

import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = join(import.meta.dirname, '..', '..');

/** data/flight-planner.db unless DB_PATH says otherwise. */
export const DEFAULT_DB_PATH = join(root, 'data', 'flight-planner.db');
export const MIGRATIONS_DIR = join(root, 'migrations');

/** Applies the migrations not applied yet; returns their names. */
export function migrate(db: DatabaseSync, dir = MIGRATIONS_DIR): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => String(row.version)),
  );
  const pending = readdirSync(dir)
    .filter((name) => name.endsWith('.sql') && !applied.has(name))
    .sort();
  for (const name of pending) {
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(dir, name), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${name} failed: ${(err as Error).message}`);
    }
  }
  return pending;
}

/** Opens (creating if needed) the database and brings it up to date. ":memory:" for a throwaway one. */
export function openDatabase(path = process.env.DB_PATH || DEFAULT_DB_PATH): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  migrate(db);
  return db;
}
