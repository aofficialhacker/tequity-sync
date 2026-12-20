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
  snap_key: string | null;
  sf_known: boolean;
  sf_at: Date | null;
}

async function lockFieldState(tx: Sql, recordKey: string, field: string): Promise<StateRow | null> {
  const r = await tx.query<StateRow>(
    `SELECT value, cur_at, cur_priority, cur_event_key, snap_key, sf_known, sf_at
       FROM field_state WHERE record_key = $1 AND field = $2 FOR UPDATE`,
    [recordKey, field],
  );
  return r.rows[0] ?? null;
}

async function insertHistory(
  tx: Sql,
  c: Omit<FieldChange, 'version'> & { at: number; eventKey: string; unknownOrder?: boolean },
  outcome: Exclude<Outcome, 'duplicate' | 'unchanged'>,
): Promise<boolean> {
  const r = await tx.query(
    `INSERT INTO field_history
       (record_key, field, value, actor, source, occurred_at, event_key, change_id, outcome, approx_time, unknown_order)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (source, change_id, field) DO NOTHING
     RETURNING id`,
    [c.recordKey, c.field, c.value, c.actor, c.source, new Date(c.at), c.eventKey, c.changeId, outcome, c.approxTime ?? false, c.unknownOrder ?? false],
  );
  return r.rows.length > 0;
}

/**
 * Lock the record row for the rest of the transaction. Every path that reads "what still differs"
 * and then decides about the outbox (portal save, webhook, worker results, quarantine replay) takes
 * this lock first, so two of them can never decide on the same record from stale reads. PGlite runs
 * one transaction at a time and hides the race; server Postgres does not (review round 2, #10).
 * Lock order everywhere: records -> field_state -> outbox.
 */
