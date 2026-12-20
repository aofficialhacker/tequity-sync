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

const at = (h: number, m = 0) => Date.parse(`2026-11-02T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`);

test('finding 7: the real event later names the author of a snapshot value; the snapshot row points to it', async () => {
  const db = await openDb();
  const key = await contact(db, '003X');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'phone', '111', at(9), 'chg_0'));
    // 412 + feed lagging -> snapshot: phone 222, record modified 11:00 by the LAST editor (not bob)
    await applySnapshot(tx, key, { sfId: '003X', fields: { phone: '222' }, lastModifiedDate: new Date(at(11)).toISOString(), lastModifiedBy: 'zoe' });
    // the feed catches up: bob set the phone at 10:30. It is older than the snapshot time, so it stays superseded.
    assert.equal(await applyChange(tx, sfChange(key, 'phone', '222', at(10, 30), 'chg_7', 'bob')), 'superseded');
  });
  assert.equal((await state(db, key, 'phone')).cur_actor, 'bob');
  const snap = (await db.query<{ replaced_by: string }>(
    `SELECT replaced_by FROM field_history WHERE record_key = $1 AND approx_time`, [key])).rows[0];
  assert.equal(snap.replaced_by, 'chg_7');
});

test('round 2 #5: A->B->C->B with a snapshot of B: late events never put C back, nothing is sent', async () => {
  const db = await openDb();
  const key = await contact(db, '003Y');
  const step = async (label: string) => {
    // checked after EVERY event: C may never be current, not even for a moment (review round 3, #14)
    assert.equal((await state(db, key, 'city')).value, 'B', `after ${label}`);
    assert.deepEqual(await db.transaction((tx) => pendingDiff(tx, key)), [], `nothing to send after ${label}`);
  };
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'city', 'A', at(9), 'chg_1'));
    await applySnapshot(tx, key, { sfId: '003Y', fields: { city: 'B' }, lastModifiedDate: new Date(at(12)).toISOString() });
  });
  await step('the snapshot');
  // the real events arrive late, the first B before C
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'city', 'B', at(10), 'chg_2', 'u1')));
  await step('the first B');
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'city', 'C', at(11), 'chg_3', 'u2')));
  await step('C');
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'city', 'B', at(11, 30), 'chg_4', 'u3')));
  const s = await state(db, key, 'city');
  assert.equal(s.value, 'B');
  assert.equal(s.cur_actor, 'u3', 'the latest matching real event is named as the author');
  assert.deepEqual(await db.transaction((tx) => pendingDiff(tx, key)), [], 'nothing to send back to Salesforce');
});

test('round 2 #1 (decision 20 Dec): unknown order between a snapshot value and a pending portal edit -> portal edit wins', async () => {
  const db = await openDb();
  const key = await contact(db, '003Z');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'city', 'Delhi', at(9), 'chg_1'));
    await applyChange(tx, portalChange(key, 'city', 'Noida', at(10, 30), 'portal:0000000000000000001'));
    // Salesforce really set Pune at 10:00 (its webhook was lost); the snapshot only says "Pune, by 11:00"
    const r = await applySnapshot(tx, key, { sfId: '003Z', fields: { city: 'Pune' }, lastModifiedDate: new Date(at(11)).toISOString() });
    assert.equal(r.city, 'superseded');
    // the real event arrives later with its true time: older than Noida, it loses
    assert.equal(await applyChange(tx, sfChange(key, 'city', 'Pune', at(10), 'chg_2')), 'superseded');
  });
  const s = await state(db, key, 'city');
  assert.equal(s.value, 'Noida');
  assert.equal(s.sf_value, 'Pune', 'the baseline says what Salesforce holds');
  assert.deepEqual(await db.transaction((tx) => pendingDiff(tx, key)), [{ field: 'city', value: 'Noida' }], 'Noida will be sent');
  const flagged = (await db.query<{ unknown_order: boolean }>(
    `SELECT unknown_order FROM field_history WHERE record_key = $1 AND approx_time`, [key])).rows[0];
  assert.equal(flagged.unknown_order, true, 'the conflict is logged');
  // ...and if Salesforce's change was really LATER than the portal edit, the real event wins when it arrives.
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'city', 'Indore', at(10, 45), 'chg_3')));
  assert.equal((await state(db, key, 'city')).value, 'Indore');
});

