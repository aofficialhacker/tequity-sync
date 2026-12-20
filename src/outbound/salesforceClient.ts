import type { ObjectType } from '../core/fields.ts';
import type { SfEvent } from '../inbound/webhook.ts';
import type { Snapshot } from '../core/threeWay.ts';
import { Pacer } from './pacer.ts';

// The only code that talks to Salesforce. A real adapter (OAuth, the real REST paths, a CDC
// client) would implement the same interface; the rules above it would not change.

export type CallResult<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'precondition' } // 412: Salesforce changed the record after the version we know
  | { kind: 'throttled'; retryAfterMs: number } // 429
  | { kind: 'retryable'; error: string } // 5xx, timeout, connection refused: unknown outcome, safe to repeat
  | { kind: 'rejected'; error: string } // 400/404: will not succeed by retrying -> quarantine
  | { kind: 'stale' }; // the caller's guard said no after the pacer wait: nothing was sent

export interface WriteOk { id: string; created: boolean; lastModifiedDate: string }

/**
 * Runs after the pacer released the call and right before the request leaves. A worker uses it to
 * prove it still owns its outbox lease and that its plan is still the current one; the pacer wait
 * can be long (a 429 pause), and a lease can expire in it (code review finding 2).
 */
export type SendGuard = (() => Promise<boolean>) & { ready?: () => boolean };

export interface SalesforceClient {
  upsertByPortalId(type: ObjectType, portalId: string, fields: Record<string, string | null>, guard?: SendGuard): Promise<CallResult<WriteOk>>;
  update(type: ObjectType, id: string, fields: Record<string, string | null>, ifUnmodifiedSince: Date | null, guard?: SendGuard): Promise<CallResult<WriteOk>>;
  get(type: ObjectType, id: string): Promise<CallResult<Snapshot>>;
  changes(afterReplayId: number, limit: number): Promise<CallResult<{ events: (SfEvent & { replayId: number })[]; latestReplayId: number }>>;
}

export interface CallCounters { calls: number; ok: number; throttled: number; precondition: number; retryable: number; rejected: number }

/**
 * Retry-After comes in two forms (RFC 9110): delay-seconds ("120") or an HTTP-date
 * ("Wed, 21 Oct 2026 07:28:00 GMT"). `Number(date)` is NaN, and a NaN pause compared false
 * everywhere, so callers could wait forever or not at all (code review finding 8).
 * Missing or unreadable -> 1 s. Clamped to [1 s, 5 min] so a bad header cannot stall the sync.
 */
export function parseRetryAfter(header: string | null, now = Date.now()): number {
  const MIN = 1000;
  const MAX = 300_000;
  if (!header) return MIN;
  const h = header.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(h)) ms = Number(h) * 1000;
  else {
    const at = Date.parse(h);
    ms = Number.isNaN(at) ? MIN : at - now;
  }
  return Math.min(MAX, Math.max(MIN, Math.round(ms)));
}

/** HTTP client for the fake Salesforce. Every call waits for the shared pacer first. */
export class HttpSalesforceClient implements SalesforceClient {
  readonly counters: CallCounters = { calls: 0, ok: 0, throttled: 0, precondition: 0, retryable: 0, rejected: 0 };
  /** Calls in the last 5 minutes: time and whether it failed (429 / 5xx / unreachable). For the paging rule. */
  private readonly recent: { t: number; failed: boolean }[] = [];

  constructor(private readonly baseUrl: string, private readonly token: string, readonly pacer: Pacer, private readonly timeoutMs = 10_000) {}

  private note(failed: boolean): void {
    const now = Date.now();
    this.recent.push({ t: now, failed });
    while (this.recent.length && this.recent[0].t < now - 300_000) this.recent.shift();
  }

  /** Failure rate over the last `windowMs` (default 5 min, the paging window in design section 11). */
  window(windowMs = 300_000): { calls: number; failures: number; rate: number } {
    const since = Date.now() - windowMs;
    const inWindow = this.recent.filter((c) => c.t >= since);
    const failures = inWindow.filter((c) => c.failed).length;
    return { calls: inWindow.length, failures, rate: inWindow.length ? failures / inWindow.length : 0 };
  }

