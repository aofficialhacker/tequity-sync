import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/db.ts';
import { applyChange } from '../src/core/applyChange.ts';
import { PRIORITY } from '../src/core/order.ts';
import { applySnapshot, snapshotDecision } from '../src/core/threeWay.ts';

test('snapshotDecision compares with the baseline, not with the current value', () => {
  assert.equal(snapshotDecision({ sf_known: true, sf_value: 'Delhi' }, 'Delhi'), 'unchanged');
  assert.equal(snapshotDecision({ sf_known: true, sf_value: 'Delhi' }, 'Pune'), 'changed');
  assert.equal(snapshotDecision(undefined, 'Pune'), 'changed');
  assert.equal(snapshotDecision({ sf_known: false, sf_value: null }, null), 'unchanged');
});

test('R8: a stale snapshot does not overwrite a newer portal edit Salesforce has not received', async () => {
  // Salesforce holds Delhi. During an outage finance sets Noida (10:00); sales changes only the
  // phone (11:00). The snapshot says city=Delhi, modified 11:00. Plain last-writer-wins would
  // put Delhi back. The three-way compare sees city == baseline -> untouched.
  const db = await openDb();
  const key = (await db.query<{ record_key: string }>(
    `INSERT INTO records (object_type, sf_id) VALUES ('Contact', '003X') RETURNING record_key`)).rows[0].record_key;
  const t = (h: number) => Date.parse(`2026-11-02T${String(h).padStart(2, '0')}:00:00.000Z`);
  await db.transaction(async (tx) => {
    for (const [field, value] of [['city', 'Delhi'], ['phone', '111']] as const) {
      await applyChange(tx, { recordKey: key, field, value, actor: 'sales', source: 'salesforce', changeId: 'c0',
        version: { at: t(9), priority: PRIORITY.salesforce, eventKey: 'e0' } });
    }
    await applyChange(tx, { recordKey: key, field: 'city', value: 'Noida', actor: 'finance', source: 'portal', changeId: 'p1',
      version: { at: t(10), priority: PRIORITY.portal, eventKey: 'p1' } });
    const res = await applySnapshot(tx, key, {
      sfId: '003X', fields: { city: 'Delhi', phone: '222' }, lastModifiedDate: new Date(t(11)).toISOString(),
    });
    assert.equal(res.city, 'unchanged');
    assert.equal(res.phone, 'applied');
  });
  const rows = (await db.query<{ field: string; value: string }>(
    `SELECT field, value FROM field_state WHERE record_key = $1 ORDER BY field`, [key])).rows;
  assert.deepEqual(rows, [{ field: 'city', value: 'Noida' }, { field: 'phone', value: '222' }]);
  const approx = (await db.query<{ approx_time: boolean }>(
    `SELECT approx_time FROM field_history WHERE record_key = $1 AND field = 'phone' AND value = '222'`, [key])).rows[0];
  assert.equal(approx.approx_time, true, 'snapshot times are flagged as upper bounds');
});
