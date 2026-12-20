import { randomUUID } from 'node:crypto';
import type { Db, Sql } from '../db/db.ts';
import { ensureOutbox, pendingDiff, provisionalBaseline } from '../core/applyChange.ts';
import type { ObjectType } from '../core/fields.ts';
import { applySnapshot } from '../core/threeWay.ts';
import { recordForSfId } from '../inbound/webhook.ts';
import { replayFeed, type ReplayResult } from '../catchup/replay.ts';
import { prune } from '../db/housekeeping.ts';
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
// Ownership: only the holder of the current attempt_id may send or write results. The check runs
// twice: right before the request leaves (after the pacer wait) and on every write afterwards.

export interface WorkerOptions {
  concurrency: number; // loops in this process (Little's law: rate x latency; 32 in production)
  leaseMs: number;
  maxBackoffMs: number;
  idleMs: number; // poll interval when the outbox is empty
  probeMs: number; // while Salesforce is unreachable: how often to try the feed again
  feedPollMs: number; // safety-net replay while healthy (catches lost webhooks); 0 = off
  housekeepingMs?: number; // retention pruning interval; default 1 h, 0 = off
}

interface Claimed { id: string; record_key: string; attempts: number; attempt_id: string }
interface Plan { objectType: ObjectType; sfId: string | null; modstamp: Date | null; wire: Record<string, string | null>; internal: { field: string; value: string | null }[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Same fields with the same values, in any order. */
function samePlan(a: { field: string; value: string | null }[], b: { field: string; value: string | null }[]): boolean {
  if (a.length !== b.length) return false;
  const m = new Map(a.map((x) => [x.field, x.value]));
  return b.every((x) => m.has(x.field) && m.get(x.field) === x.value);
}

export class SyncWorker {
  /**
   * Starts FALSE: every start is treated as a recovery. The process may have crashed in an outage
   * that has since ended, and anything Salesforce changed meanwhile must be read (feed replay)
   * before we push queued portal values (code review finding 4). The probe loop replays first and
   * only then opens the gate.
   */
  healthy = false;
  private stopped = false;
  private replaying: Promise<ReplayResult> | null = null;
  private loops: Promise<void>[] = [];
  readonly stats = { acked: 0, quarantined: 0, deferred: 0, preconditionReplays: 0, snapshots: 0, staleAttempts: 0, rejectionsSuperseded: 0 };

  constructor(private readonly db: Db, private readonly client: SalesforceClient, private readonly opts: WorkerOptions) {}

  start(): void {
    log('worker', 'starting in recovery mode: replay the change feed before sending anything');
    for (let i = 0; i < this.opts.concurrency; i++) this.loops.push(this.loop());
    this.loops.push(this.probeLoop());
    if (this.opts.feedPollMs > 0) this.loops.push(this.feedLoop());
    const hk = this.opts.housekeepingMs ?? 3_600_000;
    if (hk > 0) this.loops.push(this.housekeepingLoop(hk));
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

  /**
   * Circuit breaker and recovery gate: while unhealthy (at start, and after Salesforce went
   * unreachable) only this loop calls Salesforce. Recovery = replay the feed to its end, then drain.
   * It checks first and sleeps after, so a restart with Salesforce up drains within one replay.
   */
  private async probeLoop(): Promise<void> {
    while (!this.stopped) {
      if (!this.healthy) {
        const r = await this.catchUp();
        if (r.ok) {
          // Draining starts only after the feed replay, so we never push portal values blind.
          await this.db.query(`UPDATE outbox SET next_attempt_at = clock_timestamp() WHERE status = 'pending'`);
          this.healthy = true;
          log('worker', `Salesforce reachable: replayed ${r.events} event(s), draining the outbox`);
        }
      }
      await sleep(this.opts.probeMs);
    }
  }

  private async feedLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.opts.feedPollMs);
      if (this.healthy && !this.stopped) await this.catchUp().catch(() => undefined);
    }
  }

