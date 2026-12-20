import { randomUUID } from 'node:crypto';
import type { Db, Sql } from '../db/db.ts';
import { ensureOutbox, lockRecord, pendingDiff, provisionalBaseline } from '../core/applyChange.ts';
import type { ObjectType } from '../core/fields.ts';
import { applySnapshot } from '../core/threeWay.ts';
import { recordForSfId } from '../inbound/webhook.ts';
import { replayFeed, type ReplayResult } from '../catchup/replay.ts';
import { prune } from '../db/housekeeping.ts';
import { log } from '../log.ts';
import type { CallResult, SalesforceClient, SendGuard, WriteOk } from './salesforceClient.ts';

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
// twice: right before the request leaves (inside the pacer turn) and on every write afterwards.
// Lock order in every transaction here: records -> field_state -> outbox (same as the portal save).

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
interface Plan {
  objectType: ObjectType;
  sfId: string | null;
  modstamp: Date | null;
  wire: Record<string, string | null>;
  internal: { field: string; value: string | null }[];
  generation: number; // breaker generation when planned (see guardFor)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sameTime = (a: Date | null, b: Date | null) => (a === null || b === null ? a === b : a.getTime() === b.getTime());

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
   * before we push queued portal values. The probe loop replays first and only then opens the gate.
   */
  healthy = false;
  /**
   * Bumped every time the breaker opens. A plan made before the bump may not be sent after it:
   * a send waiting in the pacer when Salesforce went down must not leave after Salesforce came
   * back but before the replay ran (review round 2, #8).
   */
  private generation = 0;
  private stopped = false;
  private replaying: Promise<ReplayResult> | null = null;
  private loops: Promise<void>[] = [];
  readonly stats = { acked: 0, quarantined: 0, deferred: 0, preconditionReplays: 0, snapshots: 0, staleAttempts: 0, rejectionsSuperseded: 0, noopWrites: 0 };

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

  /** One replay at a time; concurrent callers share it. Never rejects: an error is a failed replay. */
  catchUp(): Promise<ReplayResult> {
    this.replaying ??= replayFeed(this.db, this.client)
      .catch((e): ReplayResult => ({ ok: false, error: (e as Error).message }))
      .finally(() => (this.replaying = null));
    return this.replaying;
  }

