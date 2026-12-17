import { randomUUID } from 'node:crypto';
import type { Db, Sql } from '../db/db.ts';
import { ensureOutbox } from '../core/applyChange.ts';
import type { ObjectType } from '../core/fields.ts';
import { applySnapshot } from '../core/threeWay.ts';
import { recordForSfId } from '../inbound/webhook.ts';
import { replayFeed, type ReplayResult } from '../catchup/replay.ts';
import { log } from '../log.ts';
import type { CallResult, SalesforceClient, WriteOk } from './salesforceClient.ts';

// Outbound path, second half (design section 6), rules R7, R9, R10.
//
// The outbox row says "this record needs a Salesforce write", never "send this value".
// At send time the worker plans from field_state: every field whose CURRENT value differs from
// what Salesforce holds. A portal edit that a newer Salesforce edit beat is therefore never sent
// (convergence, R9), and several portal edits leave as one call (coalescing).
//
// State machine (R10): pending -> leased(lease_until, attempt_id) -> acked | quarantined;
// an expired lease goes back to pending. No database lock is held during the HTTPS call.

export interface WorkerOptions {
  concurrency: number; // loops in this process (Little's law: rate x latency; 32 in production)
  leaseMs: number;
  maxBackoffMs: number;
  idleMs: number; // poll interval when the outbox is empty
  probeMs: number; // while Salesforce is unreachable: how often to try the feed again
  feedPollMs: number; // safety-net replay while healthy (catches lost webhooks); 0 = off
}

interface Claimed { id: string; record_key: string; attempts: number; attempt_id: string }
interface Plan { objectType: ObjectType; sfId: string | null; modstamp: Date | null; wire: Record<string, string | null>; internal: { field: string; value: string | null }[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SyncWorker {
  healthy = true;
  private stopped = false;
  private replaying: Promise<ReplayResult> | null = null;
  private loops: Promise<void>[] = [];
  readonly stats = { acked: 0, quarantined: 0, deferred: 0, preconditionReplays: 0, snapshots: 0 };

  constructor(private readonly db: Db, private readonly client: SalesforceClient, private readonly opts: WorkerOptions) {}

  start(): void {
    for (let i = 0; i < this.opts.concurrency; i++) this.loops.push(this.loop());
    this.loops.push(this.probeLoop());
    if (this.opts.feedPollMs > 0) this.loops.push(this.feedLoop());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled(this.loops);
  }

  /** One replay at a time; concurrent callers share it. */
  catchUp(): Promise<ReplayResult> {
    this.replaying ??= replayFeed(this.db, this.client).finally(() => (this.replaying = null));
    return this.replaying;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        if (!this.healthy) {
          await sleep(this.opts.idleMs);
          continue;
        }
        await this.db.query(
          `UPDATE outbox SET status = 'pending', lease_until = NULL, updated_at = clock_timestamp()
            WHERE status = 'leased' AND lease_until < clock_timestamp()`,
        );
        const row = await this.claim();
        if (!row) {
          await sleep(this.opts.idleMs);
          continue;
        }
        await this.process(row);
      } catch (e) {
        log('worker', `loop error: ${(e as Error).message}`);
        await sleep(this.opts.idleMs);
      }
    }
  }

