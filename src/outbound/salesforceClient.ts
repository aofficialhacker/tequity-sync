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
  | { kind: 'rejected'; error: string }; // 400/404: will not succeed by retrying -> quarantine

export interface WriteOk { id: string; created: boolean; lastModifiedDate: string }

export interface SalesforceClient {
  upsertByPortalId(type: ObjectType, portalId: string, fields: Record<string, string | null>): Promise<CallResult<WriteOk>>;
  update(type: ObjectType, id: string, fields: Record<string, string | null>, ifUnmodifiedSince: Date | null): Promise<CallResult<WriteOk>>;
  get(type: ObjectType, id: string): Promise<CallResult<Snapshot>>;
  changes(afterReplayId: number, limit: number): Promise<CallResult<{ events: (SfEvent & { replayId: number })[]; latestReplayId: number }>>;
}

export interface CallCounters { calls: number; ok: number; throttled: number; precondition: number; retryable: number; rejected: number }

/** HTTP client for the fake Salesforce. Every call waits for the shared pacer first. */
export class HttpSalesforceClient implements SalesforceClient {
  readonly counters: CallCounters = { calls: 0, ok: 0, throttled: 0, precondition: 0, retryable: 0, rejected: 0 };

  constructor(private readonly baseUrl: string, private readonly token: string, readonly pacer: Pacer, private readonly timeoutMs = 10_000) {}

  private async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<CallResult<T>> {
    await this.pacer.take();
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
      return { kind: 'retryable', error: (e as Error).message };
    }
    const text = await res.text().catch(() => '');
    if (res.ok) {
      this.counters.ok++;
      return { kind: 'ok', value: (text ? JSON.parse(text) : {}) as T };
    }
    if (res.status === 412) {
      this.counters.precondition++;
      return { kind: 'precondition' };
    }
    if (res.status === 429) {
      this.counters.throttled++;
      const retryAfterMs = Math.max(1, Number(res.headers.get('retry-after') ?? 1)) * 1000;
      this.pacer.pause(retryAfterMs); // global: every caller slows down
      return { kind: 'throttled', retryAfterMs };
    }
    if (res.status >= 500 || res.status === 408) {
      this.counters.retryable++;
      return { kind: 'retryable', error: `HTTP ${res.status}` };
    }
    this.counters.rejected++;
    return { kind: 'rejected', error: `HTTP ${res.status} ${text.slice(0, 300)}` };
  }

  upsertByPortalId(type: ObjectType, portalId: string, fields: Record<string, string | null>) {
    return this.call<WriteOk>('PATCH', `/sobjects/${type}/Portal_Id__c/${portalId}`, fields);
  }

  update(type: ObjectType, id: string, fields: Record<string, string | null>, ifUnmodifiedSince: Date | null) {
    const headers: Record<string, string> = ifUnmodifiedSince ? { 'if-unmodified-since': ifUnmodifiedSince.toISOString() } : {};
    return this.call<WriteOk>('PATCH', `/sobjects/${type}/${id}`, fields, headers);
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
