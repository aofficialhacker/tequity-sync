import type { Sql } from '../db/db.ts';
import { toMs } from '../db/db.ts';
import { type Source, type Version, wins } from './order.ts';

// The one function every path goes through: webhooks, the change feed, snapshot re-reads
// and portal saves. Rules R1 (current value), R2 (history), R3 (same change twice),
// R4 (older after newer) and R6 (fields are independent) live here.

export interface FieldChange {
  recordKey: string;
  field: string;
  value: string | null;
  version: Version;
  actor: string;
  source: Source;
  changeId: string; // stable id of the change; repeats across redeliveries (R3)
  approxTime?: boolean; // time came from a record-level snapshot (R8)
}

export type Outcome = 'applied' | 'superseded' | 'echo' | 'duplicate';

interface StateRow {
  value: string | null;
  cur_at: Date;
  cur_priority: number;
  cur_event_key: string;
  sf_known: boolean;
  sf_at: Date | null;
}

async function lockFieldState(tx: Sql, recordKey: string, field: string): Promise<StateRow | null> {
  const r = await tx.query<StateRow>(
    `SELECT value, cur_at, cur_priority, cur_event_key, sf_known, sf_at
       FROM field_state WHERE record_key = $1 AND field = $2 FOR UPDATE`,
    [recordKey, field],
  );
  return r.rows[0] ?? null;
}

async function insertHistory(
  tx: Sql,
  c: Omit<FieldChange, 'version'> & { at: number; eventKey: string },
  outcome: Exclude<Outcome, 'duplicate'>,
): Promise<boolean> {
  const r = await tx.query(
    `INSERT INTO field_history
       (record_key, field, value, actor, source, occurred_at, event_key, change_id, outcome, approx_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (source, change_id, field) DO NOTHING
     RETURNING id`,
    [c.recordKey, c.field, c.value, c.actor, c.source, new Date(c.at), c.eventKey, c.changeId, outcome, c.approxTime ?? false],
  );
  return r.rows.length > 0;
}

/** Move the Salesforce baseline forward, never backward (it is "the latest value Salesforce holds"). */
async function advanceBaseline(tx: Sql, recordKey: string, field: string, value: string | null, at: number): Promise<void> {
  await tx.query(
    `UPDATE field_state SET sf_known = true, sf_value = $3, sf_at = $4
      WHERE record_key = $1 AND field = $2 AND (NOT sf_known OR sf_at IS NULL OR sf_at < $4)`,
    [recordKey, field, value, new Date(at)],
  );
}

/**
 * Apply one field change. Must run inside a transaction.
 * Returns 'duplicate' when this change id was already recorded for this field (nothing changes).
 */
export async function applyChange(tx: Sql, c: FieldChange): Promise<Outcome> {
  const state = await lockFieldState(tx, c.recordKey, c.field);
  const current: Version | null = state
    ? { at: toMs(state.cur_at), priority: state.cur_priority, eventKey: state.cur_event_key }
    : null;
  const outcome = wins(c.version, current) ? 'applied' : 'superseded';

  const isNew = await insertHistory(tx, { ...c, at: c.version.at, eventKey: c.version.eventKey }, outcome);
  if (!isNew) return 'duplicate';

  const at = new Date(c.version.at);
  if (!state) {
    await tx.query(
      `INSERT INTO field_state
         (record_key, field, value, cur_at, cur_priority, cur_event_key, cur_actor, cur_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.recordKey, c.field, c.value, at, c.version.priority, c.version.eventKey, c.actor, c.source],
    );
  } else if (outcome === 'applied') {
    await tx.query(
      `UPDATE field_state
          SET value = $3, cur_at = $4, cur_priority = $5, cur_event_key = $6, cur_actor = $7, cur_source = $8
        WHERE record_key = $1 AND field = $2`,
      [c.recordKey, c.field, c.value, at, c.version.priority, c.version.eventKey, c.actor, c.source],
    );
  }

  // Any Salesforce-side change (even one that lost) tells us what Salesforce holds now.
  if (c.source === 'salesforce') await advanceBaseline(tx, c.recordKey, c.field, c.value, c.version.at);
  return outcome;
}

/**
 * R7: our own write came back. Record it once, move the baseline, leave the current value
 * and its author untouched (the finance user stays the author of the city).
 */
export async function recordEcho(
  tx: Sql,
  e: { recordKey: string; field: string; value: string | null; at: number; actor: string; changeId: string; eventKey: string },
): Promise<Outcome> {
  const isNew = await insertHistory(
    tx,
    { recordKey: e.recordKey, field: e.field, value: e.value, actor: e.actor, source: 'salesforce', changeId: e.changeId, at: e.at, eventKey: e.eventKey },
    'echo',
  );
  if (!isNew) return 'duplicate';
  await advanceBaseline(tx, e.recordKey, e.field, e.value, e.at);
  return 'echo';
}

/**
 * R9 invariant: if any field's current value differs from what Salesforce holds (or Salesforce
 * has never seen it), the record has an open outbox row. Returns true when the record needs a send.
 */
export async function ensureOutbox(tx: Sql, recordKey: string): Promise<boolean> {
  const diff = await tx.query(
    `SELECT 1 FROM field_state
      WHERE record_key = $1 AND (NOT sf_known OR sf_value IS DISTINCT FROM value) LIMIT 1`,
    [recordKey],
  );
  if (diff.rows.length === 0) return false;
  await tx.query(
    `INSERT INTO outbox (record_key) VALUES ($1)
     ON CONFLICT (record_key) WHERE status IN ('pending', 'leased') DO NOTHING`,
    [recordKey],
  );
  return true;
}
