import type { Sql } from './db.ts';

// Retention (design section 4, "Data"). Every table here would otherwise grow without bound.
// field_history and field_state are never pruned: history is the audit trail the brief asks for.
//
//   processed_events  7 days  > Salesforce's webhook retry window (24 h) and the 3-day feed
//   outbound_sends    7 days  echoes arrive within seconds; a feed replay within 3 days
//   outbox acked/retired 7 days  kept a week for debugging, then gone (pending/leased/quarantined stay)

export interface PruneResult { processedEvents: number; outboundSends: number; outboxRows: number }

export async function prune(db: Sql, keepDays = 7): Promise<PruneResult> {
  const cutoff = `${keepDays} days`;
  const pe = await db.query(`DELETE FROM processed_events WHERE received_at < clock_timestamp() - $1::interval`, [cutoff]);
  const os = await db.query(`DELETE FROM outbound_sends WHERE sent_at < clock_timestamp() - $1::interval`, [cutoff]);
  const ob = await db.query(
    `DELETE FROM outbox WHERE status IN ('acked', 'retired') AND updated_at < clock_timestamp() - $1::interval`, [cutoff]);
  return { processedEvents: pe.affectedRows ?? 0, outboundSends: os.affectedRows ?? 0, outboxRows: ob.affectedRows ?? 0 };
}

/**
 * Put quarantined rows back in the queue after someone fixed the data (code review finding 9).
 * At most one open row may exist per record (the unique index), so per record:
 *   - a record that already has open work (a newer edit arrived after the quarantine): the
 *     quarantined row is retired; the open row already re-plans from the current values;
 *   - otherwise the NEWEST quarantined row is re-queued and any older ones are retired.
 * The old bulk UPDATE hit the unique index on the first such record and rolled back every row.
 */
export async function replayQuarantine(tx: Sql): Promise<{ requeued: number; retired: number }> {
  // Lock the affected records first (same lock and order as a portal save), so no save can open a
  // pending row between "retire" and "re-queue" and break the one-open-row index (review round 2, #11).
  // Both updates are limited to the records locked here: a row quarantined after this SELECT
  // belongs to an unlocked record and is left for the next replay (review round 3, #10).
  const locked = await tx.query<{ record_key: string }>(
    `SELECT record_key FROM records WHERE record_key IN (SELECT record_key FROM outbox WHERE status = 'quarantined')
      ORDER BY record_key FOR UPDATE`);
  const keys = locked.rows.map((r) => r.record_key);
  if (keys.length === 0) return { requeued: 0, retired: 0 };
  const retired = await tx.query(
    `UPDATE outbox q SET status = 'retired', updated_at = clock_timestamp()
      WHERE q.status = 'quarantined' AND q.record_key = ANY($1::uuid[])
        AND (EXISTS (SELECT 1 FROM outbox o WHERE o.record_key = q.record_key AND o.status IN ('pending', 'leased'))
             OR EXISTS (SELECT 1 FROM outbox n WHERE n.record_key = q.record_key AND n.status = 'quarantined' AND n.id > q.id))
      RETURNING id`, [keys]);
  const requeued = await tx.query(
    `UPDATE outbox SET status = 'pending', next_attempt_at = clock_timestamp(), attempts = 0, updated_at = clock_timestamp()
      WHERE status = 'quarantined' AND record_key = ANY($1::uuid[]) RETURNING id`, [keys]);
  return { requeued: requeued.rows.length, retired: retired.rows.length };
}
