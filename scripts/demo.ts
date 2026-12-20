// One-command demo: `npm install && npm run demo`.
// Starts the fake Salesforce and our service as separate processes, then plays scenarios that check
// the brief's rules against the running system. Prints PASS/FAIL per scenario; exits non-zero on any FAIL.

import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DATA = join(ROOT, 'data', 'demo');
const SF = 'http://127.0.0.1:4710';
const SVC = 'http://127.0.0.1:4720';
const SECRET = 'demo-secret';

rmSync(DATA, { recursive: true, force: true });
mkdirSync(join(DATA, 'logs'), { recursive: true });

// ---------- process helpers ----------
let restarts = 0;
function startProcess(name: string, script: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = createWriteStream(join(DATA, 'logs', `${name}.log`), { flags: 'a' });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);
  return child;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function http(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const sf = (action: string, body?: unknown) => http(body === undefined ? 'GET' : 'POST', `${SF}/__control/${action}`, body).then((r) => r.body);
const metrics = () => http('GET', `${SVC}/metrics`).then((r) => r.body);
const portalRecord = (key: string) => http('GET', `${SVC}/portal/records/${key}`).then((r) => r.body);
const portalEdit = (key: string, changedFields: Record<string, string | null>, editedBy = 'finance.user@client.example') =>
  http('PATCH', `${SVC}/portal/records/${key}`, { editedBy, changedFields });
const portalCreate = (objectType: string, changedFields: Record<string, string | null>, editedBy = 'cs.user@client.example') =>
  http('POST', `${SVC}/portal/records`, { objectType, editedBy, changedFields }).then((r) => r.body.recordKey as string);
const salesEdit = (recordId: string | undefined, objectType: string, fields: Record<string, string | null>, actor = 'sales.user@client.example') =>
  sf('user-edit', { recordId, objectType, fields, actor });
const fieldOf = (rec: any, f: string) => rec?.fields?.find((x: any) => x.field === f)?.value;

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false | null>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
      last = v;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for: ${what} (last: ${String(last)})`);
}
async function waitHealthy(url: string) {
  await waitFor(`${url}/health`, async () => (await fetch(`${url}/health`)).ok, 30_000);
}
async function outboxDrained() {
  return waitFor('outbox empty', async () => {
    const m = await metrics();
    return m.outbox.pending + m.outbox.leased === 0 && m.salesforce_healthy;
  }, 60_000);
}

// ---------- assertions and reporting ----------
const results: { name: string; ok: boolean; detail: string }[] = [];
function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
async function scenario(name: string, fn: () => Promise<string>): Promise<void> {
  process.stdout.write(`\n▶ ${name}\n`);
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`  PASS  ${detail}`);
  } catch (e) {
    results.push({ name, ok: false, detail: (e as Error).message });
    console.log(`  FAIL  ${(e as Error).message}`);
  }
}

// ---------- start ----------
const fake = startProcess('fake-salesforce', 'src/fake-salesforce/server.ts', {
  FAKE_SF_PORT: '4710', WEBHOOK_URL: `${SVC}/webhooks/salesforce`, WEBHOOK_SECRET: SECRET, FAKE_SF_CAP: '100',
});
function startService(rate: number): ChildProcess {
  return startProcess(`service-${restarts++}`, 'src/service.ts', {
    PORT: '4720', DATA_DIR: join(DATA, 'portal-db'), SF_URL: SF, WEBHOOK_SECRET: SECRET, SF_RATE: String(rate),
    WORKERS: '4', PROBE_MS: '500', MAX_BACKOFF_MS: '1000', IDLE_MS: '50', FEED_POLL_MS: '0', LEASE_MS: '10000',
    FEED_PAGE_SIZE: '3', // small pages, so every replay in the demo spans several feed reads
  });
}
let service = startService(20);
await waitHealthy(SF);
await waitHealthy(SVC);
console.log('Fake Salesforce on :4710, Tequity service on :4720. Process logs: data/demo/logs/');

let contactSf = '';
let contactKey = '';

await scenario("1. The brief's story: SF create -> portal fixes city -> SF changes phone; both survive, history names both", async () => {
  const created = await salesEdit(undefined, 'Contact', {
    fullName: 'Asha Rao', phone: '+911111111111', email: 'asha@client.example', city: 'Delhi', owner: 'sales.user@client.example',
  });
  contactSf = created.id;
  contactKey = await waitFor('portal shows the Salesforce create', async () => (await http('GET', `${SVC}/portal/lookup?sfId=${contactSf}`)).body?.record_key);
  check((await portalEdit(contactKey, { city: 'Noida' })).status === 200, 'portal edit failed');
  await waitFor('Salesforce shows city Noida', async () => (await sf(`record/${contactSf}`)).fields.city === 'Noida');
  await salesEdit(contactSf, 'Contact', { phone: '+919876543210' });
  const rec = await waitFor('portal shows the new phone', async () => {
    const r = await portalRecord(contactKey);
    return fieldOf(r, 'phone') === '+919876543210' ? r : null;
  });
  check(fieldOf(rec, 'city') === 'Noida', `city should still be Noida, got ${fieldOf(rec, 'city')}`);
  check((await sf(`record/${contactSf}`)).fields.city === 'Noida', 'Salesforce city should still be Noida');
  const cityBy = rec.history.find((h: any) => h.field === 'city' && h.value === 'Noida' && h.outcome === 'applied')?.actor;
  const phoneBy = rec.history.find((h: any) => h.field === 'phone' && h.value === '+919876543210')?.actor;
  check(cityBy === 'finance.user@client.example', `city author should be the finance user, got ${cityBy}`);
  check(phoneBy === 'sales.user@client.example', `phone author should be the sales user, got ${phoneBy}`);
  const oldCity = rec.history.find((h: any) => h.field === 'city' && h.value === 'Delhi');
  check(oldCity, 'the earlier city (Delhi) must stay in history');
  return 'portal & Salesforce: city=Noida (finance.user), phone=+919876543210 (sales.user); Delhi still in history';
});

await scenario('2. Duplicate webhook: same eventId twice, then the same change under a NEW eventId; plus an unsigned webhook', async () => {
  const { event } = await salesEdit(contactSf, 'Contact', { phone: '+912222222222' });
  await waitFor('phone applied', async () => fieldOf(await portalRecord(contactKey), 'phone') === '+912222222222');
  const before = (await metrics()).inbound.duplicates;
  await sf('redeliver', { eventId: event.eventId });
  await sf('redeliver', { eventId: event.eventId, newEventId: true });
  const rec = await portalRecord(contactKey);
  const rows = rec.history.filter((h: any) => h.field === 'phone' && h.value === '+912222222222');
  const after = (await metrics()).inbound.duplicates;
  check(rows.length === 1, `expected 1 history row for the change, got ${rows.length}`);
  check(after - before === 1, `expected 1 eventId duplicate counted, got ${after - before}`);
  const forged = await http('POST', `${SVC}/webhooks/salesforce`, { ...event, changedFields: { owner: 'attacker@evil.example' } }, { 'x-signature': 'deadbeef' });
  check(forged.status === 401, `unsigned webhook should get 401, got ${forged.status}`);
  return 'same eventId -> 200 + no change; new eventId, same changeId -> no second history row; bad signature -> 401';
});

await scenario('3. Out of order: an older webhook arrives after a newer one', async () => {
  await sf('reset-stats');
  await sf('mode', { delivery: 'hold' });
  await salesEdit(contactSf, 'Contact', { city: 'Pune' }); // older
  await sleep(20);
  await salesEdit(contactSf, 'Contact', { city: 'Chennai' }); // newer
  await sf('release', { order: 'reverse' }); // Chennai first, then Pune
  await sf('mode', { delivery: 'now' });
  const rec = await waitFor('both events processed', async () => {
    const r = await portalRecord(contactKey);
    return r.history.some((h: any) => h.value === 'Pune') && r.history.some((h: any) => h.value === 'Chennai') ? r : null;
  });
  await sleep(500);
  const pune = rec.history.find((h: any) => h.field === 'city' && h.value === 'Pune');
  check(fieldOf(rec, 'city') === 'Chennai', `current city should be Chennai, got ${fieldOf(rec, 'city')}`);
  check(pune.outcome === 'superseded', `Pune should be kept as superseded, got ${pune.outcome}`);
  check((await sf('stats')).apiWrites === 0, 'nothing should be written back to Salesforce');
  return 'current = Chennai (newer occurredAt); Pune kept in history as superseded; 0 writes back to Salesforce';
});

await scenario('4. Loop: our own update comes back and is not sent again; automation that changes a field WE sent, in the same save, is applied', async () => {
  // We send city AND owner; Salesforce automation overrides the owner in the same save. Salesforce's
  // HTTP answer reaches us BEFORE the webhook (held back here), which is the order that used to make
  // the worker re-send forever: the answer says "owner = what you sent", the webhook says otherwise.
  await sf('mode', { automation: true, delivery: 'hold' });
  await sf('reset-stats');
  await portalEdit(contactKey, { city: 'Kochi', owner: 'finance.user@client.example' });
  await waitFor('Salesforce has Kochi', async () => (await sf(`record/${contactSf}`)).fields.city === 'Kochi');
  await outboxDrained(); // the HTTP answer arrived and was recorded first
  await sf('release', {});
  await sf('mode', { delivery: 'now' });
  const rec = await waitFor('automation owner reached the portal', async () => {
    const r = await portalRecord(contactKey);
    return fieldOf(r, 'owner') === 'auto.router@client.example' ? r : null;
  });
  await outboxDrained();
  await sleep(1500); // give a loop time to show itself
  const stats = await sf('stats');
  const after = await portalRecord(contactKey);
  const city = after.fields.find((f: any) => f.field === 'city');
  const owner = after.fields.find((f: any) => f.field === 'owner');
  const echoes = after.history.filter((h: any) => h.field === 'city' && h.value === 'Kochi' && h.outcome === 'echo').length;
  await sf('mode', { automation: false });
  check(stats.patchAttempts === 1, `exactly one PATCH attempt expected, got ${stats.patchAttempts}`);
  check(stats.apiWrites === 1, `exactly one write to Salesforce expected, got ${stats.apiWrites}`);
  check(echoes === 1, `exactly one echo row for Kochi expected, got ${echoes}`);
  check(city.cur_actor === 'finance.user@client.example', `city author must stay the finance user, got ${city.cur_actor}`);
  check(owner.value === 'auto.router@client.example' && owner.sf_value === 'auto.router@client.example', 'portal and baseline must hold the automation owner');
  check(rec.history.some((h: any) => h.field === 'owner' && h.value === 'auto.router@client.example' && h.outcome === 'applied'), 'automation owner applied as a Salesforce change');
  check(after.history.some((h: any) => h.field === 'owner' && h.value === 'finance.user@client.example' && h.source === 'portal'), 'the portal owner edit stays in history');
  return 'city + owner sent in 1 PATCH; answer before webhook; exactly 1 echo row for city; automation owner applied and the baseline agrees (no re-send loop)';
});

let acmeKey = '';
await scenario('5. 6-hour outage in miniature: Salesforce down, portal edits queue, service KILLED and restarted, work survives and drains', async () => {
  await sf('mode', { down: true });
  await portalEdit(contactKey, { city: 'Goa' });
  acmeKey = await portalCreate('Customer', { name: 'Acme Traders', status: 'Active', owner: 'cs.user@client.example' });
  await salesEdit(contactSf, 'Contact', { phone: '+913333333333' }); // sales keeps working; this webhook is lost
  const m1 = await waitFor('worker tried and failed', async () => {
    const m = await metrics();
    return !m.salesforce_healthy && m.outbox.max_attempts >= 1 ? m : null;
  });
  service.kill('SIGKILL'); // a crash, not a clean shutdown
  await sleep(500);
  service = startService(20);
  await waitHealthy(SVC);
  const m2 = await metrics();
  check(m2.outbox.pending + m2.outbox.leased >= 2, `pending calls must survive the restart, found ${m2.outbox.pending + m2.outbox.leased}`);
  check(m2.outbox.max_attempts >= 1, 'attempt count must survive the restart');
  check(!m2.salesforce_healthy, 'a restarted service must start in recovery mode, not draining');
  await sf('reset-stats');
  await sf('mode', { down: false });
  await outboxDrained();
  const sfContact = await sf(`record/${contactSf}`);
  const acme = await waitFor('Acme in Salesforce', () => sf(`find?portalId=${acmeKey}`).then((r) => (r?.id ? r : null)));
  const rec = await waitFor('missed Salesforce phone arrived via feed replay', async () => {
    const r = await portalRecord(contactKey);
    return fieldOf(r, 'phone') === '+913333333333' ? r : null;
  });
  type T = { t: number; end: number; route: string; events?: number; after?: number; lastId?: number; latest?: number };
  const trace: T[] = [...(await sf('stats')).trace].sort((a: any, b: any) => a.t - b.t);
  const isFeed = (x: { route: string }) => x.route.startsWith('GET') && x.route.endsWith('/changes');
  // The EARLIEST write to start (the trace is in order of completion, so sort by start time).
  const firstPatchStart = Math.min(...trace.filter((x) => x.route.startsWith('PATCH')).map((x) => x.t));
  // Every feed read that finished before the first write started. They must form one unbroken
  // chain (each read starts where the previous one ended: no page skipped) that reaches the newest
  // change Salesforce had (the end of the feed).
  const reads = trace.filter((x) => isFeed(x) && x.end <= firstPatchStart);
  const gaps = reads.slice(1).filter((x, i) => x.after !== reads[i].lastId);
  const last = reads[reads.length - 1];
  check(sfContact.fields.city === 'Goa', `Salesforce city should be Goa, got ${sfContact.fields.city}`);
  check(acme.fields.name === 'Acme Traders', 'portal-created customer should exist in Salesforce');
  check(acme.count === 1, `Acme must exist exactly once in Salesforce, found ${acme.count}`);
  check(isFeed(trace[0]), `the first call after the outage must be a feed read (trace: ${trace.slice(0, 4).map((x) => x.route).join(', ')})`);
  check(Number.isFinite(firstPatchStart) && reads.length >= 2, `the replay should span several pages before the first write, read ${reads.length}`);
  check(gaps.length === 0, `feed pages were skipped: ${gaps.map((g) => `read from ${g.after}`).join(', ')}`);
  check(last.lastId! >= last.latest!, `the replay stopped at change ${last.lastId} of ${last.latest} before the first write`);
  check(fieldOf(rec, 'city') === 'Goa', 'portal city should be Goa');
  const replayed = reads.reduce((s, x) => s + (x.events ?? 0), 0);
  return `before kill: ${m1.outbox.pending + m1.outbox.leased} open rows, after restart: ${m2.outbox.pending + m2.outbox.leased} (attempts kept, recovery mode); before the first write the replay read ${reads.length} contiguous pages (${replayed} events, up to change ${last.lastId} of ${last.latest}); city=Goa in Salesforce, Acme exactly once, lost webhook recovered`;
});

await scenario('6. Rate cap: the code enforces the cap it is given (5/s here); no rolling second above it; a 429 pauses every call', async () => {
  service.kill('SIGKILL');
  await sleep(500);
  service = startService(5);
  await waitHealthy(SVC);
  await sf('mode', { cap: 5 });
  await sf('reset-stats');
  const t0 = Date.now();
  for (let i = 1; i <= 15; i++) await portalCreate('Customer', { name: `Bulk Customer ${i}`, status: 'Prospect', owner: 'cs.user@client.example' });
  await outboxDrained();
  const took = (Date.now() - t0) / 1000;
  const stats = await sf('stats');
  check(stats.apiWrites === 15, `15 creates expected, got ${stats.apiWrites}`);
  check(stats.maxPerRollingSecond <= 5, `max calls in a rolling second was ${stats.maxPerRollingSecond}`);
  check(stats.rejected429 === 0, `429s seen: ${stats.rejected429}`);
  check(took >= 14 / 5, `15 calls at 5/s need >= 2.8 s, took ${took.toFixed(1)} s`);

  // Salesforce answers one call with 429 and Retry-After as an HTTP-date (the form that used to give
  // NaN). Three independent records are queued, so only a GLOBAL pause keeps the other two waiting:
  // each row's own retry delay would not stop them.
  await sf('reset-stats');
  await sf('mode', { throttleNext: { count: 1, form: 'date', seconds: 2 } });
  const extra: string[] = [];
  for (let i = 1; i <= 3; i++) extra.push(await portalCreate('Customer', { name: `After 429 #${i}`, status: 'Prospect', owner: 'cs.user@client.example' }));
  await outboxDrained();
  const s2 = await sf('stats');
  await sf('mode', { cap: 100 });
  const trace: { t: number; status: number; until?: number }[] = [...s2.trace].sort((a: any, b: any) => a.t - b.t);
  const i429 = trace.findIndex((x) => x.status === 429);
  const hit = trace[i429];
  const next = trace[i429 + 1];
  const gap = hit && next ? next.t - hit.t : -1;
  check(i429 >= 0 && hit.until !== undefined, 'the injected 429 should have been hit');
  // Checked against the deadline the header actually advertised (an HTTP-date has 1 s resolution,
  // so it lies 1-2 s ahead), not a fixed minimum, and with no tolerance: both times come from the
  // fake's clock, and the client waits until that exact moment.
  check(next && next.t >= hit.until!, `after a 429 with an HTTP-date Retry-After, NO call may start before ${new Date(hit.until!).toISOString()}; the next one started ${next ? hit.until! - next.t : '?'} ms early`);
  for (const k of extra) check((await sf(`find?portalId=${k}`))?.count === 1, 'every throttled create must land exactly once after the pause');
  return `15 calls in ${took.toFixed(1)} s, max ${stats.maxPerRollingSecond} in any rolling second, 0 x 429; an injected 429 (HTTP-date Retry-After) held ALL 3 queued records for ${gap} ms, then each landed once`;
});

