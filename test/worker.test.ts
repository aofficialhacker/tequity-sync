// The worker against a stand-in Salesforce client: the "Salesforce changed nothing" safety net
// (review round 4, #10). Each test runs the real SyncWorker loop on an in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from '../src/db/db.ts';
import { applySalesforceEvent } from '../src/inbound/webhook.ts';
import { editRecord } from '../src/portal/portalApi.ts';
import { SyncWorker } from '../src/outbound/worker.ts';
import type { CallResult, SalesforceClient, SendGuard, WriteOk } from '../src/outbound/salesforceClient.ts';
import type { Snapshot } from '../src/core/threeWay.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stand-in Salesforce: an empty change feed, and updates answered by `onUpdate`. */
class StubSalesforce implements SalesforceClient {
  updates = 0;
  constructor(private readonly onUpdate: () => Promise<CallResult<WriteOk>>) {}
  async upsertByPortalId(): Promise<CallResult<WriteOk>> {
    return { kind: 'rejected', error: 'not used' };
  }
  async update(_t: string, _id: string, _f: Record<string, string | null>, _since: Date | null, guard?: SendGuard): Promise<CallResult<WriteOk>> {
    if (guard && !(await guard())) return { kind: 'stale' };
    this.updates++;
    return this.onUpdate();
  }
  async get(): Promise<CallResult<Snapshot>> {
    return { kind: 'retryable', error: 'not used' };
  }
  async changes() {
    return { kind: 'ok' as const, value: { events: [], latestReplayId: 0 } };
  }
}

const M = Date.now() - 60_000; // the record's last known Salesforce change

async function setup(): Promise<{ db: Db; key: string }> {
  const db = await openDb();
  const r = await db.transaction((tx) => applySalesforceEvent(tx, {
    eventId: 'e1', changeId: 'c1', recordId: '003N', objectType: 'Contact', changeType: 'create',
    occurredAt: new Date(M).toISOString(), changedBy: 'sales.user', changedFields: { city: 'Delhi' },
  }));
  return { db, key: r.recordKey };
}

async function runWorker(db: Db, client: SalesforceClient): Promise<void> {
  const worker = new SyncWorker(db, client, { concurrency: 1, leaseMs: 5000, maxBackoffMs: 500, idleMs: 10, probeMs: 20, feedPollMs: 0, housekeepingMs: 0 });
  worker.start();
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    const open = await db.query(`SELECT 1 FROM outbox WHERE status IN ('pending', 'leased')`);
    if (open.rows.length === 0) break;
    await sleep(20);
  }
  await sleep(300); // a re-send loop would show itself here
  await worker.stop();
}

const baseline = async (db: Db, key: string) =>
  (await db.query<{ value: string; sf_value: string }>(`SELECT value, sf_value FROM field_state WHERE record_key = $1 AND field = 'city'`, [key])).rows[0];

test('no-op write: Salesforce answers with the old modified time -> the sent value becomes the baseline, sent once', async () => {
  const { db, key } = await setup();
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { city: 'Pune' } });
  // Salesforce already holds Pune (in a spelling it treats as equal): nothing changes, old time comes back
  const client = new StubSalesforce(async () => ({ kind: 'ok', value: { id: '003N', created: false, lastModifiedDate: new Date(M).toISOString() } }));
  await runWorker(db, client);
  assert.equal(client.updates, 1, 'sent exactly once, no re-send loop');
  assert.deepEqual(await baseline(db, key), { value: 'Pune', sf_value: 'Pune' });
  assert.equal((await db.query(`SELECT 1 FROM outbox WHERE status IN ('pending', 'leased')`)).rows.length, 0);
});

test('no-op answer, but a NEWER Salesforce change arrived meanwhile -> the net does not hide it', async () => {
  const { db, key } = await setup();
  await editRecord(db, key, { editedBy: 'finance.user', changedFields: { city: 'Pune' } });
  const client = new StubSalesforce(async () => {
    // while our answer is on its way, a sales user sets Chennai and its webhook is processed
    await db.transaction((tx) => applySalesforceEvent(tx, {
      eventId: 'e2', changeId: 'c2', recordId: '003N', objectType: 'Contact', changeType: 'update',
      occurredAt: new Date(Date.now() + 1000).toISOString(), changedBy: 'sales.user', changedFields: { city: 'Chennai' },
    }));
    return { kind: 'ok', value: { id: '003N', created: false, lastModifiedDate: new Date(M).toISOString() } };
  });
  await runWorker(db, client);
  assert.deepEqual(await baseline(db, key), { value: 'Chennai', sf_value: 'Chennai' }, 'both sides agree on the newer Salesforce value');
  assert.equal(client.updates, 1, 'nothing further to send');
});
