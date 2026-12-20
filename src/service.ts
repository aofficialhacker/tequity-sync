// The Tequity side: ONE process with two roles (design section 2).
//   - webhook endpoint + portal API (HTTP)
//   - sync worker (outbox -> Salesforce, paced)
// They share nothing in memory that matters for correctness: the only thing that crosses between
// them is Postgres rows (field_state, field_history, outbox).

import { createServer } from 'node:http';
import { openDb } from './db/db.ts';
import { replayQuarantine } from './db/housekeeping.ts';
import { handleWebhook, type PayloadMode } from './inbound/webhook.ts';
import { createRecord, editRecord, readRecord } from './portal/portalApi.ts';
import { Pacer } from './outbound/pacer.ts';
import { HttpSalesforceClient } from './outbound/salesforceClient.ts';
import { SyncWorker } from './outbound/worker.ts';
import { parseJson, readBody, sendJson } from './http.ts';
import { log } from './log.ts';

const env = (k: string, d: string) => process.env[k] ?? d;
const PORT = Number(env('PORT', '4000'));
const DATA_DIR = env('DATA_DIR', './data/portal');
const SECRET = env('WEBHOOK_SECRET', 'demo-secret');

// A2: webhooks carry changed fields only. Set WEBHOOK_PAYLOAD=full if the client's webhooks send
// the whole record; unchanged fields are then compared with the baseline instead of applied.
const PAYLOAD: PayloadMode = env('WEBHOOK_PAYLOAD', 'changed') === 'full' ? 'full' : 'changed';

const db = await openDb(DATA_DIR);
const pacer = new Pacer(Number(env('SF_RATE', '80'))); // 80/s under the 100/s cap (R11)
const client = new HttpSalesforceClient(env('SF_URL', 'http://127.0.0.1:4100'), env('SF_TOKEN', 'integration-token'), pacer);
const worker = new SyncWorker(db, client, {
  concurrency: Number(env('WORKERS', '4')),
  leaseMs: Number(env('LEASE_MS', '30000')),
  maxBackoffMs: Number(env('MAX_BACKOFF_MS', '60000')),
  idleMs: Number(env('IDLE_MS', '100')),
  probeMs: Number(env('PROBE_MS', '10000')),
  feedPollMs: Number(env('FEED_POLL_MS', '30000')),
  housekeepingMs: Number(env('HOUSEKEEPING_MS', '3600000')),
});
const inbound = { received: 0, duplicates: 0, rejected: 0 };

