# Two-way sync of customers and contacts: Salesforce ↔ Tequity portal

Status: design for Round 1, with a runnable TypeScript demo in this repository (`npm install && npm run demo`).
Brief: [`docs/problem-statement.md`](problem-statement.md).

Each rule below names the file that implements it, so a teammate can check the doc against the code.

---

## 1. Assumptions, and the questions I would ask before locking the design

Each line gives the assumption I built on, the question I would put to the client, and what changes if the answer goes the other way.

| # | Assumption I built on | Question for the client | If the answer goes the other way |
|---|---|---|---|
| A1 | **Peak edit rate:** portal 10 edits/s and Salesforce 5 edits/s. **Quiet hour:** 1/s and 0.5/s. | What are the real peak and quiet-hour edit rates on each side? | The outage drain time scales linearly (section 10). At 2× the rate, the drain is about 2× longer. Near 40 portal edits/s the live load alone takes half the 80 req/s budget, and we would ask for a larger API allocation. |
| A2 | **A webhook carries only the changed fields**, as in the sample. | Does a webhook carry only the changed fields, or the full record? | Set `WEBHOOK_PAYLOAD=full` (built and tested; R5). Each field is compared with the last value we know Salesforce held (`sf_value`). An equal value is "not changed by Salesforce": no history row, and a newer portal edit survives. It does prove Salesforce still held that value at that time, so the baseline time moves on and a Salesforce-owned current value is re-dated; without that, an older event arriving late could win. In `changed` mode this comparison must NOT run: Salesforce A→B→A delivered out of order would drop the last A. |
| A3 | **A replayable change feed exists**, modelled on Salesforce Change Data Capture (CDC). It holds field-level events in order, each with a replay id, and keeps them about 3 days. | Can we read the changes made during a 6-hour outage, with the actor and every intermediate value? Is CDC (or a similar feed) licensed and enabled for Contact and Account? | If only a "what changed since" snapshot exists (getUpdated returns ids, then we read each record), **current values still converge** through the three-way compare in R8. But intermediate values and their actors from inside the outage are lost. The brief counts lost history as a lost change, so we would report it as a known gap. |
| A4 | **Two portal users editing the same field:** saves to one record are serialised by a row lock and the later save wins. Both edits stay in history. Salesforce receives only the winning value. The losing user sees the winner the next time the record loads. | Should the second user be warned ("someone changed this since you opened it")? | Add an expected-version check on save that returns 409 for a stale save. This is a UI change, and a visual UI is out of scope this weekend. |
| A5 | **Portal edit time and actor:** the time is taken from the **Postgres clock** (`clock_timestamp()`) inside the save transaction, after locking the record. It is never the browser's clock. The actor is the authenticated user of the session (`editedBy`). | Is there an existing audit identity we must use, such as an employee id rather than an email? | Only the value stored in `actor` changes. The ordering rule does not change. |
| A6 | **Clock skew:** Salesforce `occurredAt` and our Postgres clock are both NTP-synced to within about 1 second. | How far can Salesforce's event clock be from the real time? | If skew can be larger, cross-system ordering inside the skew window is a deterministic guess, not proof of real order. We would widen the "concurrent edit" flag to that window and report those cases for review. The echo window (R7: 15 s before, 2 s after the event) is sized from this skew plus the 10 s call timeout and widens with it. |
| A7 | **Exact-time ties go to the portal** (`source_priority`: portal 2, Salesforce 1). The last tie-break is the event key, so every node picks the same winner. | On an exact tie, which system is the master? | Swap one constant, `PRIORITY` in `src/core/order.ts`. |
| A8 | **City is a Contact field.** The brief's field list puts city only on contacts, although the story says the finance user corrects a customer's "billing city". | Is city on Customer, on Contact, or both? | Add one field to `FIELDS.Customer`. No rule changes. |
| A9 | **A unique external id field `Portal_Id__c`** exists, or may be added, on Contact and Account. Portal-created records are sent with an **upsert by external id**, which can be repeated safely. | Salesforce "stays as it is": may we add one external-id field? | Before retrying a create whose outcome is unknown (a timeout), search Salesforce for the record (one extra API call per uncertain create), and create it only if it is not found. A partial-match search risks attaching to the wrong record, so we would add a manual review queue. |
| A10 | **Conditional update:** the record update accepts `If-Unmodified-Since` and answers 412 if the record changed after that time. Salesforce's REST API documents this header for PATCH. The real header has 1-second precision; the fake uses milliseconds. | Confirm the header's behaviour and precision in the client's org. | Without it, the "Salesforce changed it while we were sending" race is closed only by the convergence repair (R9): SF may briefly hold the losing value, then gets the winner. |
| A11 | **Our writes return the record's new modified time** (the fake returns `lastModifiedDate`). | The real PATCH returns 204 with no body. Do we read the time back with one GET, or use the composite API? | One extra read per write, which halves the usable write budget during a drain. Alternative: wait for our own echo, which costs no extra call. |
| A12 | **Webhooks are signed:** `X-Signature` = HMAC-SHA256 of the raw body, with a shared secret, over HTTPS. | What authentication can the client's Salesforce send: HMAC, OAuth client credentials, or mTLS? | Swap the check in `src/inbound/signature.ts`. It stays the first thing the endpoint does, before parsing. |
| A13 | **We add two fields to the webhook:** `changeId` (a stable id for the change, kept when Salesforce redelivers under a new `eventId`) and `changeType` (`create` or `update`). | Does the client's webhook carry a stable change id, such as the CDC transaction key plus sequence number? | **What the code does today without `changeId`:** it falls back to `eventId` (`parseEvent` in `webhook.ts`), so a redelivery under a new `eventId` adds a second, fictional history row; the current value is still right. If the answer is no, we would switch the key to (recordId, occurredAt, field, value). That can merge two real edits that set the same value in the same millisecond, which is rare, and we would state it as a limit. `changeId` is also the R1 tie-break key for Salesforce events, because `eventId` changes on redelivery. |
| A14 | **Salesforce automation** (flows or triggers) may change extra fields in the same transaction as our update. Our own webhooks arrive as the integration user. | Which automations touch these fields, and do they run for the integration user? | Nothing changes. Echo detection is per field and per value (R7), so automation-added fields are applied as normal Salesforce changes. |
| A15 | **Webhook latency from Salesforce:** 5 s or less at p99. | What delivery latency does Salesforce promise, and how often does it retry? | The 30-second budget (section 10) shrinks by the extra delay. At more than 25 s it no longer closes, and we would page on inbound lag. |