await scenario('7. Race: a queued portal edit is beaten by a NEWER Salesforce edit; both sides converge on the Salesforce value', async () => {
  service.kill('SIGKILL');
  await sleep(500);
  service = startService(20);
  await waitHealthy(SVC);
  await sf('mode', { down: true });
  await portalEdit(contactKey, { city: 'Surat' }); // queued, cannot reach Salesforce
  await waitFor('worker hit the outage', async () => !(await metrics()).salesforce_healthy);
  await sleep(50);
  await salesEdit(contactSf, 'Contact', { city: 'Indore' }); // newer, its webhook is lost
  await sf('reset-stats');
  await sf('mode', { down: false });
  await outboxDrained();
  await sleep(500);
  const rec = await portalRecord(contactKey);
  const sfCity = (await sf(`record/${contactSf}`)).fields.city;
  const stats = await sf('stats');
  check(fieldOf(rec, 'city') === 'Indore', `portal city should be Indore, got ${fieldOf(rec, 'city')}`);
  check(sfCity === 'Indore', `Salesforce city should be Indore, got ${sfCity}`);
  check(stats.patchAttempts === 0, `the stale Surat must never even be attempted, saw ${stats.patchAttempts} PATCH attempts`);
  check(rec.history.some((h: any) => h.field === 'city' && h.value === 'Surat' && h.actor === 'finance.user@client.example'), 'Surat edit must stay in history');
  return 'both sides = Indore; the stale queued value was never attempted (0 PATCH calls); the Surat edit is kept in history';
});

