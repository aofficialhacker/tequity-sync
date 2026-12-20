// Regression tests for the code review findings (one test per finding where the rule is
// testable without the network). Each test describes the failure it reproduces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from '../src/db/db.ts';
import { applyChange, pendingDiff, provisionalBaseline } from '../src/core/applyChange.ts';
import { INTEGRATION_USER } from '../src/core/fields.ts';
import { PRIORITY } from '../src/core/order.ts';
import { applySnapshot } from '../src/core/threeWay.ts';
import { applySalesforceEvent, handleWebhook } from '../src/inbound/webhook.ts';
import { sign } from '../src/inbound/signature.ts';
import { createRecord, editRecord } from '../src/portal/portalApi.ts';
import { parseRetryAfter } from '../src/outbound/salesforceClient.ts';
import { replayQuarantine } from '../src/db/housekeeping.ts';

async function contact(db: Db, sfId = '003T0000001'): Promise<string> {
  return (await db.query<{ record_key: string }>(
    `INSERT INTO records (object_type, sf_id) VALUES ('Contact', $1) RETURNING record_key`, [sfId])).rows[0].record_key;
}
async function state(db: Db, key: string, field: string) {
  return (await db.query<{ value: string; cur_actor: string; sf_value: string; sf_provisional: boolean }>(
    `SELECT value, cur_actor, sf_value, sf_provisional FROM field_state WHERE record_key = $1 AND field = $2`, [key, field])).rows[0];
}
const sfChange = (key: string, field: string, value: string, at: number, id: string, actor = 'sales.user') => ({
  recordKey: key, field, value, actor, source: 'salesforce' as const, changeId: id,
  version: { at, priority: PRIORITY.salesforce, eventKey: id },
});
const portalChange = (key: string, field: string, value: string, at: number, id: string) => ({
  recordKey: key, field, value, actor: 'finance.user', source: 'portal' as const, changeId: id,
  version: { at, priority: PRIORITY.portal, eventKey: id },
});

