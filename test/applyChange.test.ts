import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from '../src/db/db.ts';
import { applyChange, ensureOutbox, recordEcho, type FieldChange } from '../src/core/applyChange.ts';
import { PRIORITY } from '../src/core/order.ts';

const T0 = Date.parse('2026-11-02T11:30:00.000Z');

async function setup(): Promise<{ db: Db; key: string }> {
  const db = await openDb();
  const r = await db.query<{ record_key: string }>(
    `INSERT INTO records (object_type, sf_id) VALUES ('Contact', '0031A00000Abc') RETURNING record_key`,
  );
  return { db, key: r.rows[0].record_key };
}

function sf(key: string, field: string, value: string, atOffset: number, eventId: string, changeId = eventId): FieldChange {
  return {
    recordKey: key, field, value, actor: 'sales.user@client.example', source: 'salesforce', changeId,
    version: { at: T0 + atOffset, priority: PRIORITY.salesforce, eventKey: eventId },
  };
}
function portal(key: string, field: string, value: string, atOffset: number, id: string): FieldChange {
  return {
    recordKey: key, field, value, actor: 'finance.user@client.example', source: 'portal', changeId: id,
    version: { at: T0 + atOffset, priority: PRIORITY.portal, eventKey: id },
  };
}
async function current(db: Db, key: string, field: string) {
  const r = await db.query<{ value: string; cur_actor: string; sf_value: string | null }>(
    `SELECT value, cur_actor, sf_value FROM field_state WHERE record_key = $1 AND field = $2`, [key, field]);
  return r.rows[0];
}
async function history(db: Db, key: string, field: string) {
  const r = await db.query<{ value: string; outcome: string; actor: string }>(
    `SELECT value, outcome, actor FROM field_history WHERE record_key = $1 AND field = $2 ORDER BY occurred_at`, [key, field]);
  return r.rows;
}

test("brief's story: different fields from both sides both survive, with their authors", async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    await applyChange(tx, sf(key, 'city', 'Delhi', 0, 'evt_1'));
    await applyChange(tx, sf(key, 'phone', '+911111111111', 0, 'evt_1'));
    await applyChange(tx, portal(key, 'city', 'Noida', 5_000, 'portal:1'));
    await applyChange(tx, sf(key, 'phone', '+919876543210', 10_000, 'evt_2'));
  });
  assert.equal((await current(db, key, 'city')).value, 'Noida');
  assert.equal((await current(db, key, 'city')).cur_actor, 'finance.user@client.example');
  assert.equal((await current(db, key, 'phone')).value, '+919876543210');
  assert.deepEqual((await history(db, key, 'city')).map((h) => h.value), ['Delhi', 'Noida']);
});

test('R3: the same change twice is applied once (same eventId, or new eventId with same changeId)', async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    assert.equal(await applyChange(tx, sf(key, 'phone', 'A', 0, 'evt_1', 'chg_1')), 'applied');
    assert.equal(await applyChange(tx, sf(key, 'phone', 'A', 0, 'evt_1', 'chg_1')), 'duplicate');
    assert.equal(await applyChange(tx, sf(key, 'phone', 'A', 0, 'evt_9', 'chg_1')), 'duplicate');
  });
  assert.equal((await history(db, key, 'phone')).length, 1);
});

test('R4: an older event after a newer one is kept in history but does not become current', async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    assert.equal(await applyChange(tx, sf(key, 'phone', 'C', 9_000, 'evt_c')), 'applied');
    assert.equal(await applyChange(tx, sf(key, 'phone', 'B', 4_000, 'evt_b')), 'superseded');
  });
  assert.equal((await current(db, key, 'phone')).value, 'C');
  assert.equal((await current(db, key, 'phone')).sf_value, 'C', 'baseline never moves backwards');
  assert.deepEqual((await history(db, key, 'phone')).map((h) => [h.value, h.outcome]), [['B', 'superseded'], ['C', 'applied']]);
});

test('R9: a portal value that differs from Salesforce opens exactly one outbox row', async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    await applyChange(tx, sf(key, 'city', 'Delhi', 0, 'evt_1'));
    assert.equal(await ensureOutbox(tx, key), false, 'in sync, nothing to send');
    await applyChange(tx, portal(key, 'city', 'Noida', 1_000, 'portal:1'));
    assert.equal(await ensureOutbox(tx, key), true);
    await applyChange(tx, portal(key, 'city', 'Pune', 2_000, 'portal:2'));
    assert.equal(await ensureOutbox(tx, key), true);
  });
  const open = await db.query(`SELECT 1 FROM outbox WHERE record_key = $1 AND status IN ('pending','leased')`, [key]);
  assert.equal(open.rows.length, 1, 'two portal edits coalesce into one open row');
});

test('R7: an echo moves the baseline but keeps the portal user as author', async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    await applyChange(tx, sf(key, 'city', 'Delhi', 0, 'evt_1'));
    await applyChange(tx, portal(key, 'city', 'Noida', 1_000, 'portal:1'));
    await recordEcho(tx, { recordKey: key, field: 'city', value: 'Noida', at: T0 + 2_000, actor: 'integration@tequity.portal', changeId: 'chg_echo', eventKey: 'evt_echo' });
    assert.equal(await ensureOutbox(tx, key), false, 'after the echo both sides agree');
  });
  const c = await current(db, key, 'city');
  assert.equal(c.value, 'Noida');
  assert.equal(c.cur_actor, 'finance.user@client.example');
  assert.equal(c.sf_value, 'Noida');
});

test('R1/R9 race: a newer Salesforce edit beats a queued portal edit, and nothing is left to send', async () => {
  const { db, key } = await setup();
  await db.transaction(async (tx) => {
    await applyChange(tx, sf(key, 'city', 'Delhi', 0, 'evt_1'));
    await applyChange(tx, portal(key, 'city', 'Noida', 1_000, 'portal:1'));
    assert.equal(await ensureOutbox(tx, key), true);
    assert.equal(await applyChange(tx, sf(key, 'city', 'Mumbai', 2_000, 'evt_2')), 'applied');
    assert.equal(await ensureOutbox(tx, key), false, 'Salesforce already holds the winner');
  });
  assert.equal((await current(db, key, 'city')).value, 'Mumbai');
  assert.deepEqual((await history(db, key, 'city')).map((h) => h.outcome), ['applied', 'applied', 'applied']);
});
