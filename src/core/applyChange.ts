import type { Sql } from '../db/db.ts';
import { toMs } from '../db/db.ts';
import { PRIORITY, type Source, type Version, wins } from './order.ts';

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

// 'unchanged' is only returned for full-record webhooks: the field equals what Salesforce
// already held, so it is not an edit and writes no history (R5).
export type Outcome = 'applied' | 'superseded' | 'echo' | 'duplicate' | 'unchanged';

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
  outcome: Exclude<Outcome, 'duplicate' | 'unchanged'>,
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

/**
 * Move the Salesforce baseline forward from a REAL Salesforce event (webhook, feed, snapshot).
 * Ordered by (time, key) like R1, never backward. At an equal time a real event also replaces a
 * provisional value that our own write's HTTP response put there: the response only repeats what
 * we asked for, while the event says what Salesforce actually stored (automation may have changed
 * it in the same save). Without this, the baseline kept our requested value, the record looked
 * out of sync forever, and the worker re-sent a no-op PATCH in a loop (code review finding 1).
 */
export async function advanceBaseline(tx: Sql, recordKey: string, field: string, value: string | null, at: number, key: string): Promise<void> {
  await tx.query(
    `UPDATE field_state SET sf_known = true, sf_value = $3, sf_at = $4, sf_key = $5, sf_provisional = false
      WHERE record_key = $1 AND field = $2
        AND (NOT sf_known OR sf_at IS NULL OR sf_at < $4
             OR (sf_at = $4 AND (sf_provisional OR sf_key IS NULL OR sf_key < $5)))`,
    [recordKey, field, value, new Date(at), key],
  );
}

/**
 * Our write succeeded: Salesforce now holds what we sent, as of `at` (its LastModifiedDate).
 * Provisional, and strictly newer only: it never overrides a real event with the same time.
 */
export async function provisionalBaseline(tx: Sql, recordKey: string, field: string, value: string | null, at: Date): Promise<void> {
  await tx.query(
    `UPDATE field_state SET sf_known = true, sf_value = $3, sf_at = $4, sf_key = NULL, sf_provisional = true
      WHERE record_key = $1 AND field = $2 AND (NOT sf_known OR sf_at IS NULL OR sf_at < $4)`,
    [recordKey, field, value, at],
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
  let outcome: 'applied' | 'superseded' = wins(c.version, current) ? 'applied' : 'superseded';

  // A snapshot re-read (R8) stamps a field with the RECORD's modified time and last modifier: an
  // upper bound, maybe the wrong person. When the real event for that same value turns up later
  // (feed caught up), it explains the snapshot: it takes over as the current version with its true
  // time and author, and the snapshot row is marked as replaced instead of standing as a second edit.
  const reconciles = outcome === 'superseded' && c.source === 'salesforce' && !c.approxTime && state !== null
    && state.cur_event_key.startsWith('snapshot:') && state.value === c.value;
  if (reconciles) outcome = 'applied';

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
    if (reconciles) {
      await tx.query(
        `UPDATE field_history SET replaced_by = $4
          WHERE record_key = $1 AND field = $2 AND event_key = $3 AND approx_time AND replaced_by IS NULL`,
        [c.recordKey, c.field, state.cur_event_key, c.changeId],
      );
    }
  }

  // Any Salesforce-side change (even one that lost) tells us what Salesforce holds now.
  if (c.source === 'salesforce') await advanceBaseline(tx, c.recordKey, c.field, c.value, c.version.at, c.version.eventKey);
  return outcome;
}

/**
 * Full-record webhooks (A2 answered the other way): a field whose value equals what Salesforce
 * already held was not edited. No history row and no new current value, so a pending portal edit
 * survives (the R8 rule). What the event does prove is that Salesforce still held that value at
 * this time, so the baseline time moves on, and a Salesforce-owned current value is re-dated.
 * Re-dating matters for order: an older event that arrives late is then correctly 'superseded'.
 * Returns false when the field is NOT unchanged (the caller applies it as a normal change).
 */
export async function observeUnchanged(tx: Sql, recordKey: string, field: string, value: string | null, at: number, key: string): Promise<boolean> {
  const base = await tx.query<{ sf_known: boolean; sf_value: string | null }>(
    `SELECT sf_known, sf_value FROM field_state WHERE record_key = $1 AND field = $2 FOR UPDATE`, [recordKey, field]);
  const b = base.rows[0];
  if (!b || !b.sf_known || b.sf_value !== value) return false;
  await advanceBaseline(tx, recordKey, field, value, at, key);
  await tx.query(
    `UPDATE field_state SET cur_at = $4, cur_priority = $6, cur_event_key = $5
      WHERE record_key = $1 AND field = $2 AND cur_source = 'salesforce' AND value IS NOT DISTINCT FROM $3
        AND (cur_at, cur_priority, cur_event_key) < ($4::timestamptz, $6::smallint, $5::text)`,
    [recordKey, field, value, new Date(at), key, PRIORITY.salesforce],
  );
  return true;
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
  await advanceBaseline(tx, e.recordKey, e.field, e.value, e.at, e.eventKey);
  return 'echo';
}

/** Fields whose current value differs from what Salesforce holds (or Salesforce has never seen). */
export async function pendingDiff(tx: Sql, recordKey: string): Promise<{ field: string; value: string | null }[]> {
  const r = await tx.query<{ field: string; value: string | null }>(
    `SELECT field, value FROM field_state
      WHERE record_key = $1 AND (NOT sf_known OR sf_value IS DISTINCT FROM value) ORDER BY field`,
    [recordKey],
  );
  return r.rows;
}

/**
 * R9 invariant: if any field's current value differs from what Salesforce holds (or Salesforce
 * has never seen it), the record has an open outbox row. Returns true when the record needs a send.
 */
export async function ensureOutbox(tx: Sql, recordKey: string): Promise<boolean> {
  if ((await pendingDiff(tx, recordKey)).length === 0) return false;
  await tx.query(
    `INSERT INTO outbox (record_key) VALUES ($1)
     ON CONFLICT (record_key) WHERE status IN ('pending', 'leased') DO NOTHING`,
    [recordKey],
  );
  return true;
}