  private async housekeepingLoop(everyMs: number): Promise<void> {
    while (!this.stopped) {
      try {
        const r = await prune(this.db);
        if (r.processedEvents + r.outboundSends + r.outboxRows) log('worker', 'pruned old rows', { ...r });
      } catch (e) {
        log('worker', `housekeeping error: ${(e as Error).message}`);
      }
      for (let waited = 0; waited < everyMs && !this.stopped; waited += 1000) await sleep(Math.min(1000, everyMs - waited));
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

  /** True while this attempt still holds its lease; locks the outbox row for the rest of the transaction. */
  private async owns(tx: Sql, row: Claimed): Promise<boolean> {
    const r = await tx.query(
      `SELECT 1 FROM outbox WHERE id = $1 AND attempt_id = $2 AND status = 'leased' FOR UPDATE`, [row.id, row.attempt_id]);
    return r.rows.length > 0;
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

  private async markSends(tx: Sql, row: Claimed, status: 'sent' | 'failed'): Promise<void> {
    await tx.query(`UPDATE outbound_sends SET status = $2::text, sent_at = CASE WHEN $2::text = 'sent' THEN clock_timestamp() ELSE sent_at END
                     WHERE attempt_id = $1`, [row.attempt_id, status]);
  }

  /** R9 recheck: what to send now, from the CURRENT winners. null = nothing to send (acked or deferred). */
  private async plan(row: Claimed): Promise<Plan | null> {
    return this.db.transaction(async (tx) => {
      if (!(await this.owns(tx, row))) return null;
      const rec = (await tx.query<{ object_type: ObjectType; sf_id: string | null; sf_modstamp: Date | null }>(
        `SELECT object_type, sf_id, sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
      const diff = await pendingDiff(tx, row.record_key);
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
      // R7: write down what we plan to send. Rows start 'planned' and only become echo-matchable
      // ('sent') in the guard, right before the request leaves (code review finding 5).
      for (const d of diff) {
        await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id) VALUES ($1, $2, $3, $4)`,
          [row.record_key, d.field, d.value, row.attempt_id]);
      }
      await tx.query(`UPDATE outbox SET sent_fields = $2 WHERE id = $1`, [row.id, JSON.stringify(wire)]);
      return { objectType: rec.object_type, sfId: rec.sf_id, modstamp: rec.sf_modstamp, wire, internal: diff };
    });
  }

  /**
   * Runs after the pacer wait, right before the request leaves. Renews the lease (proof we still
   * own the row), checks the plan is still what we would send now, and marks the values 'sent'
   * BEFORE the call, so an echo that beats our HTTP response is still recognised.
   */
  private guardFor(row: Claimed, plan: Plan): () => Promise<boolean> {
    return () => this.db.transaction(async (tx) => {
      const renewed = await tx.query(
        `UPDATE outbox SET lease_until = clock_timestamp() + ($3 || ' milliseconds')::interval
          WHERE id = $1 AND attempt_id = $2 AND status = 'leased' AND lease_until > clock_timestamp() RETURNING id`,
        [row.id, row.attempt_id, String(this.opts.leaseMs)]);
      if (renewed.rows.length === 0) return false; // lease expired while we waited: someone else may own it
      if (!samePlan(await pendingDiff(tx, row.record_key), plan.internal)) return false; // values moved: re-plan
      await this.markSends(tx, row, 'sent');
      return true;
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
    const guard = this.guardFor(row, plan);
    const res: CallResult<WriteOk> = plan.sfId
      ? await this.client.update(plan.objectType, plan.sfId, plan.wire, plan.modstamp, guard)
      : await this.client.upsertByPortalId(plan.objectType, row.record_key, plan.wire, guard);

    switch (res.kind) {
      case 'stale': {
        // Nothing was sent. If we still own the row its values moved: re-plan straight away.
        this.stats.staleAttempts++;
        await this.db.transaction((tx) => this.finish(tx, row, 'pending'));
        return;
      }
      case 'ok': {
        const at = new Date(res.value.lastModifiedDate);
        const fenced = await this.db.transaction(async (tx) => {
          // Fence: a slower, older attempt must not write results over a newer owner's.
          // (Salesforce did take this write; its echo webhook will still move the baseline.)
          if (!(await this.owns(tx, row))) return true;
          await tx.query(`UPDATE records SET sf_id = $2, is_placeholder = false WHERE record_key = $1 AND sf_id IS NULL`, [row.record_key, res.value.id]);
          // Provisional: the response repeats what we asked for. A real event with the same time
          // (e.g. automation changed one of these fields in the same save) replaces it (finding 1).
          for (const d of plan.internal) await provisionalBaseline(tx, row.record_key, d.field, d.value, at);
          await tx.query(`UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`, [row.record_key, at]);
          // A newer portal edit may have arrived during the call: keep the row open if anything still differs.
          const left = await pendingDiff(tx, row.record_key);
          await this.finish(tx, row, left.length ? 'pending' : 'acked');
          return false;
        });
        if (fenced) {
          this.stats.staleAttempts++;
          log('worker', `write landed but lease ${row.attempt_id} was lost; results left to the owner and the echo`);
          return;
        }
        this.stats.acked++;
        log('worker', `${plan.sfId ? 'updated' : 'upserted'} ${plan.objectType} ${res.value.id}`, plan.wire);
        return;
      }
      case 'precondition': {
        // Salesforce changed the record after the version we know. Learn what changed (feed first,
        // real per-field times), then re-plan from the new winners. Not counted as a failure.
        // The lease is KEPT through recovery, so no other worker repeats the same 412 meanwhile.
        this.stats.preconditionReplays++;
        await this.db.transaction((tx) => this.markSends(tx, row, 'failed'));
        const r = await this.catchUp();
        if (!r.ok) {
          // The feed could not be read: that is not "the feed has nothing", so no snapshot guess.
          await this.db.transaction((tx) => this.finish(tx, row, 'pending', this.backoff(row.attempts), `412, then feed replay failed: ${r.error}`));
          return;
        }
        const now = (await this.db.query<{ sf_modstamp: Date | null }>(`SELECT sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
        const moved = now?.sf_modstamp && (!plan.modstamp || now.sf_modstamp.getTime() > plan.modstamp.getTime());
        // Feed read to its end and still nothing newer for this record: the feed lags; read the record (R8).
        if (!moved && plan.sfId) await this.reread(row.record_key, plan.objectType, plan.sfId);
        await this.db.transaction((tx) => this.finish(tx, row, 'pending'));
        return;
      }
      case 'throttled':
        await this.db.transaction(async (tx) => {
          await this.markSends(tx, row, 'failed');
          await this.finish(tx, row, 'pending', res.retryAfterMs, 'throttled (429)');
        });
        return;
      case 'retryable': {
        // Unknown outcome (it may have landed): the sends stay 'sent' so a late echo is still recognised.
        const delay = this.backoff(row.attempts);
        await this.db.transaction((tx) => this.finish(tx, row, 'pending', delay, res.error));
        if (this.healthy) log('worker', `Salesforce unreachable (${res.error}); outbox work kept on disk, probing every ${this.opts.probeMs} ms`);
        this.healthy = false;
        return;
      }
      case 'rejected': {
        // Quarantine only if what Salesforce rejected is still what we would send. If a user fixed
        // the value while this call was in flight, retry with the fix instead of parking it with
        // the bad one (code review finding 3).
        const stillCurrent = await this.db.transaction(async (tx) => {
          await this.markSends(tx, row, 'failed');
          const current = samePlan(await pendingDiff(tx, row.record_key), plan.internal);
          await this.finish(tx, row, current ? 'quarantined' : 'pending', 0, current ? res.error : `rejected, retrying with newer values: ${res.error}`);
          return current;
        });
        if (stillCurrent) {
          this.stats.quarantined++;
          log('worker', `quarantined outbox row ${row.id}: ${res.error}`);
        } else {
          this.stats.rejectionsSuperseded++;
          log('worker', `outbox row ${row.id} rejected, but its values changed since; retrying with the current ones`);
        }
        return;
      }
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
