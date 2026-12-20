import type { Sql } from '../db/db.ts';
import { applyChange, hasPendingPortalEdit, recordUnknownOrder, type Outcome } from './applyChange.ts';
import { PRIORITY } from './order.ts';

// R8: three-way compare for a record-level snapshot (a re-read, or a getUpdated-style catch-up).
// A snapshot has one modified time for the whole record, so it cannot say WHICH fields changed or WHEN.
// Compare each field with the baseline (the last value we know Salesforce held):
//   equal     -> Salesforce did not touch this field; a newer portal value must survive.
//   different -> Salesforce changed it at some time up to the record time (an upper bound):
//                - no portal edit waiting on this field: apply it through R1 with the record time;
//                - a portal edit waiting on this field: the order is unknown, so the portal edit
//                  stays current (decision, 20 Dec) and the conflict is logged (recordUnknownOrder).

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

/**
 * One field that Salesforce changed at an unknown time up to `at`. Shared by snapshot re-reads and
 * full-record webhooks. History marks it approx_time; `key` must start with "snapshot:" so a later
 * real event can be matched to it (applyChange).
 */
export async function observeChangedField(
  tx: Sql,
  o: { recordKey: string; field: string; value: string | null; at: number; actor: string; key: string },
): Promise<Outcome> {
  // Older than what we already know Salesforce holds: the observation describes a past state, so it
  // says nothing about the present. Example: finance's B reached Salesforce at 12:00 (our baseline),
  // then a delayed full-record webhook from 11:00 still carries the old A. Applying A, timed 11:00,
  // beat B's own 10:00 edit time and sent A back (review round 3, #2). The real per-field history of
  // that period comes from the feed, so nothing is written here.
  const base = await tx.query<{ sf_at: Date | null }>(
    `SELECT sf_at FROM field_state WHERE record_key = $1 AND field = $2 AND sf_known`, [o.recordKey, o.field]);
  const sfAt = base.rows[0]?.sf_at;
  if (sfAt && sfAt.getTime() > o.at) return 'superseded';
  if (await hasPendingPortalEdit(tx, o.recordKey, o.field)) return recordUnknownOrder(tx, o);
  return applyChange(tx, {
    recordKey: o.recordKey, field: o.field, value: o.value, actor: o.actor, source: 'salesforce', changeId: o.key,
    version: { at: o.at, priority: PRIORITY.salesforce, eventKey: o.key }, approxTime: true,
  });
}

export async function applySnapshot(tx: Sql, recordKey: string, snap: Snapshot): Promise<Record<string, Outcome | 'unchanged'>> {
  const base = await tx.query<{ field: string; sf_known: boolean; sf_value: string | null }>(
    `SELECT field, sf_known, sf_value FROM field_state WHERE record_key = $1`,
    [recordKey],
  );
  const byField = new Map(base.rows.map((r) => [r.field, r]));
  const at = new Date(snap.lastModifiedDate).getTime();
  const key = `snapshot:${snap.sfId}:${at}`;
  const result: Record<string, Outcome | 'unchanged'> = {};
  for (const [field, value] of Object.entries(snap.fields)) {
    if (snapshotDecision(byField.get(field), value) === 'unchanged') {
      result[field] = 'unchanged';
      continue;
    }
    result[field] = await observeChangedField(tx, { recordKey, field, value, at, actor: snap.lastModifiedBy ?? 'salesforce (snapshot)', key });
  }
  await tx.query(
    `UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`,
    [recordKey, new Date(at)],
  );
  return result;
}