test('finding 1: automation in the same save corrects a provisional baseline at the SAME time (no endless re-send)', async () => {
  const db = await openDb();
  const key = await contact(db);
  const t0 = Date.now() - 10_000;
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'city', 'Delhi', t0, 'chg_1'));
    await applyChange(tx, sfChange(key, 'owner', 'sales.user', t0, 'chg_1'));
    await applyChange(tx, portalChange(key, 'city', 'Noida', t0 + 1000, 'portal:1'));
    await applyChange(tx, portalChange(key, 'owner', 'alice', t0 + 1000, 'portal:1'));
    // The worker sends city + owner; Salesforce saves, automation re-routes the owner.
    for (const [f, v] of [['city', 'Noida'], ['owner', 'alice']]) {
      await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id, status) VALUES ($1, $2, $3, 'a1', 'sent')`, [key, f, v]);
    }
  });
  const tW = Date.now();
  // The HTTP response arrives first: provisional baseline = what we asked for.
  await db.transaction(async (tx) => {
    await provisionalBaseline(tx, key, 'city', 'Noida', new Date(tW));
    await provisionalBaseline(tx, key, 'owner', 'alice', new Date(tW));
  });
  // Then the webhook, same timestamp, says what Salesforce really stored.
  const r = await db.transaction((tx) => applySalesforceEvent(tx, {
    eventId: 'evt_2', changeId: 'chg_2', recordId: '003T0000001', objectType: 'Contact', changeType: 'update',
    occurredAt: new Date(tW).toISOString(), changedBy: INTEGRATION_USER, changedFields: { city: 'Noida', owner: 'auto.router' },
  }));
  assert.equal(r.outcomes.city, 'echo');
  assert.equal(r.outcomes.owner, 'applied');
  assert.equal((await state(db, key, 'owner')).sf_value, 'auto.router', 'the real event replaced the provisional value');
  assert.equal((await state(db, key, 'owner')).sf_provisional, false);
  assert.deepEqual(await db.transaction((tx) => pendingDiff(tx, key)), [], 'nothing left to send: no loop');
  // Reverse order (webhook before the response): the late response must not undo the real event.
  await db.transaction((tx) => provisionalBaseline(tx, key, 'owner', 'alice', new Date(tW)));
  assert.equal((await state(db, key, 'owner')).sf_value, 'auto.router');
});

test('finding 5: only values actually sent, close to the event time, count as echoes', async () => {
  const db = await openDb();
  const key = await contact(db);
  const t0 = Date.now() - 60_000;
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'owner', 'sales.user', t0, 'chg_1'));
    // planned but never sent (e.g. the guard refused it after a long 429 pause)
    await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id) VALUES ($1, 'owner', 'bob', 'a1')`, [key]);
    // sent, but long before the event below
    await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id, status, sent_at)
                    VALUES ($1, 'owner', 'carol', 'a2', 'sent', clock_timestamp() - interval '1 hour')`, [key]);
  });
  const ev = (value: string, id: string) => db.transaction((tx) => applySalesforceEvent(tx, {
    eventId: id, changeId: id, recordId: '003T0000001', objectType: 'Contact', changeType: 'update',
    occurredAt: new Date().toISOString(), changedBy: INTEGRATION_USER, changedFields: { owner: value },
  }));
  assert.equal((await ev('bob', 'chg_2')).outcomes.owner, 'applied', 'a planned value never left: not an echo');
  assert.equal((await ev('carol', 'chg_3')).outcomes.owner, 'applied', 'automation restoring an old sent value is a real change');
  assert.equal((await state(db, key, 'owner')).value, 'carol');
});

test('finding 6: two portal saves get increasing keys; at the same millisecond the later save wins', async () => {
  const db = await openDb();
  const key = (await createRecord(db, 'Customer', { editedBy: 'a', changedFields: { name: 'One' } }) as { recordKey: string }).recordKey;
  await editRecord(db, key, { editedBy: 'b', changedFields: { name: 'Two' } });
  const keys = (await db.query<{ event_key: string }>(
    `SELECT event_key FROM field_history WHERE record_key = $1 ORDER BY id`, [key])).rows.map((r) => r.event_key);
  assert.equal(keys.length, 2);
  assert.ok(keys[0] < keys[1], `keys must sort in save order: ${keys.join(' < ')}`);
  // Same millisecond, delivered in reverse: the higher sequence still wins.
  const at = Date.now();
  const k2 = await contact(db, '003T0000009');
  await db.transaction(async (tx) => {
    await applyChange(tx, portalChange(k2, 'city', 'Later', at, 'portal:0000000000000000010'));
    await applyChange(tx, portalChange(k2, 'city', 'Earlier', at, 'portal:0000000000000000009'));
  });
  assert.equal((await state(db, k2, 'city')).value, 'Later');
});

test('finding 7: the real event later explains a snapshot: true time and author, snapshot marked replaced', async () => {
  const db = await openDb();
  const key = await contact(db, '003X');
  const t = (h: number, m = 0) => Date.parse(`2026-11-02T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`);
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'phone', '111', t(9), 'chg_0'));
    // 412 + feed lagging -> snapshot: phone 222, record modified 11:00 by the LAST editor (not bob)
    await applySnapshot(tx, key, { sfId: '003X', fields: { phone: '222' }, lastModifiedDate: new Date(t(11)).toISOString(), lastModifiedBy: 'zoe' });
    // the feed catches up: bob set the phone at 10:30
    assert.equal(await applyChange(tx, sfChange(key, 'phone', '222', t(10, 30), 'chg_7', 'bob')), 'applied');
  });
  assert.equal((await state(db, key, 'phone')).cur_actor, 'bob');
  const snap = (await db.query<{ replaced_by: string }>(
    `SELECT replaced_by FROM field_history WHERE record_key = $1 AND approx_time`, [key])).rows[0];
  assert.equal(snap.replaced_by, 'chg_7');
});

test('finding 8: Retry-After as seconds or HTTP-date, never NaN', () => {
  const now = Date.parse('2026-12-20T10:00:00.000Z');
  assert.equal(parseRetryAfter('2', now), 2000);
  assert.equal(parseRetryAfter('Sun, 20 Dec 2026 10:00:05 GMT', now), 5000);
  assert.equal(parseRetryAfter('soon', now), 1000);
  assert.equal(parseRetryAfter(null, now), 1000);
  assert.equal(parseRetryAfter('86400', now), 300_000, 'clamped to 5 minutes');
  assert.equal(parseRetryAfter('Sun, 20 Dec 2026 09:00:00 GMT', now), 1000, 'a date in the past waits the minimum');
});

test('finding 9: quarantine replay merges per record instead of failing on the unique index', async () => {
  const db = await openDb();
  const a = await contact(db, '003A');
  const b = await contact(db, '003B');
  await db.query(`INSERT INTO outbox (record_key, status) VALUES ($1, 'quarantined'), ($1, 'pending')`, [a]);
  await db.query(`INSERT INTO outbox (record_key, status) VALUES ($1, 'quarantined'), ($1, 'quarantined')`, [b]);
  const r = await db.transaction((tx) => replayQuarantine(tx));
  assert.deepEqual(r, { requeued: 1, retired: 2 });
  const rows = (await db.query<{ record_key: string; status: string }>(`SELECT record_key, status FROM outbox ORDER BY id`)).rows;
  assert.deepEqual(rows.map((x) => x.status), ['retired', 'pending', 'retired', 'pending']);
});

test('finding 10: saves are validated: empty create, malformed / unknown / wrong-type customer link', async () => {
  const db = await openDb();
  const edit = (changedFields: Record<string, string | null>) => ({ editedBy: 'cs.user', changedFields });
  assert.equal((await createRecord(db, 'Customer', edit({}))).status, 400);
  assert.equal((await createRecord(db, 'Contact', edit({ customerId: 'not-a-uuid' }))).status, 400);
  assert.equal((await createRecord(db, 'Contact', edit({ customerId: '00000000-0000-4000-8000-000000000000' }))).status, 400);
  const c = await contact(db);
  assert.equal((await createRecord(db, 'Contact', edit({ customerId: c }))).status, 400, 'a contact is not a customer');
  const cust = await createRecord(db, 'Customer', edit({ name: 'Acme' })) as { recordKey: string };
  assert.equal((await createRecord(db, 'Contact', edit({ fullName: 'A', customerId: cust.recordKey }))).status, 201);
  assert.equal((await editRecord(db, 'garbage', edit({ city: 'X' }))).status, 404);
});

test('finding 14: full-record webhooks: unchanged fields are not edits, and late older events still lose', async () => {
  const db = await openDb();
  const secret = 's';
  const t = (m: number) => new Date(Date.parse('2026-11-02T09:00:00.000Z') + m * 60_000).toISOString();
  let n = 0;
  const hook = (changeType: 'create' | 'update', at: string, fields: Record<string, string>) => {
    n++;
    const body = Buffer.from(JSON.stringify({ eventId: `e${n}`, changeId: `c${n}`, recordId: '003F', objectType: 'Contact', changeType, occurredAt: at, changedBy: 'sales.user', changedFields: fields }));
    return handleWebhook(db, body, sign(body, secret), secret, 'full');
  };
  const created = await hook('create', t(0), { city: 'Delhi', phone: '111' });
  assert.equal(created.status, 200);
  const key = (created as { recordKey: string }).recordKey;
  // finance moves the city while Salesforce only changes the phone; the full payload repeats city=Delhi
  await db.transaction((tx) => applyChange(tx, portalChange(key, 'city', 'Noida', Date.parse(t(1)), 'portal:1')));
  const r = await hook('update', t(2), { city: 'Delhi', phone: '222' }) as { outcomes: Record<string, string> };
  assert.equal(r.outcomes.city, 'unchanged');
  assert.equal(r.outcomes.phone, 'applied');
  assert.equal((await state(db, key, 'city')).value, 'Noida', 'the portal edit survives');
  // Salesforce: 09:02 222 -> 09:05 444 -> 09:06 222; the 09:06 event arrives BEFORE the 09:05 one.
  const e6 = await hook('update', t(6), { city: 'Delhi', phone: '222' }) as { outcomes: Record<string, string> };
  assert.equal(e6.outcomes.phone, 'unchanged');
  const e5 = await hook('update', t(5), { city: 'Delhi', phone: '444' }) as { outcomes: Record<string, string> };
  assert.equal(e5.outcomes.phone, 'superseded', 'older than what we already saw');
  assert.equal((await state(db, key, 'phone')).value, '222');
});