// Webhook handling times over the last 5 minutes, for the inbound p95 (design section 11).
const inboundTimes: { t: number; ms: number }[] = [];
function noteInbound(ms: number): void {
  const now = Date.now();
  inboundTimes.push({ t: now, ms });
  while (inboundTimes.length && inboundTimes[0].t < now - 300_000) inboundTimes.shift();
}
function p95(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

/** Samples of the last 5 minutes only, filtered when read: after a quiet spell old samples must not linger. */
function recentInbound(): number[] {
  const since = Date.now() - 300_000;
  return inboundTimes.filter((x) => x.t >= since).map((x) => x.ms);
}

// A page fires only when a condition HOLDS for its window, not on one bad sample (section 11).
// The age is checked every 5 s by the service itself, not only when someone reads /metrics: two
// reads a minute apart could otherwise call one minute of trouble what was two short blips.
const AGE_ALERT_HOLD_MS = 60_000;
let ageOverSince: number | null = null;
async function checkAge(): Promise<void> {
  const r = await db.query<{ age: string | number }>(
    `SELECT COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - min(created_at)), 0) AS age
       FROM outbox WHERE status IN ('pending', 'leased')`);
  const bad = worker.healthy && Number(r.rows[0].age) > 20;
  if (!bad) ageOverSince = null;
  else ageOverSince ??= Date.now();
}
setInterval(() => void checkAge().catch(() => undefined), 5000).unref();

async function metrics() {
  const q = await db.query<Record<string, string | number | null>>(`
    SELECT
      (SELECT count(*) FROM outbox WHERE status = 'pending')     AS pending,
      (SELECT count(*) FROM outbox WHERE status = 'leased')      AS leased,
      (SELECT count(*) FROM outbox WHERE status = 'quarantined') AS quarantined,
      (SELECT COALESCE(EXTRACT(EPOCH FROM clock_timestamp() - min(created_at)), 0)
         FROM outbox WHERE status IN ('pending', 'leased'))      AS oldest_pending_age_s,
      (SELECT max(attempts) FROM outbox WHERE status IN ('pending', 'leased')) AS max_attempts,
      (SELECT count(*) FROM records WHERE is_placeholder AND created_at < clock_timestamp() - interval '1 hour') AS old_placeholders,
      (SELECT value FROM sync_state WHERE key = 'feed_replay_id') AS feed_replay_id`);
  const row = q.rows[0];
  const calls = client.counters;
  const win = client.window();
  const age = Number(row.oldest_pending_age_s);
  return {
    salesforce_healthy: worker.healthy,
    outbox: { pending: Number(row.pending), leased: Number(row.leased), quarantined: Number(row.quarantined), max_attempts: row.max_attempts === null ? 0 : Number(row.max_attempts) },
    oldest_pending_age_s: age,
    salesforce_calls: calls,
    salesforce_failure_rate_5m: win.rate,
    salesforce_calls_5m: win.calls,
    inbound,
    inbound_p95_ms_5m: p95(recentInbound()),
    worker: worker.stats,
    old_placeholders: Number(row.old_placeholders),
    feed_replay_id: row.feed_replay_id === null ? 0 : Number(row.feed_replay_id),
    // Paging rules from design section 11, each with its window:
    alerts: {
      oldest_pending_over_20s_for_1m_while_healthy: ageOverSince !== null && Date.now() - ageOverSince >= AGE_ALERT_HOLD_MS,
      backlog_over_1400: Number(row.pending) + Number(row.leased) > 1400,
      failure_rate_over_5pct_for_5m: win.calls >= 20 && win.rate > 0.05,
    },
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/metrics') return sendJson(res, 200, await metrics());

    if (req.method === 'POST' && url.pathname === '/webhooks/salesforce') {
      inbound.received++;
      const t0 = performance.now();
      const r = await handleWebhook(db, await readBody(req), req.headers['x-signature'] as string | undefined, SECRET, PAYLOAD);
      noteInbound(performance.now() - t0);
      if (r.status !== 200) {
        inbound.rejected++;
        return sendJson(res, r.status, { error: r.error });
      }
      if (r.duplicate) inbound.duplicates++;
      return sendJson(res, 200, r);
    }

    if (req.method === 'POST' && url.pathname === '/portal/records') {
      const b = parseJson(await readBody(req)) as Record<string, any>;
      const r = await createRecord(db, b.objectType, { editedBy: b.editedBy, changedFields: b.changedFields ?? {} });
      return sendJson(res, r.status, r);
    }
    const m = url.pathname.match(/^\/portal\/records\/([0-9a-f-]{36})$/i);
    if (m && req.method === 'PATCH') {
      const b = parseJson(await readBody(req)) as Record<string, any>;
      const r = await editRecord(db, m[1], { editedBy: b.editedBy, changedFields: b.changedFields ?? {} });
      return sendJson(res, r.status, r);
    }
    if (m && req.method === 'GET') {
      const r = await readRecord(db, m[1]);
      return r ? sendJson(res, 200, r) : sendJson(res, 404, { error: 'no such record' });
    }
    if (req.method === 'POST' && url.pathname === '/admin/quarantine/replay') {
      // After someone fixes the data, put parked rows back in the queue (they re-plan from current values).
      return sendJson(res, 200, await db.transaction((tx) => replayQuarantine(tx)));
    }
    if (req.method === 'GET' && url.pathname === '/admin/quarantine') {
      const r = await db.query(
        `SELECT id, record_key, status, attempts, last_error, sent_fields, updated_at FROM outbox
          WHERE status IN ('quarantined', 'retired') ORDER BY id`);
      return sendJson(res, 200, r.rows);
    }
    if (req.method === 'GET' && url.pathname === '/portal/lookup') {
      const r = await db.query<{ record_key: string }>(`SELECT record_key FROM records WHERE sf_id = $1`, [url.searchParams.get('sfId')]);
      return r.rows[0] ? sendJson(res, 200, r.rows[0]) : sendJson(res, 404, { error: 'not found' });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    log('service', `error on ${req.method} ${url.pathname}: ${(e as Error).message}`);
    // 500 tells Salesforce to redeliver the webhook later; nothing was committed.
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  log('service', `listening on ${PORT}; data in ${DATA_DIR}; Salesforce budget ${pacer.ratePerSecond}/s; webhook payload: ${PAYLOAD}`);
  worker.start();
});

async function shutdown() {
  server.close();
  await worker.stop();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
