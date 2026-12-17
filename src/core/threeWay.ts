import type { Sql } from '../db/db.ts';
import { applyChange, type Outcome } from './applyChange.ts';
import { PRIORITY } from './order.ts';

// R8: three-way compare for a record-level snapshot (a re-read, or a getUpdated-style catch-up).
// A snapshot has one modified time for the whole record, so it cannot say WHICH fields changed.
// Compare each field with the baseline (the last value we know Salesforce held):
//   equal     -> Salesforce did not touch this field; a newer portal value must survive.
//   different -> Salesforce changed it; apply through R1 with the record time (an upper bound).

export type SnapshotDecision = 'unchanged' | 'changed';

export function snapshotDecision(
  baseline: { sf_known: boolean; sf_value: string | null } | undefined,
  snapshotValue: string | null,
): SnapshotDecision {
  if (!baseline || !baseline.sf_known) return snapshotValue === null ? 'unchanged' : 'changed';
  return baseline.sf_value === snapshotValue ? 'unchanged' : 'changed';
}

export interface Snapshot {
  sfId: string;
  fields: Record<string, string | null>;
  lastModifiedDate: string;
  lastModifiedBy?: string;
}

export async function applySnapshot(tx: Sql, recordKey: string, snap: Snapshot): Promise<Record<string, Outcome | 'unchanged'>> {
  const base = await tx.query<{ field: string; sf_known: boolean; sf_value: string | null }>(
    `SELECT field, sf_known, sf_value FROM field_state WHERE record_key = $1`,
    [recordKey],
  );
  const byField = new Map(base.rows.map((r) => [r.field, r]));
  const at = new Date(snap.lastModifiedDate).getTime();
  const result: Record<string, Outcome | 'unchanged'> = {};
  for (const [field, value] of Object.entries(snap.fields)) {
    if (snapshotDecision(byField.get(field), value) === 'unchanged') {
      result[field] = 'unchanged';
      continue;
    }
    const key = `snapshot:${snap.sfId}:${at}`;
    result[field] = await applyChange(tx, {
      recordKey,
      field,
      value,
      version: { at, priority: PRIORITY.salesforce, eventKey: key },
      actor: snap.lastModifiedBy ?? 'salesforce (snapshot)',
      source: 'salesforce',
      changeId: key,
      approxTime: true,
    });
  }
  await tx.query(
    `UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`,
    [recordKey, new Date(at)],
  );
  return result;
}
