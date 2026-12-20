import type { Db, Sql } from '../db/db.ts';
import { applyChange, ensureOutbox, lockRecord, observeUnchanged, recordEcho, type Outcome } from '../core/applyChange.ts';
import { observeChangedField } from '../core/threeWay.ts';
import { INTEGRATION_USER, isObjectType, unknownFields, type ObjectType } from '../core/fields.ts';
import { PRIORITY } from '../core/order.ts';
import { verify } from './signature.ts';

// Inbound path (design section 5): signature -> validate -> one transaction
// { dedupe by eventId (R3), find or create the record (R4 placeholders), per field: echo (R7)
//   or applyChange (R1/R2/R4), raise sf_modstamp, convergence check (R9) } -> 200.
// The change-feed replay (src/catchup/replay.ts) calls applySalesforceEvent too.

export interface SfEvent {
  eventId: string;
  changeId: string; // A13: stable across redeliveries
  recordId: string;
  objectType: ObjectType;
  changeType: 'create' | 'update';
  occurredAt: string;
  changedBy: string;
  changedFields: Record<string, string | null>;
  portalId?: string; // Portal_Id__c, present on records we created (A9)
}

export function parseEvent(x: unknown): SfEvent | string {
  if (!x || typeof x !== 'object') return 'body must be an object';
  const e = x as Record<string, unknown>;
  for (const k of ['eventId', 'recordId', 'occurredAt', 'changedBy'] as const) {
    if (typeof e[k] !== 'string' || !e[k]) return `missing ${k}`;
  }
  if (!isObjectType(e.objectType)) return 'unknown objectType';
  if (Number.isNaN(Date.parse(e.occurredAt as string))) return 'occurredAt is not a time';
  if (!e.changedFields || typeof e.changedFields !== 'object') return 'missing changedFields';
  const fields = e.changedFields as Record<string, unknown>;
  const bad = unknownFields(e.objectType, fields);
  if (bad.length) return `unknown fields: ${bad.join(', ')}`;
  for (const [k, v] of Object.entries(fields)) if (v !== null && typeof v !== 'string') return `field ${k} must be a string or null`;
  return {
    eventId: e.eventId as string,
    // Without a changeId we fall back to the eventId (A13 says what that costs).
    changeId: typeof e.changeId === 'string' && e.changeId ? e.changeId : (e.eventId as string),
    recordId: e.recordId as string,
    objectType: e.objectType,
    changeType: e.changeType === 'create' ? 'create' : 'update',
    occurredAt: e.occurredAt as string,
    changedBy: e.changedBy as string,
    changedFields: fields as Record<string, string | null>,
    portalId: typeof e.portalId === 'string' ? e.portalId : undefined,
  };
}

/** Find our record for a Salesforce id, creating a placeholder when the create has not arrived yet (R4). */
export async function recordForSfId(tx: Sql, sfId: string, objectType: ObjectType, isCreate: boolean, portalId?: string): Promise<string> {
  const found = await tx.query<{ record_key: string }>(`SELECT record_key FROM records WHERE sf_id = $1`, [sfId]);
  if (found.rows[0]) {
    if (isCreate) await tx.query(`UPDATE records SET is_placeholder = false WHERE sf_id = $1`, [sfId]);
    return found.rows[0].record_key;
  }
  // Our own create can echo back BEFORE our HTTP call returns the new Salesforce id.
  // The event carries Portal_Id__c (our record_key), so attach instead of creating a duplicate.
  if (portalId && /^[0-9a-f-]{36}$/i.test(portalId)) {
    const mine = await tx.query<{ record_key: string }>(
      `UPDATE records SET sf_id = $2, is_placeholder = false WHERE record_key = $1 AND sf_id IS NULL RETURNING record_key`,
      [portalId, sfId],
    );
    if (mine.rows[0]) return mine.rows[0].record_key;
  }
  const r = await tx.query<{ record_key: string }>(
    `INSERT INTO records (object_type, sf_id, is_placeholder) VALUES ($1, $2, $3) RETURNING record_key`,
    [objectType, sfId, !isCreate],
  );
  return r.rows[0].record_key;
}

// An echo must be a value we really sent, sent close to the event's time. Our send time is taken
// just before the HTTPS call and occurredAt is Salesforce's commit time, so:
//   occurredAt - (call timeout 10 s + clock skew 1 s, A6)  <=  sent_at  <=  occurredAt + skew
// The window bounds the case "automation later restores a value we once sent": outside these
// seconds it is applied as a real Salesforce change. Inside them it is still taken for an echo
// (a stated limit: real Salesforce returns no change id on the write response to match exactly).
export const ECHO_WINDOW_BEFORE_MS = 15_000;
export const ECHO_WINDOW_AFTER_MS = 2_000;

