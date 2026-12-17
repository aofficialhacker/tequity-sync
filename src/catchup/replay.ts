import type { Db } from '../db/db.ts';
import { applySalesforceEvent } from '../inbound/webhook.ts';
import type { SalesforceClient } from '../outbound/salesforceClient.ts';
import { log } from '../log.ts';

// Outage recovery, step 1 (design section 10): read the change feed from the stored checkpoint.
// Every event goes through the same inbound rules, so anything a webhook already delivered is a
// no-op (R3 on changeId). The checkpoint is committed in the SAME transaction as the page, so a
// crash mid-replay resumes from the last committed page and never skips one.

export const PAGE_SIZE = 1000;

export async function readCheckpoint(db: Db): Promise<number> {
  const r = await db.query<{ value: string }>(`SELECT value FROM sync_state WHERE key = 'feed_replay_id'`);
  return r.rows[0] ? Number(r.rows[0].value) : 0;
}

export type ReplayResult = { ok: true; pages: number; events: number } | { ok: false; error: string };

export async function replayFeed(db: Db, client: SalesforceClient): Promise<ReplayResult> {
  let pages = 0;
  let events = 0;
  for (;;) {
    const after = await readCheckpoint(db);
    const res = await client.changes(after, PAGE_SIZE);
    if (res.kind !== 'ok') return { ok: false, error: res.kind === 'throttled' ? 'throttled' : 'error' in res ? res.error : res.kind };
    const page = res.value.events;
    if (page.length === 0) break;
    await db.transaction(async (tx) => {
      for (const ev of page) await applySalesforceEvent(tx, { ...ev, changeId: ev.changeId ?? ev.eventId });
      await tx.query(
        `INSERT INTO sync_state (key, value) VALUES ('feed_replay_id', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [String(page[page.length - 1].replayId)],
      );
    });
    pages++;
    events += page.length;
    if (page.length < PAGE_SIZE) break;
  }
  if (events) log('replay', `applied ${events} feed events in ${pages} page(s)`);
  return { ok: true, pages, events };
}
