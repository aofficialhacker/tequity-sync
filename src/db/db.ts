import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite, type Transaction } from '@electric-sql/pglite';

/** Anything we can run SQL on: the database itself or an open transaction. */
export type Sql = Pick<PGlite, 'query'> | Transaction;
export type Db = PGlite;

const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));

/**
 * Open Postgres (PGlite). With a dataDir the data lives on disk and survives a process
 * restart (the outbox rule, R10). Without one it is in memory (unit tests).
 */
export async function openDb(dataDir?: string): Promise<Db> {
  const db = dataDir ? await PGlite.create(dataDir) : await PGlite.create();
  await db.exec(readFileSync(schemaPath, 'utf8'));
  return db;
}

/**
 * Run a transaction again when server Postgres aborts it for a deadlock (40P01) or a serialization
 * failure (40001). A feed page locks several records in feed order, so it can meet another
 * transaction locking in another order; Postgres then cancels one of the two. PGlite runs one
 * transaction at a time and never does. The function must be safe to repeat (it is all one transaction).
 */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (i >= attempts || (code !== '40P01' && code !== '40001')) throw e;
      await new Promise((r) => setTimeout(r, 20 * i + Math.random() * 30));
    }
  }
}

export function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  return new Date(String(v)).getTime();
}
