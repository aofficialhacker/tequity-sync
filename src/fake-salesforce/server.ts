// A fake Salesforce, built to behave like the parts of Salesforce our design depends on.
// Brief: "If you write a program, call a fake CRM you write yourself."
//
// Counted record API (rate-limited, can be "down"):
//   PATCH /services/data/v60.0/sobjects/:type/Portal_Id__c/:uuid   upsert by external id (A9)
//   PATCH /services/data/v60.0/sobjects/:type/:id                  update; honours If-Unmodified-Since -> 412 (A10)
//   GET   /services/data/v60.0/sobjects/:type/:id                  read (snapshot)
//   GET   /services/data/v60.0/changes?after=&limit=               ordered change feed with replay ids (A3, CDC-like)
// Every change produces a signed webhook to WEBHOOK_URL (dropped while down, as the brief says).
// /__control/* endpoints let the demo play the sales user and inject faults. They are not counted.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { FIELDS, INTEGRATION_USER, isObjectType, unknownFields, type ObjectType } from '../core/fields.ts';
import { parseJson, readBody, sendJson } from '../http.ts';
import { sign } from '../inbound/signature.ts';

const PORT = Number(process.env.FAKE_SF_PORT ?? 4100);
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? 'http://127.0.0.1:4000/webhooks/salesforce';
const SECRET = process.env.WEBHOOK_SECRET ?? 'demo-secret';
let cap = Number(process.env.FAKE_SF_CAP ?? 100);

const TOKENS: Record<string, string> = { 'integration-token': INTEGRATION_USER };

interface SfRecord {
  id: string;
  type: ObjectType;
  portalId?: string;
  fields: Record<string, string | null>;
  lastModifiedDate: number;
  lastModifiedBy: string;
}
interface ChangeEvent {
  replayId: number;
  eventId: string;
  changeId: string;
  recordId: string;
  objectType: ObjectType;
  changeType: 'create' | 'update';
  occurredAt: string;
  changedBy: string;
  changedFields: Record<string, string | null>;
  portalId?: string; // Portal_Id__c of records the portal created
}

const records = new Map<string, SfRecord>();
const changes: ChangeEvent[] = [];
const held: ChangeEvent[] = [];
let seq = 0;
let down = false;
let delivery: 'now' | 'hold' = 'now';
let automation = false;
// Fault injection: a validation rule that rejects any write touching this field, until switched off.
let rejectField: string | null = null;
// Fault injection: the next N admitted calls get a 429 with Retry-After in this form.
let throttleNext: { count: number; form: 'seconds' | 'date'; seconds: number } = { count: 0, form: 'seconds', seconds: 1 };
const stats = {
  calls: 0, rejected429: 0, maxPerRollingSecond: 0, recent: [] as number[], byRoute: {} as Record<string, number>,
  webhooksSent: 0, webhooksDropped: 0, apiWrites: 0,
  patchAttempts: 0, // every PATCH that reached us, whatever we answered (200, 412, 400)
  // every request that reached the API, in order of completion: start, end, and for feed reads how many events came back
  // (for an injected 429: `until` = the moment its Retry-After allows the next call)
  // (for a feed read: `after` = the cursor asked for, `lastId` = the last replay id returned, `latest` = newest id that exists)
  trace: [] as { t: number; end: number; route: string; status: number; events?: number; until?: number; after?: number; lastId?: number; latest?: number }[],
};

function newId(type: ObjectType): string {
  return (type === 'Contact' ? '003' : '001') + String(++seq).padStart(12, '0');
}
function stamp(prev?: number): number {
  const now = Date.now();
  return prev !== undefined && now <= prev ? prev + 1 : now;
}

// ---- rate limit: rolling one-second window, like the real cap ----
function admit(route: string): boolean {
  const now = Date.now();
  stats.recent = stats.recent.filter((t) => t > now - 1000);
  if (stats.recent.length >= cap) {
    stats.rejected429++;
    return false;
  }
  stats.recent.push(now);
  stats.calls++;
  stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
  stats.maxPerRollingSecond = Math.max(stats.maxPerRollingSecond, stats.recent.length);
  return true;
}

// ---- writes: apply, log a change event, send the webhook ----
function write(rec: SfRecord, incoming: Record<string, string | null>, actor: string, changeType: 'create' | 'update'): ChangeEvent | null {
  const changed: Record<string, string | null> = {};
  for (const [f, v] of Object.entries(incoming)) if (rec.fields[f] !== v || changeType === 'create') changed[f] = v;
  // Simulated Salesforce automation (A14): a flow re-routes the owner when the city changes.
  if (automation && 'city' in changed && rec.type === 'Contact') changed.owner = 'auto.router@client.example';
  if (Object.keys(changed).length === 0) return null;
  Object.assign(rec.fields, changed);
  rec.lastModifiedDate = stamp(rec.lastModifiedDate);
  rec.lastModifiedBy = actor;
  const n = changes.length + 1;
  const ev: ChangeEvent = {
    replayId: n, eventId: `evt_${n}`, changeId: `chg_${n}`, recordId: rec.id, objectType: rec.type, changeType,
    occurredAt: new Date(rec.lastModifiedDate).toISOString(), changedBy: actor, changedFields: changed,
    ...(rec.portalId ? { portalId: rec.portalId } : {}),
  };
  changes.push(ev);
  if (down) stats.webhooksDropped++; // brief: webhooks sent during the outage may never arrive
  else if (delivery === 'hold') held.push(ev);
  else void deliver(ev);
  return ev;
}

