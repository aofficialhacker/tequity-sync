import { randomUUID } from 'node:crypto';
import type { Db, Sql } from '../db/db.ts';
import { toMs } from '../db/db.ts';
import { applyChange, ensureOutbox, type Outcome } from '../core/applyChange.ts';
import { isObjectType, unknownFields, type ObjectType } from '../core/fields.ts';
import { PRIORITY } from '../core/order.ts';

// Outbound path, first half (design section 6): a portal save is one transaction:
// lock the record -> take the time from the Postgres clock (A5) -> applyChange per field
// (history first) -> open an outbox row if Salesforce now differs (R9) -> commit.
// After the commit the edit is safe on disk even if Salesforce is down.

export interface PortalEdit {
  editedBy: string;
  changedFields: Record<string, string | null>;
}

function validate(objectType: ObjectType, fields: Record<string, unknown>, editedBy: unknown): string | null {
  if (typeof editedBy !== 'string' || !editedBy) return 'editedBy is required (the session user)';
  const bad = unknownFields(objectType, fields);
  if (bad.length) return `unknown fields: ${bad.join(', ')}`;
  for (const [k, v] of Object.entries(fields)) if (v !== null && typeof v !== 'string') return `field ${k} must be a string or null`;
  return null;
}

async function applyPortalFields(tx: Sql, recordKey: string, edit: PortalEdit): Promise<Record<string, Outcome>> {
  // Version time comes from the database clock, after the row lock: never the browser's clock.
  const now = await tx.query<{ now: Date }>(`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`);
  const at = toMs(now.rows[0].now);
  const key = `portal:${randomUUID()}`;
  const outcomes: Record<string, Outcome> = {};
  for (const [field, value] of Object.entries(edit.changedFields)) {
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
    const r = await tx.query<{ record_key: string }>(`INSERT INTO records (object_type) VALUES ($1) RETURNING record_key`, [objectType]);
    const recordKey = r.rows[0].record_key;
    await applyPortalFields(tx, recordKey, edit);
    return { status: 201 as const, recordKey };
  });
}

export async function editRecord(db: Db, recordKey: string, edit: PortalEdit): Promise<{ status: 200; outcomes: Record<string, Outcome> } | { status: 400 | 404; error: string }> {
  return db.transaction(async (tx) => {
    // Serialise saves to the same record (A4): the later save gets the later clock and wins.
    const rec = await tx.query<{ object_type: ObjectType }>(`SELECT object_type FROM records WHERE record_key = $1 FOR UPDATE`, [recordKey]);
    if (!rec.rows[0]) return { status: 404 as const, error: 'no such record' };
    const err = validate(rec.rows[0].object_type, edit.changedFields ?? {}, edit.editedBy);
    if (err) return { status: 400 as const, error: err };
    return { status: 200 as const, outcomes: await applyPortalFields(tx, recordKey, edit) };
  });
}

export async function readRecord(db: Db, recordKey: string) {
  const rec = await db.query(`SELECT record_key, object_type, sf_id, is_placeholder FROM records WHERE record_key = $1`, [recordKey]);
  if (!rec.rows[0]) return null;
  const fields = await db.query<{ field: string; value: string | null; cur_actor: string; cur_source: string; sf_value: string | null; sf_known: boolean }>(
    `SELECT field, value, cur_actor, cur_source, sf_value, sf_known FROM field_state WHERE record_key = $1 ORDER BY field`, [recordKey]);
  const history = await db.query(
    `SELECT field, value, actor, source, occurred_at, outcome, approx_time FROM field_history WHERE record_key = $1 ORDER BY occurred_at, id`, [recordKey]);
  return { ...rec.rows[0], fields: fields.rows, history: history.rows };
}