export async function lockRecord(tx: Sql, recordKey: string): Promise<void> {
  await tx.query(`SELECT 1 FROM records WHERE record_key = $1 FOR UPDATE`, [recordKey]);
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
  const outcome: 'applied' | 'superseded' = wins(c.version, current) ? 'applied' : 'superseded';

  // A snapshot (R8) stamps a field with the RECORD's modified time and last modifier: an upper
  // bound for the time, maybe the wrong person. When a real event with the same value turns up later
  // (the feed caught up), it names the real author: the snapshot's history row points to it
  // (replaced_by) and the current value takes that author. The current TIME stays the snapshot's:
  // the snapshot proves Salesforce held this value at that time, so every earlier event must keep
  // losing. (Moving the time back let an earlier C beat the final B in A->B->C->B, round 2 #5.)
  // When several real events match (B set twice), the latest one wins the attribution.
  // The snapshot is found by snap_key, not by the current event key: a full-record webhook that
  // repeats the value re-dates it under its own key, and the link was lost (review round 3, #13).
  const explainsSnapshot = outcome === 'superseded' && c.source === 'salesforce' && !c.approxTime && state !== null
    && state.snap_key !== null && state.value === c.value;
  // A value that wins as a snapshot remembers that snapshot; any other winner clears it.
  const snapKey = c.approxTime ? c.version.eventKey : null;

  const isNew = await insertHistory(tx, { ...c, at: c.version.at, eventKey: c.version.eventKey }, outcome);
  if (!isNew) return 'duplicate';

  const at = new Date(c.version.at);
  if (!state) {
    await tx.query(
      `INSERT INTO field_state
         (record_key, field, value, cur_at, cur_priority, cur_event_key, cur_actor, cur_source, snap_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [c.recordKey, c.field, c.value, at, c.version.priority, c.version.eventKey, c.actor, c.source, snapKey],
    );
  } else if (outcome === 'applied') {
    await tx.query(
      `UPDATE field_state
          SET value = $3, cur_at = $4, cur_priority = $5, cur_event_key = $6, cur_actor = $7, cur_source = $8, snap_key = $9
        WHERE record_key = $1 AND field = $2`,
      [c.recordKey, c.field, c.value, at, c.version.priority, c.version.eventKey, c.actor, c.source, snapKey],
    );
  } else if (explainsSnapshot) {
    // Only an event at or before the snapshot's time can explain it. A later event that set the
    // same value again (B at 11:00 snapshot, C at 11:10, B at 11:20) is not the author of the
    // 11:00 observation (review round 4, #4).
    const marked = await tx.query(
      `UPDATE field_history s SET replaced_by = $4
        WHERE s.record_key = $1 AND s.field = $2 AND s.event_key = $3 AND s.approx_time
          AND $5::timestamptz <= s.occurred_at
          AND (s.replaced_by IS NULL OR $5::timestamptz >= (
                SELECT r.occurred_at FROM field_history r
                 WHERE r.source = 'salesforce' AND r.change_id = s.replaced_by AND r.field = s.field))
        RETURNING s.id`,
      [c.recordKey, c.field, state.snap_key, c.changeId, at],
    );
    if (marked.rows.length) {
      await tx.query(`UPDATE field_state SET cur_actor = $3 WHERE record_key = $1 AND field = $2`, [c.recordKey, c.field, c.actor]);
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
 * R8 with a pending portal edit (decision, 20 Dec): Salesforce changed this field at an UNKNOWN time
 * (a snapshot, or a full-record webhook) while a portal edit to the same field has not reached
 * Salesforce yet. The order cannot be known, so the portal edit stays current, as on an exact tie
 * (A7). The Salesforce value is kept in history as superseded with unknown_order = true, and the
 * baseline moves to it (Salesforce does hold it), so the portal value is sent. If Salesforce's
 * change was really later, its real event arrives through the feed with its true time, wins on R1,
 * and is sent back: the two sides converge on the true winner either way.
 */
export async function recordUnknownOrder(
  tx: Sql,
  o: { recordKey: string; field: string; value: string | null; at: number; actor: string; key: string },
): Promise<Outcome> {
  const isNew = await insertHistory(
    tx,
    { recordKey: o.recordKey, field: o.field, value: o.value, actor: o.actor, source: 'salesforce', changeId: o.key, at: o.at, eventKey: o.key, approxTime: true, unknownOrder: true },
    'superseded',
  );
  if (!isNew) return 'duplicate';
  await advanceBaseline(tx, o.recordKey, o.field, o.value, o.at, o.key);
  return 'superseded';
}

/** True when a portal edit to this field is still waiting to reach Salesforce. */
export async function hasPendingPortalEdit(tx: Sql, recordKey: string, field: string): Promise<boolean> {
  const r = await tx.query(
    `SELECT 1 FROM field_state WHERE record_key = $1 AND field = $2 AND cur_source = 'portal'
        AND (NOT sf_known OR sf_value IS DISTINCT FROM value)`,
    [recordKey, field],
  );
  return r.rows.length > 0;
}

/**
 * R9 invariant: if any field's current value differs from what Salesforce holds (or Salesforce
 * has never seen it), the record has an open outbox row. Returns true when the record needs a send.
 *
 * Exception: values Salesforce already rejected stay parked. If the newest quarantined row of this
 * record was rejected for exactly the set of values that still differ, nothing new is queued; any other
 * event for the record (a sales edit, a feed replay) used to queue the same rejected values again
 * (review round 2, #9). A correction, or any new edit, changes the values and is queued normally.
 * (The rejected values are read from outbound_sends, kept 7 days: a record parked longer is retried
 * once a week, then parked again.)
 */
export async function ensureOutbox(tx: Sql, recordKey: string): Promise<boolean> {
  const diff = await pendingDiff(tx, recordKey);
  if (diff.length === 0) {
    // Both sides agree, so any parked rejection of this record is obsolete. Left in place, it
    // blocked the same value when a user typed it again later, after the rule was lifted
    // (review round 4, #3: Salesforce rejects B, finance restores A, later enters B again).
    await tx.query(`UPDATE outbox SET status = 'retired', updated_at = clock_timestamp()
                     WHERE record_key = $1 AND status = 'quarantined'`, [recordKey]);
    return false;
  }
  const parked = await tx.query<{ field: string; value: string | null }>(
    `SELECT s.field, s.value FROM outbound_sends s
      WHERE s.attempt_id = (SELECT attempt_id FROM outbox WHERE record_key = $1 AND status = 'quarantined' ORDER BY id DESC LIMIT 1)`,
    [recordKey],
  );
  // The SAME set: equal size and every value equal. A subset is new work: if finance restores one of
  // two rejected fields, the other (valid) one must go (review round 3, #3).
  const sameAsParked = parked.rows.length === diff.length
    && diff.every((d) => parked.rows.some((p) => p.field === d.field && p.value === d.value));
  if (sameAsParked) return true;
  await tx.query(
    `INSERT INTO outbox (record_key) VALUES ($1)
     ON CONFLICT (record_key) WHERE status IN ('pending', 'leased') DO NOTHING`,
    [recordKey],
  );
  return true;
}
