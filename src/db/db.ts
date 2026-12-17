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

export function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  return new Date(String(v)).getTime();
}