**Further questions, closed for this weekend with a default:**
- **Initial load of the 5M existing records.**
  - How are records matched (by Salesforce id or by email), and who resolves duplicates?
  - Default: assume both copies are already linked by Salesforce id.
  - If not: a one-off matching job before the sync starts (Salesforce id first, then email, with a review queue for ties). No sync rule changes; the job sets `sf_id` and the baselines.
- **Audit retention.**
  - How long must field history be kept (for example 7 years for finance)?
  - Default: forever. The table is append-only, so it would be partitioned by month.
  - If there is a limit: drop whole monthly partitions older than it. Nothing else reads old history.
- **The integration user's own Salesforce limits.**
  - Is the 100 req/s shared with other integrations of the client?
  - Default: we run at 80/s. If the cap is shared, we would agree a split.
  - If shared: `SF_RATE` drops to our share, and the outage drain in section 10 grows in proportion (at 40/s it more than doubles).
- **Failed portal edits.**
  - Who is told, and how, when Salesforce rejects a portal edit for a validation rule (quarantine, R10)?
  - Default: a metric plus a list for operations (`GET /admin/quarantine`) and a replay (`npm run replay-quarantine`).
  - If the portal user must be told: show the quarantine reason on the record in the portal. A UI change, no sync rule changes.
- **Our write's latency to Salesforce (A16, new).**
  - Default: a write takes 300 ms on average and under 1 s at p99.
  - If p99 is higher, the 30-second budget in section 11 loses that difference one for one.

---

## 2. The systems, who calls whom, the network boundary, and each interface

```
 Sales user                                   Finance / customer-success user
     | uses                                               | uses
     v                                                    v
 Salesforce CRM  (their app, their DB)         Tequity portal API  (POST/PATCH /portal/...)
     |                                                    |
     |  (A) webhook, HTTPS POST, HMAC-signed              |  same process
     +----------------------------------------->  webhook endpoint ----+
     |                                                                 |  writes
     |  (C) change feed read, HTTPS GET  (catch-up only)               v
     <-----------------------------------------+  sync worker <--> Postgres
     |                                            |                (field_state, field_history,
     |  (B) record API, HTTPS PATCH (upsert/update)|                 outbox, processed_events,
     <-----------------------------------------+  |                 sync_state)
     |          paced at 80 req/s (cap 100)        |
                       ===== public internet, HTTPS only =====
```

**One service, two roles.** The webhook endpoint and the sync worker run in one Node process (`src/service.ts`), because one process is simplest to run and restart.
- They never call each other in memory. **The only thing that crosses between them is Postgres rows:**
  - the endpoint and the portal API write `field_state`, `field_history` and `outbox`;
  - the worker reads `outbox` and `field_state`.
- So they can be split into two deployments later without changing a rule.
- The worker is the only component that calls Salesforce, which makes it the one place that enforces the cap.

**Interface on the Salesforce side (inbound to us).**
- `POST /webhooks/salesforce`. The body is the sample payload plus `changeId` and `changeType` (A13).
- `X-Signature` is checked first (`src/inbound/signature.ts`).
- Replies:
  - `200`: accepted, also for a duplicate, so Salesforce stops retrying;
  - `401`: bad signature;
  - `400`: unknown object or field;
  - `500` / `503`: we could not store it, so Salesforce should retry.
- **The webhook is acknowledged only after the change is committed to Postgres.**

**Interface on the Salesforce side (outbound from us; it counts against the cap).**
- `PATCH /sobjects/{type}/Portal_Id__c/{portalUuid}`: upsert a portal-created record (A9).
- `PATCH /sobjects/{type}/{sfId}` with `If-Unmodified-Since`: update (A10).
- `GET /sobjects/{type}/{sfId}`: re-read, only after a 412 that the feed cannot explain.
- `GET /changes?after={replayId}&limit=1000`: the change feed (A3).
- We authenticate as one **integration user** (`integration@tequity.portal`). Every write we make comes back on webhooks with that `changedBy`.