await scenario('8. Quarantine: Salesforce rejects a portal edit (validation rule); it stays parked, even when Salesforce news arrives; the replay itself delivers it once the rule is lifted', async () => {
  // A Salesforce validation rule (switchable in the fake) rejects any write to email.
  await sf('mode', { rejectField: 'email' });
  await portalEdit(contactKey, { email: 'asha.rao@client.example' });
  await waitFor('row quarantined', async () => (await metrics()).outbox.quarantined >= 1);
  const parked = (await http('GET', `${SVC}/admin/quarantine`)).body.find((r: any) => r.status === 'quarantined');
  check(/locked by a validation rule/.test(parked?.last_error ?? ''), `Salesforce's error must be stored, got: ${parked?.last_error}`);
  const before = (await sf('stats')).patchAttempts;
  // Salesforce news for the same contact (a sales user changes the phone) must not re-send the parked email.
  await salesEdit(contactSf, 'Contact', { phone: '+914444444444' });
  await waitFor('the sales phone reached the portal', async () => fieldOf(await portalRecord(contactKey), 'phone') === '+914444444444');
  await sleep(1500);
  check((await sf('stats')).patchAttempts === before, 'a parked value must not be retried, not even after Salesforce news about the record');
  // The client lifts the rule; an operator replays the quarantine. The value was NOT edited again:
  // only the replay can deliver it.
  await sf('mode', { rejectField: null });
  const replay = (await http('POST', `${SVC}/admin/quarantine/replay`)).body;
  check(replay.requeued === 1, `the replay should re-queue the parked row, got ${JSON.stringify(replay)}`);
  await waitFor('Salesforce has the email from the replay', async () => (await sf(`record/${contactSf}`)).fields.email === 'asha.rao@client.example');
  await outboxDrained();
  const m = await metrics();
  check(m.outbox.quarantined === 0, `nothing should stay quarantined after the replay, found ${m.outbox.quarantined}`);
  return `parked with "${parked.last_error.slice(0, 70)}..."; 0 retries while parked (also after a Salesforce edit to the contact); rule lifted + replay ${JSON.stringify(replay)} -> Salesforce has the email, 0 left parked`;
});

// ---------- summary ----------
service.kill('SIGKILL');
fake.kill('SIGKILL');
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} scenarios passed.`);
if (failed.length) console.log(`Failed: ${failed.map((f) => f.name.split('.')[0]).join(', ')}. See data/demo/logs/ for process logs.`);
process.exit(failed.length ? 1 : 0);