  private async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, guard?: SendGuard): Promise<CallResult<T>> {
    if (guard) {
      if (!(await this.pacer.take(guard, guard.ready))) return { kind: 'stale' };
    } else {
      await this.pacer.take();
    }
    this.counters.calls++;
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/services/data/v60.0${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      this.counters.retryable++;
      this.note(true);
      return { kind: 'retryable', error: (e as Error).message };
    }
    // Status-only answers first, from the status line and headers: their meaning does not depend on
    // the body. A 429 whose body was cut off must still pause everyone for its Retry-After; reading
    // the body first turned it into a plain retryable error (review round 3, #11).
    if (res.status === 412) {
      this.counters.precondition++;
      this.note(false);
      void res.body?.cancel().catch(() => undefined);
      return { kind: 'precondition' };
    }
    if (res.status === 429) {
      this.counters.throttled++;
      this.note(true);
      void res.body?.cancel().catch(() => undefined);
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      this.pacer.pause(retryAfterMs); // global: every caller slows down
      return { kind: 'throttled', retryAfterMs };
    }
    if (res.status >= 500 || res.status === 408) {
      this.counters.retryable++;
      this.note(true);
      void res.body?.cancel().catch(() => undefined);
      return { kind: 'retryable', error: `HTTP ${res.status}` };
    }
    // A connection can drop after the status line. A 2xx whose body cannot be read or parsed is an
    // unknown outcome, not success: it used to become {}, and the feed replay then crashed on the
    // missing events list (review round 2, #12).
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      if (!res.ok) {
        this.counters.rejected++;
        this.note(false);
        return { kind: 'rejected', error: `HTTP ${res.status} (body lost)` };
      }
      this.counters.retryable++;
      this.note(true);
      return { kind: 'retryable', error: `response body lost: ${(e as Error).message}` };
    }
    if (res.ok) {
      let value: unknown;
      try {
        value = text ? JSON.parse(text) : {};
      } catch {
        this.counters.retryable++;
        this.note(true);
        return { kind: 'retryable', error: 'response body is not valid JSON' };
      }
      this.counters.ok++;
      this.note(false);
      return { kind: 'ok', value: value as T };
    }
    this.counters.rejected++;
    this.note(false);
    return { kind: 'rejected', error: `HTTP ${res.status} ${text.slice(0, 300)}` };
  }

  /**
   * A write "succeeded" only if Salesforce said which record and when. An empty or malformed 200
   * used to reach the worker as {} and an Invalid Date. The write may have landed, so it is an
   * unknown outcome, like a timeout (review round 3, #11).
   */
  private checkWrite(r: CallResult<WriteOk>): CallResult<WriteOk> {
    if (r.kind !== 'ok') return r;
    const v = r.value as Partial<WriteOk> | null;
    if (!v || typeof v.id !== 'string' || !v.id || typeof v.lastModifiedDate !== 'string' || Number.isNaN(Date.parse(v.lastModifiedDate))) {
      this.counters.ok--;
      this.counters.retryable++;
      return { kind: 'retryable', error: 'write answered 2xx without a record id and modified time' };
    }
    return r;
  }

  async upsertByPortalId(type: ObjectType, portalId: string, fields: Record<string, string | null>, guard?: SendGuard) {
    return this.checkWrite(await this.call<WriteOk>('PATCH', `/sobjects/${type}/Portal_Id__c/${portalId}`, fields, {}, guard));
  }

  async update(type: ObjectType, id: string, fields: Record<string, string | null>, ifUnmodifiedSince: Date | null, guard?: SendGuard) {
    const headers: Record<string, string> = ifUnmodifiedSince ? { 'if-unmodified-since': ifUnmodifiedSince.toISOString() } : {};
    return this.checkWrite(await this.call<WriteOk>('PATCH', `/sobjects/${type}/${id}`, fields, headers, guard));
  }

  async get(type: ObjectType, id: string): Promise<CallResult<Snapshot>> {
    const r = await this.call<Record<string, string | null>>('GET', `/sobjects/${type}/${id}`);
    if (r.kind !== 'ok') return r;
    const { Id, LastModifiedDate, LastModifiedById, ...fields } = r.value;
    return { kind: 'ok', value: { sfId: String(Id), fields, lastModifiedDate: String(LastModifiedDate), lastModifiedBy: LastModifiedById ?? undefined } };
  }

  changes(afterReplayId: number, limit: number) {
    return this.call<{ events: (SfEvent & { replayId: number })[]; latestReplayId: number }>('GET', `/changes?after=${afterReplayId}&limit=${limit}`);
  }
}