async function isEcho(tx: Sql, recordKey: string, field: string, value: string | null, changedBy: string, at: number): Promise<boolean> {
  if (changedBy !== INTEGRATION_USER) return false;
  const r = await tx.query(
    `SELECT 1 FROM outbound_sends
      WHERE record_key = $1 AND field = $2 AND value IS NOT DISTINCT FROM $3 AND status = 'sent'
        AND sent_at BETWEEN $4::timestamptz - ($5 || ' milliseconds')::interval
                        AND $4::timestamptz + ($6 || ' milliseconds')::interval
      LIMIT 1`,
    [recordKey, field, value, new Date(at), String(ECHO_WINDOW_BEFORE_MS), String(ECHO_WINDOW_AFTER_MS)],
  );
  return r.rows.length > 0;
}

/**
 * 'changed' (A2, the default): a webhook lists only the fields that changed.
 * 'full': it carries the whole record; fields equal to what Salesforce already held are not edits.
 * The change feed is always 'changed'.
 */
export type PayloadMode = 'changed' | 'full';

export async function applySalesforceEvent(tx: Sql, ev: SfEvent, mode: PayloadMode = 'changed'): Promise<{ recordKey: string; outcomes: Record<string, Outcome> }> {
  const recordKey = await recordForSfId(tx, ev.recordId, ev.objectType, ev.changeType === 'create', ev.portalId);
  await lockRecord(tx, recordKey);
  const at = Date.parse(ev.occurredAt);
  // R1 tie-break key: the stable changeId, not the delivery id (a redelivery gets a new eventId).
  const key = ev.changeId;
  // A full-record update cannot say WHICH fields this event changed: a differing field may have
  // changed earlier (its own webhook delayed or lost). So it is an observation at an unknown time up
  // to occurredAt, handled like a snapshot (R8), not an edit made at occurredAt by this actor.
  const fullUpdate = mode === 'full' && ev.changeType !== 'create';
  const outcomes: Record<string, Outcome> = {};
  for (const [field, raw] of Object.entries(ev.changedFields)) {
    let value = raw;
    // Contact -> customer link: Salesforce id on the wire, our record_key inside (placeholder if unknown).
    if (field === 'customerId' && raw !== null) value = await recordForSfId(tx, raw, 'Customer', false);
    if (fullUpdate && (await observeUnchanged(tx, recordKey, field, value, at, key))) {
      outcomes[field] = 'unchanged';
    } else if (await isEcho(tx, recordKey, field, value, ev.changedBy, at)) {
      outcomes[field] = await recordEcho(tx, { recordKey, field, value, at, actor: ev.changedBy, changeId: ev.changeId, eventKey: key });
    } else if (fullUpdate) {
      outcomes[field] = await observeChangedField(tx, { recordKey, field, value, at, actor: ev.changedBy, key: `snapshot:${ev.changeId}` });
    } else {
      outcomes[field] = await applyChange(tx, {
        recordKey, field, value, actor: ev.changedBy, source: 'salesforce', changeId: ev.changeId,
        version: { at, priority: PRIORITY.salesforce, eventKey: key },
      });
    }
  }
  await tx.query(
    `UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`,
    [recordKey, new Date(at)],
  );
  await ensureOutbox(tx, recordKey); // R9: only sends if our winner differs from what Salesforce holds
  return { recordKey, outcomes };
}

export type WebhookResult =
  | { status: 401 | 400; error: string }
  | { status: 200; duplicate: true }
  | { status: 200; duplicate: false; recordKey: string; outcomes: Record<string, Outcome> };

export async function handleWebhook(db: Db, rawBody: Buffer, signature: string | undefined, secret: string, mode: PayloadMode = 'changed'): Promise<WebhookResult> {
  if (!verify(rawBody, signature, secret)) return { status: 401, error: 'bad signature' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { status: 400, error: 'invalid JSON' };
  }
  const ev = parseEvent(parsed);
  if (typeof ev === 'string') return { status: 400, error: ev };
  return db.transaction(async (tx) => {
    const fresh = await tx.query(
      `INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id`,
      [ev.eventId],
    );
    if (fresh.rows.length === 0) return { status: 200 as const, duplicate: true as const };
    const r = await applySalesforceEvent(tx, ev, mode);
    return { status: 200 as const, duplicate: false as const, ...r };
  });
}