test('round 2 #9: a parked (rejected) value is not queued again by other Salesforce news; a correction is', async () => {
  const db = await openDb();
  const key = await contact(db, '003Q');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'email', 'a@x.example', at(9), 'chg_1'));
    // a hand-made key that cannot collide with the real sequence (portal:000...1 would, and the later
    // real save would then count as a duplicate of this one)
    await applyChange(tx, portalChange(key, 'email', 'bad', at(10), 'portal:test-1'));
    await tx.query(`INSERT INTO outbox (record_key, status, attempt_id) VALUES ($1, 'quarantined', 'att1')`, [key]);
    await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id, status) VALUES ($1, 'email', 'bad', 'att1', 'failed')`, [key]);
  });
  const open = async () => (await db.query(`SELECT 1 FROM outbox WHERE record_key = $1 AND status IN ('pending', 'leased')`, [key])).rows.length;
  // a sales user changes the phone: the webhook path ends with ensureOutbox
  await db.transaction((tx) => applySalesforceEvent(tx, {
    eventId: 'e2', changeId: 'chg_2', recordId: '003Q', objectType: 'Contact', changeType: 'update',
    occurredAt: new Date(at(11)).toISOString(), changedBy: 'sales.user', changedFields: { phone: '999' },
  }));
  assert.equal(await open(), 0, 'the rejected email must not be retried');
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { email: 'good@x.example' } });
  assert.equal(await open(), 1, 'a correction is queued');
});

test('round 2 #3: a full-record webhook does not invent an edit that beats a newer portal edit', async () => {
  const db = await openDb();
  const secret = 's';
  let n = 0;
  const hook = (changeType: 'create' | 'update', when: number, fields: Record<string, string>, by = 'sales.user') => {
    n++;
    const body = Buffer.from(JSON.stringify({ eventId: `e${n}`, changeId: `c${n}`, recordId: '003W', objectType: 'Contact', changeType, occurredAt: new Date(when).toISOString(), changedBy: by, changedFields: fields }));
    return handleWebhook(db, body, sign(body, secret), secret, 'full');
  };
  const key = ((await hook('create', at(9), { city: 'Delhi', phone: '111' })) as { recordKey: string }).recordKey;
  // Salesforce set Pune at 10:00, but that webhook is delayed; finance sets Noida at 10:30.
  await db.transaction((tx) => applyChange(tx, portalChange(key, 'city', 'Noida', at(10, 30), 'portal:0000000000000000001')));
  // 11:00: bob changes the phone; the full payload also carries city=Pune.
  const r = await hook('update', at(11), { city: 'Pune', phone: '222' }, 'bob') as { outcomes: Record<string, string> };
  assert.equal(r.outcomes.city, 'superseded', 'unknown order: the portal edit stays (decision 20 Dec)');
  assert.equal((await state(db, key, 'city')).value, 'Noida');
  const city = (await db.query<{ actor: string; unknown_order: boolean }>(
    `SELECT actor, unknown_order FROM field_history WHERE record_key = $1 AND field = 'city' AND value = 'Pune'`, [key])).rows[0];
  assert.equal(city.unknown_order, true, 'logged as an unknown-order conflict, not as an 11:00 edit by bob');
});

test('round 3 #2: a delayed full-record webhook older than what Salesforce is known to hold changes nothing', async () => {
  const db = await openDb();
  const secret = 's';
  let n = 0;
  const hook = (changeType: 'create' | 'update', when: number, fields: Record<string, string>) => {
    n++;
    const body = Buffer.from(JSON.stringify({ eventId: `e${n}`, changeId: `c${n}`, recordId: '003V', objectType: 'Contact', changeType, occurredAt: new Date(when).toISOString(), changedBy: 'sales.user', changedFields: fields }));
    return handleWebhook(db, body, sign(body, secret), secret, 'full');
  };
  const key = ((await hook('create', at(9), { city: 'A', phone: '111' })) as { recordKey: string }).recordKey;
  // finance sets B at 10:00; it reaches Salesforce at 12:00 (our write; baseline B as of 12:00)
  await db.transaction(async (tx) => {
    await applyChange(tx, portalChange(key, 'city', 'B', at(10), 'portal:test-1'));
    await provisionalBaseline(tx, key, 'city', 'B', new Date(at(12)));
  });
  // a delayed 11:00 full-record webhook (phone change) still carries city A
  const r = await hook('update', at(11), { city: 'A', phone: '222' }) as { outcomes: Record<string, string> };
  assert.equal(r.outcomes.city, 'superseded');
  assert.equal((await state(db, key, 'city')).value, 'B', 'the delivered portal edit stays');
  assert.deepEqual(await db.transaction((tx) => pendingDiff(tx, key)), [], 'nothing is sent back to Salesforce');
});

test('round 3 #3: a parked SET of values does not hold back a subset of it', async () => {
  const db = await openDb();
  const key = await contact(db, '003P');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'email', 'a@x.example', at(9), 'chg_1'));
    await applyChange(tx, sfChange(key, 'city', 'Delhi', at(9), 'chg_1'));
    await applyChange(tx, portalChange(key, 'email', 'bad', at(10), 'portal:test-1'));
    await applyChange(tx, portalChange(key, 'city', 'Pune', at(10), 'portal:test-1'));
    await tx.query(`INSERT INTO outbox (record_key, status, attempt_id) VALUES ($1, 'quarantined', 'att1')`, [key]);
    await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id, status)
                    VALUES ($1, 'email', 'bad', 'att1', 'failed'), ($1, 'city', 'Pune', 'att1', 'failed')`, [key]);
  });
  // finance puts the email back to what Salesforce has; only the (valid) city still differs
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { email: 'a@x.example' } });
  const open = (await db.query(`SELECT 1 FROM outbox WHERE record_key = $1 AND status IN ('pending', 'leased')`, [key])).rows.length;
  assert.equal(open, 1, 'the city must be queued');
});