  private openBreaker(reason: string): void {
    if (this.healthy) log('worker', `Salesforce unreachable (${reason}); outbox work kept on disk, probing every ${this.opts.probeMs} ms`);
    this.healthy = false;
    this.generation++;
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
   * Nothing in it may end the loop: a crash here left the sync stuck for good (review round 2, #12).
   */
  private async probeLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        if (!this.healthy) {
          const r = await this.catchUp();
          if (r.ok) {
            // Draining starts only after the feed replay, so we never push portal values blind.
            await this.db.query(`UPDATE outbox SET next_attempt_at = clock_timestamp() WHERE status = 'pending'`);
            this.healthy = true;
            log('worker', `Salesforce reachable: replayed ${r.events} event(s), draining the outbox`);
          }
        }
      } catch (e) {
        log('worker', `probe error: ${(e as Error).message}`);
      }
      await sleep(this.opts.probeMs);
    }
  }

  private async feedLoop(): Promise<void> {
    while (!this.stopped) {
      await sleep(this.opts.feedPollMs);
      if (this.healthy && !this.stopped) await this.catchUp();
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

  /** Extend the lease if we still hold it and it has not expired. */
  private async renew(sql: Sql, row: Claimed): Promise<boolean> {
    const r = await sql.query(
      `UPDATE outbox SET lease_until = clock_timestamp() + ($3 || ' milliseconds')::interval
        WHERE id = $1 AND attempt_id = $2 AND status = 'leased' AND lease_until > clock_timestamp() RETURNING id`,
      [row.id, row.attempt_id, String(this.opts.leaseMs)]);
    return r.rows.length > 0;
  }

  /** Keep the lease alive while `fn` runs (a 412 recovery can replay many feed pages). */
  private async keepingLease<T>(row: Claimed, fn: () => Promise<T>): Promise<T> {
    const timer = setInterval(() => void this.renew(this.db, row).catch(() => undefined), Math.max(500, this.opts.leaseMs / 3));
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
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
    const generation = this.generation;
    return this.db.transaction(async (tx) => {
      await lockRecord(tx, row.record_key);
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
      // ('sent') in the guard, right before the request leaves.
      for (const d of diff) {
        await tx.query(`INSERT INTO outbound_sends (record_key, field, value, attempt_id) VALUES ($1, $2, $3, $4)`,
          [row.record_key, d.field, d.value, row.attempt_id]);
      }
      await tx.query(`UPDATE outbox SET sent_fields = $2 WHERE id = $1`, [row.id, JSON.stringify(wire)]);
      return { objectType: rec.object_type, sfId: rec.sf_id, modstamp: rec.sf_modstamp, wire, internal: diff, generation };
    });
  }

  /**
   * Runs inside our pacer turn, right before the request leaves. Sends nothing unless ALL hold:
   *  - Salesforce is healthy and the breaker has not opened since we planned (#8);
   *  - we still hold the lease (renewed here) (#2 first review);
   *  - the record is still the one we planned for: same Salesforce id and same known modified time.
   *    A late create result or any newer Salesforce change means the plan (upsert vs conditional
   *    update, and its If-Unmodified-Since) is stale (review round 2, #7);
   *  - the values to send are unchanged.
   * Then it marks the values 'sent' BEFORE the call, so an echo that beats our response is recognised.
   */
  private guardFor(row: Claimed, plan: Plan): SendGuard {
    const fresh = () => this.healthy && plan.generation === this.generation;
    const guard: SendGuard = async () => {
      if (!fresh()) return false;
      try {
        return await this.db.transaction(async (tx) => {
          // The guard runs inside the pacer turn, so while it waits every other call waits too.
          // Never wait long for a lock: give up on this send instead (review round 3, #8).
          await tx.query(`SET LOCAL lock_timeout = '200ms'`);
          await lockRecord(tx, row.record_key);
          if (!(await this.renew(tx, row))) return false;
          const rec = (await tx.query<{ sf_id: string | null; sf_modstamp: Date | null }>(
            `SELECT sf_id, sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
          if (rec.sf_id !== plan.sfId || !sameTime(rec.sf_modstamp, plan.modstamp)) return false;
          if (!samePlan(await pendingDiff(tx, row.record_key), plan.internal)) return false;
          // Checked again at the very end: the breaker may have opened while we waited for the
          // lock above (review round 3, #6).
          if (!fresh()) return false;
          await this.markSends(tx, row, 'sent');
          return true;
        });
      } catch (e) {
        log('worker', `send check gave up (${(e as Error).message}); the row is re-planned`);
        return false;
      }
    };
    // Re-checked at the instant of release, in memory, at no cost. The guard runs up to half a slot
    // before the release; the breaker may open in between (review round 4, #1). A portal edit in that
    // same gap is not re-checked: the write then carries the previous values, the result step finds
    // the new value still differs, and the row is re-planned. One extra write, no divergence.
    guard.ready = fresh;
    return guard;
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
        // Nothing was sent. If we still own the row, something moved: re-plan (after the replay, if the breaker opened).
        // A first guard may have marked the values 'sent' before a 429 pause made the turn re-check
        // and refuse: un-mark them, so no echo can ever match a value that never left (review round 3, #7).
        this.stats.staleAttempts++;
        await this.db.transaction(async (tx) => {
          await this.markSends(tx, row, 'failed');
          await this.finish(tx, row, 'pending');
        });
        return;
      }
      case 'ok': {
        const at = new Date(res.value.lastModifiedDate);
        // Salesforce answered with the record's previous modified time: our write changed nothing,
        // because Salesforce already holds these values (perhaps in another spelling it treats as
        // equal). Waiting for an event that will never come would re-send forever, so the sent
        // values become the baseline (review round 2, #4, safety net).
        const answeredNoop = plan.modstamp !== null && at.getTime() <= plan.modstamp.getTime();
        let noop = false;
        const fenced = await this.db.transaction(async (tx) => {
          await lockRecord(tx, row.record_key);
          // Always safe and always kept, owner or not: the Salesforce id of the record we created,
          // together with its modified time (monotonic). Without the time, the next plan had an id
          // and no If-Unmodified-Since, and sent an unconditional PATCH (review round 3, #5).
          await tx.query(
            `UPDATE records SET sf_id = $2, is_placeholder = false,
                    sf_modstamp = GREATEST(COALESCE(sf_modstamp, $3), $3)
              WHERE record_key = $1 AND sf_id IS NULL`, [row.record_key, res.value.id, at]);
          // Fence: a slower, older attempt must not write other results over a newer owner's.
          // (Salesforce did take this write; its echo webhook will still move the baseline.)
          if (!(await this.owns(tx, row))) return true;
          // The no-op net only holds if NOTHING newer is known about the record since we planned.
          // If a Salesforce change arrived meanwhile (our answer was slow), "Salesforce holds what we
          // sent" is no longer true, and forcing it would hide that change for good (review round 3, #1).
          if (answeredNoop) {
            const cur = (await tx.query<{ sf_modstamp: Date | null }>(`SELECT sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
            noop = sameTime(cur.sf_modstamp, plan.modstamp);
          }
          for (const d of plan.internal) {
            if (noop) {
              // Value AND time: Salesforce confirmed it holds this value as of `at`. With the old time
              // left behind, a delayed older event could still replace it (review round 4, #7).
              await tx.query(`UPDATE field_state SET sf_known = true, sf_value = $3, sf_at = GREATEST(COALESCE(sf_at, $4), $4),
                                     sf_key = NULL, sf_provisional = true
                               WHERE record_key = $1 AND field = $2`,
                [row.record_key, d.field, d.value, at]);
            } else {
              // Provisional: the response repeats what we asked for. A real event with the same time
              // (e.g. automation changed one of these fields in the same save) replaces it.
              await provisionalBaseline(tx, row.record_key, d.field, d.value, at);
            }
          }
          await tx.query(`UPDATE records SET sf_modstamp = GREATEST(COALESCE(sf_modstamp, $2), $2) WHERE record_key = $1`, [row.record_key, at]);
          // Salesforce accepted the record's whole difference, so any older rejection of this record is
          // obsolete. Left in place, it blocked the same value later on, after the rule that rejected
          // it was gone (review round 3, #4).
          await tx.query(`UPDATE outbox SET status = 'retired', updated_at = clock_timestamp()
                           WHERE record_key = $1 AND status = 'quarantined'`, [row.record_key]);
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
        if (noop) {
          this.stats.noopWrites++;
          log('worker', `Salesforce changed nothing for ${plan.objectType} ${res.value.id}; treating the sent values as what it holds`);
        }
        this.stats.acked++;
        log('worker', `${plan.sfId ? 'updated' : 'upserted'} ${plan.objectType} ${res.value.id}`, plan.wire);
        return;
      }
      case 'precondition': {
        // Salesforce changed the record after the version we know. Learn what changed (feed first,
        // real per-field times), then re-plan from the new winners. Not counted as a failure.
        // The lease is KEPT (and renewed) through recovery, so no other worker repeats the same 412.
        this.stats.preconditionReplays++;
        await this.db.transaction((tx) => this.markSends(tx, row, 'failed'));
        const r = await this.keepingLease(row, () => this.catchUp());
        if (!r.ok) {
          // The feed could not be read: that is not "the feed has nothing", so no snapshot guess.
          await this.db.transaction((tx) => this.finish(tx, row, 'pending', this.backoff(row.attempts), `412, then feed replay failed: ${r.error}`));
          return;
        }
        const now = (await this.db.query<{ sf_modstamp: Date | null }>(`SELECT sf_modstamp FROM records WHERE record_key = $1`, [row.record_key])).rows[0];
        const moved = now?.sf_modstamp && (!plan.modstamp || now.sf_modstamp.getTime() > plan.modstamp.getTime());
        // Feed read to its end and still nothing newer for this record: the feed lags; read the record (R8).
        if (!moved && plan.sfId) await this.keepingLease(row, () => this.reread(row, plan.objectType, plan.sfId!));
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
        this.openBreaker(res.error);
        return;
      }
      case 'rejected': {
        // Quarantine only if what Salesforce rejected is still what we would send. If a user fixed
        // the value while this call was in flight, retry with the fix instead of parking it with
        // the bad one. The record lock makes "read the values, then decide" one step: a save
        // cannot slip in between (review round 2, #10).
        const stillCurrent = await this.db.transaction(async (tx) => {
          await lockRecord(tx, row.record_key);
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

  /** 412 that the feed did not explain: read the record and run the three-way compare (R8). Owner only. */
  private async reread(row: Claimed, type: ObjectType, sfId: string): Promise<void> {
    const snap = await this.client.get(type, sfId);
    if (snap.kind !== 'ok') return;
    await this.db.transaction(async (tx) => {
      await lockRecord(tx, row.record_key);
      if (!(await this.owns(tx, row))) return; // lost the lease meanwhile: the new owner decides (#6)
      this.stats.snapshots++;
      const fields = { ...snap.value.fields };
      if (fields.customerId) fields.customerId = await recordForSfId(tx, fields.customerId, 'Customer', false);
      await applySnapshot(tx, row.record_key, { ...snap.value, fields });
      await ensureOutbox(tx, row.record_key);
    });
  }
}