**Interface on the portal side.**
- `POST /portal/records`: create.
- `PATCH /portal/records/{recordKey}`: edit, the brief's "sample portal edit".
- `GET /portal/records/{recordKey}`: current values plus history.
- `GET /metrics`.
- `GET /admin/quarantine` (parked rows with Salesforce's error) and `POST /admin/quarantine/replay`.
- The portal API is our own backend, so it reads the actor from the session. The demo passes `editedBy` in the body, as in the sample.

**Field mapping.** The names are the same on both sides for this exercise (`src/core/fields.ts`):
- Customer (Salesforce Account): `name`, `status`, `owner`.
- Contact: `fullName`, `phone`, `email`, `city`, `owner`, `customerId`.
- `customerId` holds the **customer's Salesforce id** on the wire. In Postgres it holds the customer's `record_key`, translated at the edge.

---

## 3. The subproblems, in the order I would build them

Riskiest first. Each later step depends on the earlier ones being right, and the risky ones are where data gets lost silently.

1. **Per-field "current value" plus history (R1, R2, R6).**
   - Every other rule (duplicates, order, loops, outage) is a call into this one function.
   - If it is wrong, edits disappear without an error.
   - So it is built and unit-tested first, before any network code: `src/core/applyChange.ts`, `test/applyChange.test.ts`.
2. **Convergence of the two copies (R9).**
   - The quiet failure mode of two-way sync is each side ending on a *different* winner: a queued portal value sent after Salesforce already moved on.
   - Decided early because it shapes the outbox: we store "this record needs syncing", **not** "send this value".
3. **Inbound idempotency and order (R3, R4).**
   - Duplicates, redelivery under a new id, out-of-order events, and an update before its create.
   - They need nothing beyond step 1, plus a unique key.
4. **Loop stop (R7).** It needs steps 1 and 2: an echo is recognised by comparing values with what we sent.
5. **A durable outbox with leases and retries (R10).** Pending work must survive a crash. Each failure class (429, 5xx, timeout, 412, 400) needs a defined outcome.
6. **Outage recovery (R8, section 10).** Feed replay from a checkpoint, and the three-way compare for snapshot reads.
7. **Rate control and capacity (R11).** It is low risk to build, but the numbers must close: the 30 s budget and the 6-hour drain.
8. **Security and observability (R12, section 11).**

**Components appear only when a subproblem needs one:**
- the worker comes with step 2/5;
- the pacer with step 7;
- the feed reader with step 6;
- nothing else.

---

## 4. The data we store

Postgres. The schema is `src/db/schema.sql`; the demo runs it on PGlite, which is Postgres compiled to WASM, so the same SQL runs on a Postgres server.

| Table | One row per | Key columns | Why |
|---|---|---|---|
| `records` | customer or contact | `record_key` (our uuid, also `Portal_Id__c`), `object_type`, `sf_id` (unique, null until Salesforce knows it), `sf_modstamp` (latest Salesforce change time we know), `is_placeholder` | Maps ids across both systems. `sf_modstamp` feeds `If-Unmodified-Since`. |
| `field_state` | (record, field) | **current:** `value`, `cur_at`, `cur_priority`, `cur_event_key`, `cur_actor`, `cur_source`. **Salesforce baseline:** `sf_value`, `sf_at`, `sf_key`, `sf_known`, `sf_provisional`. | The current value, and why it won. What Salesforce holds, used for the three-way compare and convergence. The baseline is ordered by (`sf_at`, `sf_key`) like R1. `sf_provisional` marks a baseline set from our own write's HTTP response (R7). |
| `outbound_sends` | value we planned to send, per field and attempt | `record_key`, `field`, `value`, `attempt_id`, `status` (`planned` / `sent` / `failed`), `sent_at`. Written as `planned` while planning; set to `sent` right before the request leaves; `failed` after a 400, 412 or 429. | Echo detection (R7). Only `sent` values near the event's time count. It keeps **every** sent value, not only the last: two portal edits can leave one after the other, and their echoes can come back in either order. |
| `field_history` | received edit × field | `value`, `actor`, `source`, `occurred_at`, `received_at`, `event_key`, `change_id`, `outcome` (`applied` / `superseded` / `echo`), `approx_time`, `replaced_by`. Unique key on (`source`, `change_id`, `field`). | Append-only. "Who changed the phone, who changed the city" is a query. Losers are kept. The one update ever made: `replaced_by` on a snapshot row once the real event explains it (R8). |
| `processed_events` | webhook `eventId` | `event_id` PK, `received_at` | Fast duplicate check. The unique key in `field_history` is the permanent guard. |
| `outbox` | record that needs a Salesforce write | `status` (`pending` / `leased` / `acked` / `quarantined` / `retired`), `attempts`, `next_attempt_at`, `lease_until`, `attempt_id`, `sent_fields`, `last_error`. Partial unique index: **at most one open row per record**. | The durable "work to do". It survives restarts. One open row per record gives coalescing and one in-flight call per record. |
| `sync_state` | key | `feed_replay_id` | The change-feed checkpoint, committed with each page. |

**Retention** (an hourly job, `prune()` in `src/db/housekeeping.ts`):
- `processed_events`: 7 days, longer than Salesforce's retry window and the 3-day feed.
- `outbound_sends`: 7 days. Echoes arrive within seconds; a feed replay within 3 days.
- `outbox` rows that are `acked` or `retired`: 7 days, for debugging. Open and quarantined rows are never pruned.
- `field_history` and `field_state`: never. History is the audit trail.

**Size at 5M records.**
- `field_state` holds about 5M × 4.5 average fields ≈ 23M rows, or about 3–4 GB with indexes.
- `field_history` has one row per **field** per received edit, plus one per echoed field. At a sustained peak (10 portal + 5 Salesforce edits/s, 10 echoes/s), with 1.5 fields per edit: 25 × 1.5 × 86,400 ≈ **3.2M rows a day**. That is an upper bound, because a real day has quiet hours. It is partitioned by month.
- `outbox` holds only open work: during the outage peak that is 216k rows; normally a few hundred.

---

## 5. The inbound path: webhook to our database

Code: `handleWebhook` and `applySalesforceEvent` in `src/inbound/webhook.ts`, which call `applyChange` in `src/core/applyChange.ts`. The feed replay calls `applySalesforceEvent` too.

1. **Verify the signature** over the raw bytes. Return 401 on mismatch, before any parsing (R12).
2. **Parse and validate.** `objectType` must be Customer or Contact. The fields must be in the allow-list for that object (`src/core/fields.ts`). `occurredAt` must be a valid time. Return 400 otherwise.
3. **Open one transaction:**
   1. Run `INSERT INTO processed_events(event_id) ON CONFLICT DO NOTHING`. If no row was inserted, this is a **duplicate**: commit and return 200 (R3).
   2. Find the record by `sf_id`. If it is unknown, create a **placeholder** record (R4). For a Contact, translate `customerId` (a Salesforce id) into the customer's `record_key`, creating a customer placeholder if needed.
   3. Process each field in `changedFields`:
      - **Full-record payloads only (R5):** a field equal to the Salesforce baseline is not an edit (`observeUnchanged`).
      - **Echo check (R7):** `changedBy` is the integration user **and** the value matches a value we actually sent for that field (`outbound_sends`, status `sent`), sent between 15 s before and 2 s after `occurredAt`. Then it is an echo: move the Salesforce baseline forward, write a history row with outcome `echo`, and leave the current value as it is.
      - **Otherwise:** call `applyChange`, which writes history and applies the change only if R1 says it wins. The R1 key is the stable `changeId`.
   4. Raise `records.sf_modstamp` to `occurredAt` if that is later.
   5. **Convergence check (R9):** for every field of the record whose current value differs from the Salesforce baseline, make sure an open outbox row exists.
4. Commit, then return 200.

Nothing reaches the network until the commit. A crash before the commit means Salesforce gets no 200 and redelivers.

## 6. The outbound path: portal edit to the Salesforce API

Code: `src/portal/portalApi.ts`, `src/outbound/worker.ts`, `src/outbound/pacer.ts`, `src/outbound/salesforceClient.ts`.

**The save, in one transaction:**
1. Lock the record row with `SELECT … FOR UPDATE`.
2. Read the version time with `date_trunc('milliseconds', clock_timestamp())`. That is the database clock, after the lock (A5). The event key is `portal:<19-digit sequence>` from `portal_save_seq`, also taken after the lock, so two saves to one record in the same millisecond keep their real order. (A random id here let the earlier save win half the time.)
   - The save is validated first: at least one field, fields on the allow-list, and a `customerId` that is the id of an existing customer, checked in the same transaction.
3. For each field:
   - write a history row;
   - apply R1; normally the portal edit is the newest and wins;
   - if the current value now differs from the Salesforce baseline, run `INSERT INTO outbox … ON CONFLICT (record_key) WHERE status IN ('pending','leased') DO NOTHING`.
4. Commit, then return 200 to the portal user.

The edit is now safe on disk, even if Salesforce is down.

**The worker loop** (concurrency N; 32 in production, 4 in the demo):
1. **Recover:** rows still `leased` after `lease_until` go back to `pending`.
2. **Claim:** run `UPDATE outbox SET status='leased', lease_until=now()+30s, attempt_id=… WHERE id = (SELECT id … WHERE status='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`. Rows that are due longest go first.
3. **Plan, which is the recheck (R9):** read `field_state` and work out the fields whose **current** value differs from the Salesforce baseline.
   - If there are none, mark the row `acked` with no call. Another path already converged it.
   - If this is a Contact whose customer has no `sf_id` yet, defer it for 1 s; the customer's own row goes first.
   - Write the planned values to `outbound_sends` as `planned`.
   - **Our own create can echo back before our call returns the new Salesforce id.** The event carries `Portal_Id__c` (A9), and the inbound path attaches the Salesforce id to our existing record instead of making a placeholder. Without that, the record would be duplicated.
4. **Wait for the pacer** (R11). The wait can be long (a 429 pause), and a lease can expire in it.
5. **Guard, right before the request leaves** (`guardFor` in `worker.ts`), in one short transaction:
   - renew the lease; if it already expired, **send nothing** (another worker may own the row now);
   - re-plan; if the values to send changed while we waited, send nothing and re-plan at once;
   - mark this attempt's `outbound_sends` rows `sent`, **before** the call, so an echo that beats our response is still recognised.
6. **Send:**
   - an upsert by `Portal_Id__c` if `sf_id` is null;
   - otherwise a PATCH with `If-Unmodified-Since: records.sf_modstamp`.
7. **Handle the outcome**, each in one transaction. **Every write is fenced on `attempt_id`:** a slower, older attempt never writes over a newer owner's results (R10):

| Response | What we do |
|---|---|
| 2xx | Store `sf_id`. Set the baseline to the values sent, at the returned modified time, as **provisional**: the response only repeats what we asked for. A real Salesforce event with the same time replaces it (an automation may have changed one of those fields in the same save; R7). Raise `sf_modstamp`. Re-plan: if a field still differs (a newer portal edit came in during the call), set the row back to `pending`; otherwise mark it `acked`. |
| 412 | Salesforce changed the record after the last version we know. **The lease is kept through recovery**, so no other worker repeats the same 412 meanwhile. Replay the change feed (R8), which brings in the missing Salesforce edits with their real times. If the feed **could not be read**, back off and retry later; no guessing. If the feed was read to its end and did not move `sf_modstamp`, re-read the record and run the three-way compare. Then re-plan at once; this is not counted as a failure. |
| 429 | Pause **all** outbound calls for `Retry-After` (the pacer is global). `Retry-After` is read as seconds or as an HTTP-date, clamped to 1 s – 5 min. Set the row back to `pending`. Nothing is dropped. |
| 5xx, timeout, network error | Back to `pending` with exponential backoff (1 s, 2 s, 4 s … up to 60 s, with ±20% jitter), and the worker opens the circuit breaker (section 10). A timeout after sending is "unknown"; its sends stay `sent`, so a late echo is still recognised. The retry is safe because an upsert by external id and a conditional PATCH can both be repeated. |
| 400 / 404 (validation, deleted) | If the rejected values are **still current**, mark the row `quarantined` and keep `last_error`. If a user corrected them while the call was in flight, retry with the correction instead of parking it with the bad value. Quarantined rows are counted in metrics and listed at `GET /admin/quarantine`. `npm run replay-quarantine` re-queues them after a fix, merging per record: a row whose record already has open work is `retired`; otherwise the newest quarantined row is re-queued. |

The table above is **R10**, the outbox state machine: `pending → leased → acked | quarantined → (replay) pending | retired`, and an expired lease returns the row to `pending`.

**No database lock is held during the HTTPS call.**

**R11: the pacer** (`src/outbound/pacer.ts`).
- **One budget for every call we make to Salesforce:** creates, updates, retries, re-reads and feed pages.
- **It spaces calls evenly instead of letting them burst.** Each call waits until `1000 / rate × 1.02` ms after the **actual** start of the previous one. The 2% covers network jitter compressing the spacing.
  - My first version handed out slots in advance from the *planned* times. When the event loop ran late, every overdue caller fired at once.
  - The unit test caught this under parallel load. Callers now queue, and the spacing is measured from real release times.
- A token bucket that holds 80 tokens could send 80 at once after an idle moment, plus 80 more as it refills, which is about 160 in one rolling second. **Pacing guarantees that no rolling second ever holds more than `rate` calls.**
- We run at **80/s against the cap of 100**. The 20% headroom covers clock differences in how Salesforce counts, plus any other client sharing the integration user.
- **The real ceiling is 76.9 calls/s, not 80.** The spacing is 1000 ÷ 80 × 1.02 = 12.75 ms, and the clock counts whole milliseconds, so in practice calls leave at least 13 ms apart: 1000 ÷ 13 = 76.9/s. Section 10 uses 76.9.
- A 429 sets a **global** pause until `Retry-After` has passed. A non-finite pause is ignored, so a bad header cannot stall every caller.
- **Stated limit:** pacing state lives in memory. A restart right after a burst or a 429 forgets both, so the first second after a restart can carry up to one extra second's worth of calls; Salesforce answers those with 429, which the pacer then honours. We accept that rather than store pacing state on every call.

**R12: security** (`src/inbound/signature.ts`).
- The HMAC is checked in constant time on the raw body, before parsing.
- Only fields on the allow-list are accepted.
- Logs redact `phone`, `email` and `fullName` (`src/log.ts`).

**Delivery is at-least-once.** Salesforce may see a repeated PATCH with the same values, which is harmless.

## 7. The rule when both sides change the same record

**R6.** Edits to **different fields** never conflict.
- Versions are kept per field in `field_state`.
- In the brief's own story:
  - the finance user's city and the sales user's phone land in different rows;
  - both survive;
  - both have history rows naming their actor.

**R1: same field, which edit is current.**
- Compare the tuple **`(version_at, source_priority, event_key)`**, element by element. The larger one wins.
- The field I use for `version_at`:
  - on a **webhook or feed event:** **`occurredAt`**, the time Salesforce gives the event;
  - on a **portal save:** the Postgres `clock_timestamp()` taken after the row lock (A5).
- `source_priority` (portal 2, Salesforce 1) settles exact-millisecond ties (A7).
- `event_key` makes the result deterministic, so a replay or a second worker always picks the same winner:
  - a Salesforce event uses its `changeId`, which stays the same when Salesforce redelivers it under a new `eventId`;
  - a portal save uses `portal:<sequence>`, taken after the row lock, so it orders two saves inside one millisecond.
- The Salesforce baseline is ordered by the same (time, key) pair.
- Code: `compareVersion` in `src/core/order.ts`.

**R2: history.**
- **Every** received edit is written to `field_history`, winners and losers alike, with value, actor, source, `occurred_at`, `received_at` and `outcome`.
- A losing edit is never dropped; its `outcome` is `superseded`.
- The history is written before coalescing, so two portal edits that leave as one Salesforce call are still two history rows.

**Two portal users at once (A4).**
- The row lock serialises the saves.
- The second save gets the later `clock_timestamp()` and wins.
- Both are in history.
- The outbox has one open row per record, so Salesforce receives the winner once.

**What the losing side sees:**
- A portal user whose value lost sees the winning value on the next load.
- A Salesforce user whose value lost sees the winning value overwrite theirs by the integration user.
- That overwrite happens only when the portal value is genuinely newer.

## 8. Duplicates, and an older webhook after a newer one

**R3: duplicates.** These are two guards in the same transaction:
1. `processed_events(event_id)` catches the same delivery twice. We return 200 and change nothing.
2. The unique key `field_history(source, change_id, field)` catches the same change redelivered under a **new** `eventId`, and the same change seen once by webhook and again by the change feed.
   - A conflict here means "already applied".
   - The field is skipped and no second history row is written.

**R4: older after newer.**
- An event is applied to a field only if its R1 tuple is greater than the field's current tuple.
- Otherwise it is written to history as `superseded`, and the current value stays.
- So the final state does not depend on delivery order, and the history still holds every edit with its real `occurredAt`.
- Example: phone changes at 11:30:04 (B) and 11:30:09 (C), and C arrives first. B is stored as `superseded`. Current stays C.

**R4: update before create, and contact before customer.**
- An event for an unknown `recordId` creates a placeholder record (`is_placeholder = true`) holding the fields it carries.
- The create arrives later and merges field by field through R1. Older create values lose to the newer update values.
- A contact whose `customerId` is unknown gets a placeholder customer, which is filled in when that customer's events arrive.
- Metric: the number of placeholders older than 1 hour.

**R5: payload shape** (`WEBHOOK_PAYLOAD`, default `changed`).
- Built for changed fields only (A2).
- With `WEBHOOK_PAYLOAD=full`, each field is first compared with `sf_value` (`observeUnchanged` in `applyChange.ts`). An equal value means Salesforce did not change it: no history row, and a pending portal edit survives. Only real differences go through R1.
- An equal value still moves the baseline time on, and re-dates a current value that Salesforce owns. Example: Salesforce sets 222 (09:02), 444 (09:05), 222 (09:06), and the 09:06 event arrives before the 09:05 one. 09:06 is "unchanged" but re-dates 222 to 09:06, so the late 09:05 event loses. Without the re-dating, 444 would win. Tested through the webhook handler in `test/reviewFixes.test.ts`.

## 9. The rule that stops a loop

**R7.**
1. **Webhooks never produce a Salesforce call directly.** Only the convergence rule (R9) does, and it sends only when our current value **differs** from what Salesforce holds.
2. **Echo detection, field by field.**
   - A webhook field is an echo when **all** of these hold:
     - `changedBy` is the integration user;
     - the value matches **a** value we actually sent for that field: `outbound_sends` with status `sent`. A value that was only planned (the guard refused it) or that Salesforce rejected (400, 412, 429) never counts;
     - it was sent between 15 s before and 2 s after the event's `occurredAt`. Our send time is taken just before the call and `occurredAt` is Salesforce's commit time, so the gap is at most the 10 s call timeout plus clock skew (A6).
   - Why **any** sent value and not only the last one: my first version compared it only with the *last* value sent, and that broke in this sequence:
     1. portal edits A, then B, leave one after the other;
     2. A's echo comes back after B was sent;
     3. A's echo is treated as a newer Salesforce edit, and the field flips back to A.
   - **Known limit:** an automation that sets a field to a value we sent **within that window** is read as an echo, and the convergence rule then re-sends our current value over it. Outside the window it is applied as a real Salesforce change. An exact match is not possible, because Salesforce's write response carries no change id to correlate with its events. The client could tell us which automations touch these fields (A14).
   - For an echo we only move the Salesforce baseline forward and write one history row (`echo`).
   - The current value and its actor are not touched, so the finance user stays the author of the city.
3. **Automation.** A field in the same webhook that we did **not** send (for example a flow that sets `owner` when `city` changes) is a real Salesforce change. It goes through R1 like any other (A14).
4. **Our own write's response is provisional.** The HTTP response repeats the values we asked for, at the record's new modified time. Automation can change one of them in the same save, and its event then carries the **same** time. The baseline therefore records the response as provisional, and a real event at an equal time replaces it.
   - My first version let only a strictly newer time move the baseline. The response arrived first and set `owner` to the value we asked for; the automation event at the same time could not correct it. The record looked out of sync forever, and the worker re-sent a no-op PATCH in a loop. Demo 4 and `test/reviewFixes.test.ts` now check this.

**Why the loop terminates.**
- A send happens only when `current ≠ sf_value`. After our write is acknowledged or echoed, `sf_value = current`, so there is nothing left to send.
- Every further send needs a **new** real edit on one side, or a real Salesforce value that beats ours. That value is then applied here, which closes the difference instead of reopening it.
- **What is not bounded:** if Salesforce automation keeps rewriting a field we keep sending (for example a flow that resets `owner` on every update by anyone), each portal edit costs one write plus one corrected baseline. That is one call per real edit, not a loop, but it is not "one extra call per conflict" either. I no longer claim a fixed bound per conflict.
- Code: `src/inbound/webhook.ts` (`isEcho`), `plan()` and `guardFor()` in `src/outbound/worker.ts`, `advanceBaseline` / `provisionalBaseline` in `src/core/applyChange.ts`.

**R9: convergence.**
- **Invariant:** if a field's current value differs from its Salesforce baseline (or Salesforce has never seen it), the record has an open outbox row.
- The worker always sends the **current** winner at send time, never a value captured when the row was queued.
- So a portal edit that was queued, then beaten by a newer Salesforce edit, is never sent. Its field now equals the baseline (Salesforce's own value), and the plan drops it.
- This is demo scenario 7.

**R8: three-way compare for snapshot reads** (`src/core/threeWay.ts`).
- When we only get a snapshot (a re-read after an unexplained 412, or a getUpdated-style catch-up), each snapshot field is compared with `sf_value`, the last value we know Salesforce held:
  - **equal:** Salesforce did not change this field. Any newer portal value stays, and nothing is written.
  - **different:** Salesforce changed it. It is applied through R1 with `version_at = LastModifiedDate`, and history is marked `approx_time = true`, because the record's time is an upper bound for that field.
- This is what stops a stale snapshot from overwriting a portal edit that Salesforce has not received yet.
- **A snapshot is a guess at the actor and the time.** It names the record's *last* modifier, who may not be the person who changed this field. So a snapshot runs only when the feed was read to its end and still did not explain the 412, never when the feed could not be read.
- **When the real event turns up later** (the feed caught up), it explains the snapshot: same field, same value, an earlier time. It becomes the current version with its true time and author, and the snapshot's history row gets `replaced_by = <changeId>` instead of standing as a second edit.

## 10. The 6-hour outage: what is on disk, how we drain it, and the minutes

**What "unreachable" means here.**
- Our calls to the Salesforce API fail (connection refused, 503).
- Webhooks Salesforce tried to send in that window may never arrive (the brief).
- Sales users keep working in Salesforce.

**On disk (Postgres), so a restart loses nothing:**
- every portal edit, as `field_state`, `field_history` and an `outbox` row per record;
- the change-feed checkpoint, in `sync_state.feed_replay_id`;
- leases expire after 30 s, so rows held by a crashed worker return to `pending`.

**During the outage (circuit breaker, `probeLoop()` in `worker.ts`):**
- The first call that fails as unreachable (connection refused, timeout, 5xx) opens the breaker. That row backs off; **worker loops then stop claiming rows**, so no ordinary retries go out while Salesforce is down.
- Only the probe calls Salesforce: one feed read every 10 s (`PROBE_MS`). Its success is the signal that Salesforce is back.

**A restart is always treated as a recovery.** The worker starts with the breaker open and replays the feed before it sends anything. A crash during an outage that has ended by the time we restart therefore cannot push queued portal values over newer Salesforce edits. Demo 5 kills the service in the outage and checks that the first call after it is the feed read.

**When it comes back, in this order (`src/catchup/replay.ts`):**
1. **Replay the change feed from the checkpoint, to its end.** Pages of 1,000 events go through the inbound rules (R3 drops anything a webhook already delivered). The checkpoint is committed in the same transaction as each page. This brings our Salesforce baselines and current values up to date first. That includes our own creates that landed before a timeout: their events carry `Portal_Id__c`, so the record gets its `sf_id` and the retry becomes a conditional update, not a blind upsert.
2. **Drain the outbox** at the paced rate. Each row is re-planned at send time (R9), so portal edits that Salesforce overtook during the outage are not sent.

Replay comes first because draining first would send portal values without knowing what Salesforce changed. It would cause a 412 per conflicting record and more calls.

**The arithmetic** (A1: portal 10 edits/s, Salesforce 5 edits/s, at peak for all 6 hours, which is the worst case). The budget is the pacer's real ceiling of **76.9 calls/s** (section 6), not the nominal 80:

| Step | Division | Result |
|---|---|---|
| Outage length | 6 h × 3,600 s | 21,600 s |
| Portal edits queued | 21,600 s × 10 edits/s | 216,000 calls (one per edit, before coalescing) |
| Salesforce edits to recover | 21,600 s × 5 edits/s | 108,000 events |
| Feed reads | 108,000 ÷ 1,000 per page = 108 full pages, **plus 1 empty read** that proves the end | 109 API calls (1.4 s of budget) |
| Replay apply time (assumed 1,000 events/s on server Postgres, one transaction per page) | 108,000 ÷ 1,000/s | **108 s** |
| New portal edits during replay | 108 s × 10/s | 1,080 calls |
| Outbox to drain | 216,000 + 1,080 | 217,080 calls |
| Drain capacity | 76.9/s ceiling − 10/s new portal edits still arriving | **66.9 calls/s** |
| Drain time | 217,080 ÷ 66.9 | 3,244 s |
| **Total catch-up** | (108 + 3,244) s ÷ 60 | **≈ 55.9 minutes** |

- **With coalescing:** if 20% of the queued edits hit a record that already has an open outbox row, the drain is 173,880 ÷ 66.9 = 2,598 s, and the total is (108 + 2,598) ÷ 60 ≈ **45.1 minutes**. The real coalescing rate is unknown until we see data.
- **Worst case with conflicts during the drain:** Salesforce users keep editing at 5 edits/s for the whole drain. If every edit hits a record still waiting in our queue, each costs at most 2 extra calls (a 412 plus a retry; the feed read is shared). That is a continuous 10 calls/s of extra demand, so the drain runs at 56.9/s: (108 + 217,080 ÷ 56.9) ÷ 60 ≈ **65.4 minutes**. (An earlier version of this doc counted the conflicts only for the original drain time and gave 61 minutes; that undercounts, because conflicts keep arriving while the drain is extended.)
- **What is not counted:** inbound echoes (about 67 webhooks/s during the drain). They arrive at our endpoint and are outside the cap.

## 11. Three numbers to watch, and when to call someone

The service exposes these at `GET /metrics` (`src/service.ts`).

| Number | Normal | Page someone when | Why that value |
|---|---|---|---|
| **Age of the oldest `pending` outbox row** | under 2 s | **over 20 s, holding for 1 minute, while Salesforce is healthy** (`oldest_pending_over_20s_for_1m_while_healthy`) | The 30 s promise needs the last ~9 s for the call itself and slack (worst case below). 20 s is about 1,340 calls of backlog at 66.9/s. Muted during a declared outage; the next row covers that case. The 1-minute hold stops one slow sample from paging. |
| **Outbox depth (pending + leased)** | under 100 | **over 1,400** (`backlog_over_1400`); and, as a dashboard rule outside this service, **still growing 15 min after Salesforce recovers** | Above about 1,400 the 30 s promise is already broken for the newest edit. Growth after recovery means the drain rate is below the arrival rate, so we would never catch up. |
| **Salesforce call failure rate (5xx + 429 + timeouts) ÷ calls** | under 0.5% | **over 5% over the last 5 minutes**, with at least 20 calls in the window (`failure_rate_over_5pct_for_5m`) | 5% means roughly 1 retry in 20 eats budget. Persistent 429s mean someone else is using our cap, or ours is set wrong. A rolling window, not the lifetime ratio, so an old outage does not keep it red. |

**Also tracked, without paging:**
- inbound webhook handling time, p95 over 5 minutes (`inbound_p95_ms_5m`); webhook lag (`received_at − occurred_at`) is a query on `field_history`;
- the number of quarantined rows;
- placeholders older than 1 h.

**Why the 30 seconds close while both systems are up.** These are bounds, not averages, and each rests on a stated assumption:
- **Portal → Salesforce, worst case for the newest edit:**

| Part | Bound | From |
|---|---|---|
| Waiting behind a backlog | 1,400 queued ÷ 66.9/s = 20.9 s | the depth alert keeps the backlog under 1,400 |
| Worker picks the row | 0.1 s | the idle poll |
| The call itself | 1 s | A16: write p99 under 1 s |
| **Total** | **≈ 22 s** | leaves 8 s |

  - The 8 s of slack covers **one** retry (1 s backoff plus a 1 s call), or one 429 pause of up to about 6 s.
  - At normal load the backlog is near zero: 10 edits/s against a 76.9/s ceiling is 13% utilisation, and Little's law gives 77/s × 0.3 s ≈ 23 calls in flight at full rate, so production runs 32 worker loops. The typical total is under 1.5 s.
- **Salesforce → portal:** webhook delivery (p99 5 s, A15) plus our handling (p95 measured, about 10 ms) is under 6 s. It does not depend on our outbound queue.
- **The limit, stated plainly:**
  - Two retries in a row, or a 429 pause longer than about 6 s, break the 30 s for the edits caught in it. The age alert pages us.
  - A webhook later than its p99 is outside what we control. The lag query shows it.

## 12. What I am leaving out of this weekend's work

- **Out of scope in the brief:** deletes, Salesforce login screens, a visual UI, a second region, and a load test against real Salesforce. The demo uses the fake CRM in `src/fake-salesforce/`.
- **The initial load and matching of the existing 5M records.** We assume both copies are already linked by `sf_id`.
- **Production hardening:**
  - real CDC client (Pub/Sub API, gRPC);
  - real OAuth token refresh;
  - secrets management;
  - partitioning `field_history`;
  - keeping pacer state across restarts (a stated limit in section 6);
  - tracing.
- **Multiple worker processes.** The SQL already uses `FOR UPDATE SKIP LOCKED`, but the demo's PGlite is single-connection, so the demo runs one process with 4 loops. Running more workers needs server Postgres and changes no rule.
- **Optimistic locking for the portal UI** (A4, a 409 on a stale save).
- **Field-level validation matching Salesforce's rules.** Those rejections land in quarantine instead.

---

## Rules → code → proof

`npm test` runs the unit tests. `npm run demo` runs 8 end-to-end scenarios against real processes.

| Rule | Code | Shown by |
|---|---|---|
| R1 order, R6 per field | `src/core/order.ts`, `src/core/applyChange.ts`; portal sequence key in `src/portal/portalApi.ts` | `test/order.test.ts`, `test/applyChange.test.ts`, `test/reviewFixes.test.ts` (same-millisecond saves); demo 1, 3 |
| R2 history | `applyChange.ts`, `field_history` | demo 1 (both actors, Delhi kept), demo 3 (`superseded` kept), demo 7 (stale edit kept) |
| R3 duplicates | `handleWebhook` in `src/inbound/webhook.ts`; the unique key in `schema.sql` | demo 2 (same `eventId`, and a new `eventId` with the same `changeId`) |
| R4 order, placeholders | `applyChange.ts`, `recordForSfId` in `webhook.ts` | demo 3, unit tests |
| R5 payload shape | `observeUnchanged` in `applyChange.ts`, `WEBHOOK_PAYLOAD` in `src/service.ts` | `test/reviewFixes.test.ts` (full payloads through the webhook handler, including a late older event) |
| R7 loop stop | `isEcho` in `webhook.ts`; `outbound_sends` planned in `plan()`, marked sent in `guardFor()` in `src/outbound/worker.ts`; `provisionalBaseline` / `advanceBaseline` in `applyChange.ts` | demo 4 (exactly 1 PATCH and 1 echo row; the automation owner applied and the baseline agrees); `test/reviewFixes.test.ts` (findings 1 and 5) |
| R8 three-way | `src/core/threeWay.ts`; `reread()` in `worker.ts`; reconciliation in `applyChange` | `test/threeWay.test.ts`; `test/reviewFixes.test.ts` (a real event replaces a snapshot) |
| R9 convergence | `plan()` and `guardFor()` in `worker.ts` (send current winners only) | demo 7 (stale portal value never even attempted: 0 PATCH calls), unit test "race" |
| R10 outbox | `worker.ts` (lease, guard, fenced results), `outbox` in `schema.sql`, `replayQuarantine` in `src/db/housekeeping.ts` | demo 5 (service killed during the outage, work survives), demo 8 (error stored, no retries while parked, fix + replay converges); `test/reviewFixes.test.ts` (replay merge, save validation) |
| R11 pacer | `src/outbound/pacer.ts`, used by every call in `salesforceClient.ts`; `parseRetryAfter` | demo 6 (cap 5/s, rolling-second count; an injected 429 with an HTTP-date pauses every call), `test/pacer.test.ts`, `test/reviewFixes.test.ts` |
| R12 signature | `src/inbound/signature.ts` | demo 2 (forged signature gets 401) |
| Outage recovery order | `probeLoop()` in `worker.ts` (starts unhealthy), `src/catchup/replay.ts` | demo 5 (restart in recovery mode; first call after the outage is the feed read; lost webhook recovered) |
| Retention | `prune()` in `src/db/housekeeping.ts`, hourly from the worker | (time-based; not exercised by the demo) |