test('round 3 #13: a full-record repeat of a snapshot value keeps the link, so the real author is still named', async () => {
  const db = await openDb();
  const key = await contact(db, '003S');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'phone', '111', at(9), 'chg_0'));
    await applySnapshot(tx, key, { sfId: '003S', fields: { phone: '222' }, lastModifiedDate: new Date(at(11)).toISOString(), lastModifiedBy: 'zoe' });
  });
  // a full-record webhook at 11:30 repeats phone 222 (unchanged): it re-dates the value under its own key
  const body = Buffer.from(JSON.stringify({ eventId: 'e9', changeId: 'c9', recordId: '003S', objectType: 'Contact', changeType: 'update', occurredAt: new Date(at(11, 30)).toISOString(), changedBy: 'amy', changedFields: { phone: '222' } }));
  const r = await handleWebhook(db, body, sign(body, 's'), 's', 'full') as { outcomes: Record<string, string> };
  assert.equal(r.outcomes.phone, 'unchanged');
  // the real event: bob set 222 at 10:30
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'phone', '222', at(10, 30), 'chg_7', 'bob')));
  assert.equal((await state(db, key, 'phone')).cur_actor, 'bob');
});

test('round 4 #3: once both sides agree again, an old rejection no longer blocks the same value later', async () => {
  const db = await openDb();
  const key = await contact(db, '003R');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'email', 'a@x.example', at(9), 'chg_1'));
    await applyChange(tx, portalChange(key, 'email', 'b@x.example', at(10), 'portal:test-1'));
    await tx.query(`INSERT INTO outbox (record_key, status, attempt_id) VALUES ($1, 'quarantined', 'att1')`, [key]);
    await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id, status) VALUES ($1, 'email', 'b@x.example', 'att1', 'failed')`, [key]);
  });
  // finance restores A: both sides agree, nothing to send
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { email: 'a@x.example' } });
  // later, after the rule was lifted, finance enters B again: a fresh edit, it must go
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { email: 'b@x.example' } });
  const open = (await db.query(`SELECT 1 FROM outbox WHERE record_key = $1 AND status IN ('pending', 'leased')`, [key])).rows.length;
  assert.equal(open, 1, 'B is queued');
});

test('round 4 #4: an event AFTER the snapshot that repeats its value does not become the snapshot\'s author', async () => {
  const db = await openDb();
  const key = await contact(db, '003T');
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'city', 'A', at(9), 'chg_0'));
    await applySnapshot(tx, key, { sfId: '003T', fields: { city: 'B' }, lastModifiedDate: new Date(at(11)).toISOString(), lastModifiedBy: 'zoe' });
  });
  // 11:30 full-record webhook repeats B (re-dates the value, keeps the snapshot link)
  const body = Buffer.from(JSON.stringify({ eventId: 'e9', changeId: 'c9', recordId: '003T', objectType: 'Contact', changeType: 'update', occurredAt: new Date(at(11, 30)).toISOString(), changedBy: 'amy', changedFields: { city: 'B' } }));
  await handleWebhook(db, body, sign(body, 's'), 's', 'full');
  // the feed catches up: C at 11:10, B again at 11:20 (after the 11:00 snapshot)
  await db.transaction(async (tx) => {
    await applyChange(tx, sfChange(key, 'city', 'C', at(11, 10), 'chg_8', 'cat'));
    await applyChange(tx, sfChange(key, 'city', 'B', at(11, 20), 'chg_9', 'dan'));
  });
  const snapRow = async () => (await db.query<{ replaced_by: string | null }>(
    `SELECT replaced_by FROM field_history WHERE record_key = $1 AND approx_time`, [key])).rows[0].replaced_by;
  assert.equal(await snapRow(), null, 'dan (11:20) cannot be the author of what the 11:00 snapshot saw');
  // the event that really explains the snapshot: bob set B at 10:30
  await db.transaction((tx) => applyChange(tx, sfChange(key, 'city', 'B', at(10, 30), 'chg_7', 'bob')));
  assert.equal(await snapRow(), 'chg_7');
  assert.equal((await state(db, key, 'city')).value, 'B');
});

test('round 2 #4: a customer link typed in capitals is stored in canonical form', async () => {
  const db = await openDb();
  const cust = await createRecord(db, 'Customer', { editedBy: 'a', changedFields: { name: 'Acme' } }) as { recordKey: string };
  const c = await createRecord(db, 'Contact', { editedBy: 'a', changedFields: { fullName: 'A', customerId: cust.recordKey.toUpperCase() } }) as { recordKey: string };
  assert.equal((await state(db, c.recordKey, 'customerId')).value, cust.recordKey);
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