function payload(ev: ChangeEvent, eventId = ev.eventId) {
  const { replayId: _r, ...rest } = ev;
  return { ...rest, eventId };
}

async function deliver(ev: ChangeEvent, eventId = ev.eventId): Promise<void> {
  const body = JSON.stringify(payload(ev, eventId));
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const r = await fetch(WEBHOOK_URL, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-signature': sign(body, SECRET) } });
      if (r.ok) {
        stats.webhooksSent++;
        return;
      }
    } catch {
      /* receiver down: retry, like Salesforce does */
    }
    await new Promise((r) => setTimeout(r, 300 * attempt));
  }
  stats.webhooksDropped++;
}

function validate(type: ObjectType, fields: Record<string, unknown>): string | null {
  const bad = unknownFields(type, fields);
  if (bad.length) return `unknown fields: ${bad.join(', ')}`;
  if (typeof fields.email === 'string' && !fields.email.includes('@')) return 'FIELD_CUSTOM_VALIDATION_EXCEPTION: email must contain @';
  if (rejectField && rejectField in fields) return `FIELD_CUSTOM_VALIDATION_EXCEPTION: ${rejectField} is locked by a validation rule`;
  return null;
}

// ---- record API (counted) ----
async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (down) {
    req.socket.destroy(); // unreachable, not a polite error
    return;
  }
  const route = `${req.method} ${url.pathname.replace(/\/[0-9a-f-]{36}$|\/00[13]\w+$/i, '/:id')}`;
  const entry: (typeof stats.trace)[number] = { t: Date.now(), end: 0, route, status: 0 };
  res.on('finish', () => stats.trace.push({ ...entry, end: Date.now(), status: res.statusCode }));
  if (!admit(route)) return sendJson(res, 429, [{ errorCode: 'REQUEST_LIMIT_EXCEEDED' }], { 'retry-after': '1' });
  if (req.method === 'PATCH') stats.patchAttempts++;
  if (throttleNext.count > 0) {
    throttleNext.count--;
    stats.rejected429++;
    const ra = throttleNext.form === 'date'
      ? new Date(Date.now() + throttleNext.seconds * 1000).toUTCString() // HTTP-date form, 1 s resolution
      : String(throttleNext.seconds);
    entry.until = throttleNext.form === 'date' ? Date.parse(ra) : Date.now() + throttleNext.seconds * 1000;
    return sendJson(res, 429, [{ errorCode: 'REQUEST_LIMIT_EXCEEDED' }], { 'retry-after': ra });
  }
  const actor = TOKENS[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
  if (!actor) return sendJson(res, 401, [{ errorCode: 'INVALID_SESSION_ID' }]);

  const parts = url.pathname.split('/').filter(Boolean); // services data v60.0 ...
  if (parts[3] === 'changes' && req.method === 'GET') {
    const after = Number(url.searchParams.get('after') ?? 0);
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 1000), 2000);
    const events = changes.filter((c) => c.replayId > after).slice(0, limit);
    entry.events = events.length;
    entry.after = after;
    entry.lastId = events.length ? events[events.length - 1].replayId : after;
    entry.latest = changes.length;
    return sendJson(res, 200, { events, latestReplayId: changes.length });
  }
  const type = parts[4];
  if (parts[3] !== 'sobjects' || !isObjectType(type)) return sendJson(res, 404, [{ errorCode: 'NOT_FOUND' }]);

  if (req.method === 'PATCH' && parts[5] === 'Portal_Id__c' && parts[6]) {
    const body = parseJson(await readBody(req)) as Record<string, string | null>;
    const err = validate(type, body);
    if (err) return sendJson(res, 400, [{ errorCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: err }]);
    let rec = [...records.values()].find((r) => r.portalId === parts[6]);
    const created = !rec;
    if (!rec) {
      rec = { id: newId(type), type, portalId: parts[6], fields: {}, lastModifiedDate: 0, lastModifiedBy: actor };
      records.set(rec.id, rec);
    }
    write(rec, body, actor, created ? 'create' : 'update');
    stats.apiWrites++;
    return sendJson(res, created ? 201 : 200, { id: rec.id, created, lastModifiedDate: new Date(rec.lastModifiedDate).toISOString() });
  }

  const rec = records.get(parts[5] ?? '');
  if (!rec || rec.type !== type) return sendJson(res, 404, [{ errorCode: 'NOT_FOUND' }]);
  if (req.method === 'GET') {
    return sendJson(res, 200, { Id: rec.id, ...rec.fields, LastModifiedDate: new Date(rec.lastModifiedDate).toISOString(), LastModifiedById: rec.lastModifiedBy });
  }
  if (req.method === 'PATCH') {
    const since = req.headers['if-unmodified-since'];
    if (typeof since === 'string' && rec.lastModifiedDate > Date.parse(since)) {
      return sendJson(res, 412, [{ errorCode: 'PRECONDITION_FAILED', lastModifiedDate: new Date(rec.lastModifiedDate).toISOString() }]);
    }
    const body = parseJson(await readBody(req)) as Record<string, string | null>;
    const err = validate(type, body);
    if (err) return sendJson(res, 400, [{ errorCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION', message: err }]);
    write(rec, body, actor, 'update');
    stats.apiWrites++;
    return sendJson(res, 200, { id: rec.id, lastModifiedDate: new Date(rec.lastModifiedDate).toISOString() });
  }
  return sendJson(res, 405, [{ errorCode: 'METHOD_NOT_ALLOWED' }]);
}

// ---- control (not counted): the demo plays the sales user and injects faults ----
async function control(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const action = url.pathname.slice('/__control/'.length);
  const body = req.method === 'POST' ? (parseJson(await readBody(req)) as Record<string, any>) : {};
  switch (action) {
    case 'user-edit': {
      // A sales user saves a record in Salesforce. No recordId = create.
      const type = body.objectType as ObjectType;
      let rec = body.recordId ? records.get(body.recordId) : undefined;
      const created = !rec;
      if (!rec) {
        rec = { id: newId(type), type, fields: {}, lastModifiedDate: 0, lastModifiedBy: body.actor };
        records.set(rec.id, rec);
      }
      const ev = write(rec, body.fields, body.actor ?? 'sales.user@client.example', created ? 'create' : 'update');
      return sendJson(res, 200, { id: rec.id, event: ev });
    }
    case 'mode':
      if (typeof body.down === 'boolean') down = body.down;
      if (body.delivery === 'now' || body.delivery === 'hold') delivery = body.delivery;
      if (typeof body.automation === 'boolean') automation = body.automation;
      if (typeof body.cap === 'number') cap = body.cap;
      if (body.throttleNext) throttleNext = { count: 1, form: 'seconds', seconds: 1, ...body.throttleNext };
      if ('rejectField' in body) rejectField = typeof body.rejectField === 'string' ? body.rejectField : null;
      return sendJson(res, 200, { down, delivery, automation, cap, throttleNext, rejectField });
    case 'release': {
      const batch = held.splice(0);
      if (body.order === 'reverse') batch.reverse();
      for (const ev of batch) await deliver(ev); // sequential, so the order is exactly as chosen
      return sendJson(res, 200, { delivered: batch.map((e) => e.eventId) });
    }
    case 'redeliver': {
      const ev = changes.find((c) => c.eventId === body.eventId);
      if (!ev) return sendJson(res, 404, { error: 'no such event' });
      await deliver(ev, body.newEventId ? `${ev.eventId}_redelivery` : ev.eventId);
      return sendJson(res, 200, { ok: true });
    }
    case 'stats':
      return sendJson(res, 200, { ...stats, recent: undefined, cap, down, heldCount: held.length, changeCount: changes.length });
    case 'reset-stats':
      Object.assign(stats, { calls: 0, rejected429: 0, maxPerRollingSecond: 0, recent: [], byRoute: {}, webhooksSent: 0, webhooksDropped: 0, apiWrites: 0, patchAttempts: 0, trace: [] });
      return sendJson(res, 200, { ok: true });
    default: {
      if (action.startsWith('record/')) {
        const rec = records.get(action.slice('record/'.length));
        return rec ? sendJson(res, 200, { ...rec, lastModifiedDate: new Date(rec.lastModifiedDate).toISOString() }) : sendJson(res, 404, {});
      }
      if (action === 'find') {
        const all = [...records.values()].filter((r) => r.portalId === url.searchParams.get('portalId'));
        const rec = all[0];
        return rec ? sendJson(res, 200, { ...rec, count: all.length, lastModifiedDate: new Date(rec.lastModifiedDate).toISOString() }) : sendJson(res, 404, {});
      }
      return sendJson(res, 404, { error: 'unknown control action' });
    }
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const handler = url.pathname === '/health'
    ? async () => sendJson(res, 200, { ok: true })
    : url.pathname.startsWith('/__control/')
      ? () => control(req, res, url)
      : () => api(req, res, url);
  handler().catch((e) => {
    if (!res.headersSent) sendJson(res, 500, { error: String(e) });
  });
});
server.listen(PORT, '127.0.0.1', () => console.log(`fake-salesforce listening on ${PORT} (cap ${cap}/s, fields ${Object.keys(FIELDS).join('/')})`));