  /** Circuit breaker: while unhealthy, only the probe calls Salesforce. Recovery = replay first, then drain. */
  private async probeLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.opts.probeMs);
      if (this.healthy || this.stopped) continue;
      const r = await this.catchUp();
      if (r.ok) {
        // Draining starts only after the feed replay, so we never push portal values blind.
        await this.db.query(`UPDATE outbox SET next_attempt_at = clock_timestamp() WHERE status = 'pending'`);
        this.healthy = true;
        log('worker', `Salesforce reachable again: replayed ${r.events} event(s), draining the outbox`);
      }
    }
  }

  private async feedLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.opts.feedPollMs);
      if (this.healthy && !this.stopped) await this.catchUp().catch(() => undefined);
    }
  }

  private async claim(): Promise<Claimed | null> {
    const attemptId = randomUUID();
    const r = await this.db.query<Claimed>(
      `UPDATE outbox
          SET status = 'leased', lease_until = clock_timestamp() + ($2 || ' milliseconds')::interval,
              attempt_id = $1, attempts = attempts + 1, updated_at = clock_timestamp()
        WHERE id = (SELECT id FROM outbox
                     WHERE status = 'pending' AND next_attempt_at <= clock_timestamp()
                     ORDER BY next_attempt_at, id LIMIT 1
                     FOR UPDATE SKIP LOCKED)
        RETURNING id, record_key, attempts, attempt_id`,
      [attemptId, String(this.opts.leaseMs)],
    );
    return r.rows[0] ?? null;
  }

  /** Finish an attempt, only if we still hold the lease (an expired lease may have been re-claimed). */
  private async finish(tx: Sql, row: Claimed, status: 'pending' | 'acked' | 'quarantined', delayMs = 0, error: string | null = null): Promise<void> {
    await tx.query(
      `UPDATE outbox SET status = $3, lease_until = NULL, last_error = $4,
              next_attempt_at = clock_timestamp() + ($5 || ' milliseconds')::interval, updated_at = clock_timestamp()
        WHERE id = $1 AND attempt_id = $2 AND status = 'leased'`,
      [row.id, row.attempt_id, status, error, String(Math.max(0, Math.round(delayMs)))],
    );
  }

  /** R9 recheck: what to send now, from the CURRENT winners. null = nothing to send (acked or deferred). */
  private async plan(row: Claimed): Promise<Plan | null> {
    return this.db.transaction(async (tx) => {
      const rec = (await tx.query<{ object_type: ObjectType; sf_id: string | null; sf_modstamp: Date | null }>(
        `SELECT object_type, sf_id, sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
      const diff = (await tx.query<{ field: string; value: string | null }>(
        `SELECT field, value FROM field_state
          WHERE record_key = $1 AND (NOT sf_known OR sf_value IS DISTINCT FROM value) ORDER BY field`, [row.record_key])).rows;
      if (diff.length === 0) {
        await this.finish(tx, row, 'acked'); // someone else already converged it
        this.stats.acked++;
        return null;
      }
      const wire: Record<string, string | null> = {};
      for (const d of diff) {
        if (d.field === 'customerId' && d.value !== null) {
          const c = (await tx.query<{ sf_id: string | null }>(`SELECT sf_id FROM records WHERE record_key = $1`, [d.value])).rows[0];
          if (!c?.sf_id) {
            // Contact before its customer: send the customer first (R4, dependency order).
            await ensureOutbox(tx, d.value);
            await this.finish(tx, row, 'pending', 1000, 'waiting for the customer to reach Salesforce');
            this.stats.deferred++;
            return null;
          }
          wire.customerId = c.sf_id;
        } else {
          wire[d.field] = d.value;
        }
      }
      // R7: remember what we send BEFORE sending, so an echo that beats our HTTP response is still recognised.
      for (const d of diff) {
        await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id) VALUES ($1, $2, $3, $4)`,
          [row.record_key, d.field, d.value, row.attempt_id]);
        await tx.query(`UPDATE field_state SET sent_value = $3, sent_at = clock_timestamp() WHERE record_key = $1 AND field = $2`,
          [row.record_key, d.field, d.value]);
      }
      await tx.query(`UPDATE outbox SET sent_fields = $2 WHERE id = $1`, [row.id, JSON.stringify(wire)]);
      return { objectType: rec.object_type, sfId: rec.sf_id, modstamp: rec.sf_modstamp, wire, internal: diff };
    });
  }

  private backoff(attempts: number): number {
    const base = Math.min(this.opts.maxBackoffMs, 1000 * 2 ** Math.max(0, attempts - 1));
    return base * (0.8 + Math.random() * 0.4); // +-20% jitter
  }

  private async process(row: Claimed): Promise<void> {
    const plan = await this.plan(row);
    if (!plan) return;

    // Create: upsert by our id (safe to repeat after a timeout). Update: conditional on the last version we know.
    const res: CallResult<WriteOk> = plan.sfId
      ? await this.client.update(plan.objectType, plan.sfId, plan.wire, plan.modstamp)
      : await this.client.upsertByPortalId(plan.objectType, row.record_key, plan.wire);

    switch (res.kind) {
      case 'ok': {
        const at = new Date(res.value.lastModifiedDate);
        await this.db.transaction(async (tx) => {
          await tx.query(`UPDATE records SET sf_id = $2, is_placeholder = false WHERE record_key = $1 AND sf_id IS NULL`, [row.record_key, res.value.id]);
          for (const d of plan.internal) {
            await tx.query(
              `UPDATE field_state SET sf_known = true, sf_value = $3, sf_at = $4
                WHERE record_key = $1 AND field = $2 AND (NOT sf_known OR sf_at IS NULL OR sf_at < $4)`,
              [row.record_key, d.field, d.value, at]);
          }
          await tx.query(`UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`, [row.record_key, at]);
          // A newer portal edit may have arrived during the call: keep the row open if anything still differs.
          const left = await tx.query(`SELECT 1 FROM field_state WHERE record_key = $1 AND (NOT sf_known OR sf_value IS DISTINCT FROM value) LIMIT 1`, [row.record_key]);
          await this.finish(tx, row, left.rows.length ? 'pending' : 'acked');
        });
        this.stats.acked++;
        log('worker', `${plan.sfId ? 'updated' : 'upserted'} ${plan.objectType} ${res.value.id}`, plan.wire);
        return;
      }
      case 'precondition': {
        // Salesforce changed the record after the version we know. Learn what changed (feed first,
        // real per-field times), then re-plan from the new winners. Not counted as a failure.
        this.stats.preconditionReplays++;
        await this.db.transaction((tx) => this.finish(tx, row, 'pending'));
        await this.catchUp();
        const now = (await this.db.query<{ sf_modstamp: Date | null }>(`SELECT sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
        const moved = now?.sf_modstamp && (!plan.modstamp || now.sf_modstamp.getTime() > plan.modstamp.getTime());
        if (!moved && plan.sfId) await this.reread(row.record_key, plan.objectType, plan.sfId);
        return;
      }
      case 'throttled':
        await this.db.transaction((tx) => this.finish(tx, row, 'pending', res.retryAfterMs, 'throttled (429)'));
        return;
      case 'retryable': {
        const delay = this.backoff(row.attempts);
        await this.db.transaction((tx) => this.finish(tx, row, 'pending', delay, res.error));
        if (this.healthy) log('worker', `Salesforce unreachable (${res.error}); outbox work kept on disk, probing every ${this.opts.probeMs} ms`);
        this.healthy = false;
        return;
      }
      case 'rejected':
        await this.db.transaction((tx) => this.finish(tx, row, 'quarantined', 0, res.error));
        this.stats.quarantined++;
        log('worker', `quarantined outbox row ${row.id}: ${res.error}`);
        return;
    }
  }

  /** 412 that the feed did not explain: read the record and run the three-way compare (R8). */
  private async reread(recordKey: string, type: ObjectType, sfId: string): Promise<void> {
    const snap = await this.client.get(type, sfId);
    if (snap.kind !== 'ok') return;
    this.stats.snapshots++;
    await this.db.transaction(async (tx) => {
      const fields = { ...snap.value.fields };
      if (fields.customerId) fields.customerId = await recordForSfId(tx, fields.customerId, 'Customer', false);
      await applySnapshot(tx, recordKey, { ...snap.value, fields });
      await ensureOutbox(tx, recordKey);
    });
  }
}
