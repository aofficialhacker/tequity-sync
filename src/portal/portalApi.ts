import type { Db, Sql } from '../db/db.ts';
import { toMs } from '../db/db.ts';
import { applyChange, ensureOutbox, type Outcome } from '../core/applyChange.ts';
import { isObjectType, unknownFields, type ObjectType } from '../core/fields.ts';
import { PRIORITY } from '../core/order.ts';

// Outbound path, first half (design section 6): a portal save is one transaction:
// lock the record -> take the time from the Postgres clock (A5) and a sequence number -> applyChange
// per field (history first) -> open an outbox row if Salesforce now differs (R9) -> commit.
// After the commit the edit is safe on disk even if Salesforce is down.

export interface PortalEdit {
  editedBy: string;
  changedFields: Record<string, string | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validate(objectType: ObjectType, fields: Record<string, unknown>, editedBy: unknown): string | null {
  if (typeof editedBy !== 'string' || !editedBy) return 'editedBy is required (the session user)';
  if (!fields || typeof fields !== 'object' || Object.keys(fields).length === 0) return 'changedFields must name at least one field';
  const bad = unknownFields(objectType, fields);
  if (bad.length) return `unknown fields: ${bad.join(', ')}`;
  for (const [k, v] of Object.entries(fields)) if (v !== null && typeof v !== 'string') return `field ${k} must be a string or null`;
  return null;
}

/**
 * A contact's customer link must point at a customer that exists here (and records are never
 * deleted, so it stays). Without this, an
 * unknown id made the worker wait for "the customer to reach Salesforce" forever, and a malformed
 * id failed with a SQL error (code review finding 10).
 */
async function validateCustomerLink(tx: Sql, fields: Record<string, string | null>): Promise<string | null> {
  const id = fields.customerId;
  if (id === undefined || id === null) return null;
  if (!UUID.test(id)) return 'customerId must be the portal id (uuid) of a customer';
  // No lock on the customer: records are never deleted (deletes are out of scope), so it cannot
  // vanish. A FOR SHARE here made "lock contact, then customer" and could deadlock against a feed
  // page that locks the customer first, then the contact (review round 3, #9).
  const r = await tx.query<{ object_type: string }>(`SELECT object_type FROM records WHERE record_key = $1`, [id]);
  if (!r.rows[0]) return `customerId ${id} does not exist`;
  if (r.rows[0].object_type !== 'Customer') return `customerId ${id} is not a customer`;
  return null;
}

/**
 * Store the customer link in the form Postgres prints uuids (lower case). Values are compared as
 * text, so "ABC..." and "abc..." looked different from Salesforce's copy forever, and the worker
 * re-sent a PATCH that changed nothing, again and again (review round 2, #4).
 */
function canonical(fields: Record<string, string | null>): Record<string, string | null> {
  return typeof fields.customerId === 'string' ? { ...fields, customerId: fields.customerId.toLowerCase() } : fields;
}

async function applyPortalFields(tx: Sql, recordKey: string, edit: PortalEdit): Promise<Record<string, Outcome>> {
  // Version time comes from the database clock, after the row lock: never the browser's clock.
  // Two saves can land in the same millisecond; the sequence (also taken after the lock) orders
  // them, so the later save always wins. A random id here let the earlier save win half the time.
  const now = await tx.query<{ now: Date; seq: string }>(
    `SELECT date_trunc('milliseconds', clock_timestamp()) AS now, lpad(nextval('portal_save_seq')::text, 19, '0') AS seq`);
  const at = toMs(now.rows[0].now);
  const key = `portal:${now.rows[0].seq}`;
  const outcomes: Record<string, Outcome> = {};
  for (const [field, value] of Object.entries(canonical(edit.changedFields))) {
    outcomes[field] = await applyChange(tx, {
      recordKey, field, value, actor: edit.editedBy, source: 'portal', changeId: key,
      version: { at, priority: PRIORITY.portal, eventKey: key },
    });
  }
  await ensureOutbox(tx, recordKey);
  return outcomes;
}

export async function createRecord(db: Db, objectType: unknown, edit: PortalEdit): Promise<{ status: 201; recordKey: string } | { status: 400; error: string }> {
  if (!isObjectType(objectType)) return { status: 400, error: 'unknown objectType' };
  const err = validate(objectType, edit.changedFields ?? {}, edit.editedBy);
  if (err) return { status: 400, error: err };
  return db.transaction(async (tx) => {
    const linkErr = await validateCustomerLink(tx, edit.changedFields);
    if (linkErr) return { status: 400 as const, error: linkErr };
    const r = await tx.query<{ record_key: string }>(`INSERT INTO records (object_type) VALUES ($1) RETURNING record_key`, [objectType]);
    const recordKey = r.rows[0].record_key;
    await applyPortalFields(tx, recordKey, edit);
    return { status: 201 as const, recordKey };
  });
}

export async function editRecord(db: Db, recordKey: string, edit: PortalEdit): Promise<{ status: 200; outcomes: Record<string, Outcome> } | { status: 400 | 404; error: string }> {
  if (!UUID.test(recordKey)) return { status: 404, error: 'no such record' };
  return db.transaction(async (tx) => {
    // Serialise saves to the same record (A4): the later save gets the later clock and sequence, and wins.
    const rec = await tx.query<{ object_type: ObjectType }>(`SELECT object_type FROM records WHERE record_key = $1 FOR UPDATE`, [recordKey]);
    if (!rec.rows[0]) return { status: 404 as const, error: 'no such record' };
    const err = validate(rec.rows[0].object_type, edit.changedFields ?? {}, edit.editedBy)
      ?? (await validateCustomerLink(tx, edit.changedFields));
    if (err) return { status: 400 as const, error: err };
    return { status: 200 as const, outcomes: await applyPortalFields(tx, recordKey, edit) };
  });
}

export async function readRecord(db: Db, recordKey: string) {
  if (!UUID.test(recordKey)) return null;
  const rec = await db.query(`SELECT record_key, object_type, sf_id, is_placeholder FROM records WHERE record_key = $1`, [recordKey]);
  if (!rec.rows[0]) return null;
  const fields = await db.query<{ field: string; value: string | null; cur_actor: string; cur_source: string; sf_value: string | null; sf_known: boolean }>(
    `SELECT field, value, cur_actor, cur_source, sf_value, sf_known FROM field_state WHERE record_key = $1 ORDER BY field`, [recordKey]);
  const history = await db.query(
    `SELECT field, value, actor, source, occurred_at, outcome, approx_time, replaced_by FROM field_history WHERE record_key = $1 ORDER BY occurred_at, id`, [recordKey]);
  return { ...rec.rows[0], fields: fields.rows, history: history.rows };
}
