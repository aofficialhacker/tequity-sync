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
| A2 | **A webhook carries only the changed fields**, as in the sample. | Does a webhook carry only the changed fields, or the full record? | If it carries the full record, the same rule still holds. Each field is compared with the last value we know Salesforce held (`sf_value`). An equal value is "not changed by Salesforce" and is skipped. Unchanged fields therefore never overwrite a newer portal edit and never create false history. |
| A3 | **A replayable change feed exists**, modelled on Salesforce Change Data Capture (CDC). It holds field-level events in order, each with a replay id, and keeps them about 3 days. | Can we read the changes made during a 6-hour outage, with the actor and every intermediate value? Is CDC (or a similar feed) licensed and enabled for Contact and Account? | If only a "what changed since" snapshot exists (getUpdated returns ids, then we read each record), **current values still converge** through the three-way compare in R8. But intermediate values and their actors from inside the outage are lost. The brief counts lost history as a lost change, so we would report it as a known gap. |
| A4 | **Two portal users editing the same field:** saves to one record are serialised by a row lock and the later save wins. Both edits stay in history. Salesforce receives only the winning value. The losing user sees the winner the next time the record loads. | Should the second user be warned ("someone changed this since you opened it")? | Add an expected-version check on save that returns 409 for a stale save. This is a UI change, and a visual UI is out of scope this weekend. |
| A5 | **Portal edit time and actor:** the time is taken from the **Postgres clock** (`clock_timestamp()`) inside the save transaction, after locking the record. It is never the browser's clock. The actor is the authenticated user of the session (`editedBy`). | Is there an existing audit identity we must use, such as an employee id rather than an email? | Only the value stored in `actor` changes. The ordering rule does not change. |
| A6 | **Clock skew:** Salesforce `occurredAt` and our Postgres clock are both NTP-synced to within about 1 second. | How far can Salesforce's event clock be from the real time? | If skew can be larger, cross-system ordering inside the skew window is a deterministic guess, not proof of real order. We would widen the "concurrent edit" flag to that window and report those cases for review. |
| A7 | **Exact-time ties go to the portal** (`source_priority`: portal 2, Salesforce 1). The last tie-break is the event key, so every node picks the same winner. | On an exact tie, which system is the master? | Swap one constant, `PRIORITY` in `src/core/order.ts`. |
| A8 | **City is a Contact field.** The brief's field list puts city only on contacts, although the story says the finance user corrects a customer's "billing city". | Is city on Customer, on Contact, or both? | Add one field to `FIELDS.Customer`. No rule changes. |
| A9 | **A unique external id field `Portal_Id__c`** exists, or may be added, on Contact and Account. Portal-created records are sent with an **upsert by external id**, which can be repeated safely. | Salesforce "stays as it is": may we add one external-id field? | Before retrying a create whose outcome is unknown (a timeout), search Salesforce for the record (one extra API call per uncertain create), and create it only if it is not found. A partial-match search risks attaching to the wrong record, so we would add a manual review queue. |
| A10 | **Conditional update:** the record update accepts `If-Unmodified-Since` and answers 412 if the record changed after that time. Salesforce's REST API documents this header for PATCH. The real header has 1-second precision; the fake uses milliseconds. | Confirm the header's behaviour and precision in the client's org. | Without it, the "Salesforce changed it while we were sending" race is closed only by the convergence repair (R9): SF may briefly hold the losing value, then gets the winner. |
| A11 | **Our writes return the record's new modified time** (the fake returns `lastModifiedDate`). | The real PATCH returns 204 with no body. Do we read the time back with one GET, or use the composite API? | One extra read per write, which halves the usable write budget during a drain. Alternative: wait for our own echo, which costs no extra call. |
| A12 | **Webhooks are signed:** `X-Signature` = HMAC-SHA256 of the raw body, with a shared secret, over HTTPS. | What authentication can the client's Salesforce send: HMAC, OAuth client credentials, or mTLS? | Swap the check in `src/inbound/signature.ts`. It stays the first thing the endpoint does, before parsing. |
| A13 | **We add two fields to the webhook:** `changeId` (a stable id for the change, kept when Salesforce redelivers under a new `eventId`) and `changeType` (`create` or `update`). | Does the client's webhook carry a stable change id, such as the CDC transaction key plus sequence number? | Without `changeId`, a redelivery under a new `eventId` would add a second, fictional history row. We would deduplicate on (recordId, occurredAt, field, value) instead. That can merge two real edits that set the same value in the same millisecond, which is rare, and we would state it as a limit. |
| A14 | **Salesforce automation** (flows or triggers) may change extra fields in the same transaction as our update. Our own webhooks arrive as the integration user. | Which automations touch these fields, and do they run for the integration user? | Nothing changes. Echo detection is per field and per value (R7), so automation-added fields are applied as normal Salesforce changes. |
| A15 | **Webhook latency from Salesforce:** 5 s or less at p99. | What delivery latency does Salesforce promise, and how often does it retry? | The 30-second budget (section 10) shrinks by the extra delay. At more than 25 s it no longer closes, and we would page on inbound lag. |

**Further questions, closed for this weekend with a default:**
- **Initial load of the 5M existing records.**
  - How are records matched (by Salesforce id or by email), and who resolves duplicates?
  - Default: assume both copies are already linked by Salesforce id.
- **Audit retention.**
  - How long must field history be kept (for example 7 years for finance)?
  - Default: forever. The table is append-only, so it would be partitioned by month.
- **The integration user's own Salesforce limits.**
  - Is the 100 req/s shared with other integrations of the client?
  - Default: we run at 80/s. If the cap is shared, we would agree a split.
- **Failed portal edits.**
  - Who is told, and how, when Salesforce rejects a portal edit for a validation rule (quarantine, R10)?
  - Default: a metric plus a list for operations to replay.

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
| `field_state` | (record, field) | **current:** `value`, `cur_at`, `cur_priority`, `cur_event_key`, `cur_actor`, `cur_source`. **Salesforce baseline:** `sf_value`, `sf_at`, `sf_known`. **Last sent:** `sent_value`, `sent_at` (for operators). | The current value, and why it won. What Salesforce holds, used for the three-way compare and convergence. |
| `outbound_sends` | value we sent, per field | `record_key`, `field`, `value`, `attempt_id`, `sent_at`. Written **before** the call. Pruned after 7 days. | Echo detection (R7). It keeps **every** sent value, not only the last: two portal edits can leave one after the other, and their echoes can come back in either order. |
| `field_history` | received edit × field | `value`, `actor`, `source`, `occurred_at`, `received_at`, `event_key`, `change_id`, `outcome` (`applied` / `superseded` / `echo`), `approx_time`. Unique key on (`source`, `change_id`, `field`). | Append-only. "Who changed the phone, who changed the city" is a query. Losers are kept. |
| `processed_events` | webhook `eventId` | `event_id` PK, `received_at` | Fast duplicate check. Pruned after 7 days (longer than Salesforce's retry window). The unique key in `field_history` is the permanent guard. |
| `outbox` | record that needs a Salesforce write | `status` (`pending` / `leased` / `acked` / `quarantined`), `attempts`, `next_attempt_at`, `lease_until`, `attempt_id`, `sent_fields`, `last_error`. Partial unique index: **at most one open row per record**. | The durable "work to do". It survives restarts. One open row per record gives coalescing and one in-flight call per record. |
| `sync_state` | key | `feed_replay_id` | The change-feed checkpoint, committed with each page. |

**Size at 5M records.**
- `field_state` holds about 5M × 4.5 average fields ≈ 23M rows, or about 3–4 GB with indexes.
- `field_history` grows with edits: 15 edits/s at peak is about 1.3M rows a day at most, so it is partitioned by month.
- `outbox` holds only open work: during the outage peak that is 216k rows; normally a few hundred.

---

## 5. The inbound path: webhook to our database

Code: `src/inbound/webhook.ts`, which calls `applySalesforceChange` in `src/core/applyChange.ts`.

1. **Verify the signature** over the raw bytes. Return 401 on mismatch, before any parsing (R12).
2. **Parse and validate.** `objectType` must be Customer or Contact. The fields must be in the allow-list for that object (`src/core/fields.ts`). `occurredAt` must be a valid time. Return 400 otherwise.
3. **Open one transaction:**
   1. Run `INSERT INTO processed_events(event_id) ON CONFLICT DO NOTHING`. If no row was inserted, this is a **duplicate**: commit and return 200 (R3).
   2. Find the record by `sf_id`. If it is unknown, create a **placeholder** record (R4). For a Contact, translate `customerId` (a Salesforce id) into the customer's `record_key`, creating a customer placeholder if needed.
   3. Process each field in `changedFields`:
      - **Echo check (R7):** `changedBy` is the integration user **and** the value matches a value we sent for that field (`outbound_sends`). Then it is an echo: move the Salesforce baseline forward, write a history row with outcome `echo`, and leave the current value as it is.
      - **Otherwise:** call `applySalesforceChange`, which writes history and applies the change only if R1 says it wins.
   4. Raise `records.sf_modstamp` to `occurredAt` if that is later.
   5. **Convergence check (R9):** for every field of the record whose current value differs from the Salesforce baseline, make sure an open outbox row exists.
4. Commit, then return 200.

Nothing reaches the network until the commit. A crash before the commit means Salesforce gets no 200 and redelivers.

## 6. The outbound path: portal edit to the Salesforce API

Code: `src/portal/portalApi.ts`, `src/outbound/worker.ts`, `src/outbound/pacer.ts`, `src/outbound/salesforceClient.ts`.

**The save, in one transaction:**
1. Lock the record row with `SELECT … FOR UPDATE`.
2. Read the version time with `date_trunc('milliseconds', clock_timestamp())`. That is the database clock, after the lock (A5). The event key is `portal:<uuid>`.
3. For each field:
   - write a history row;
   - apply R1; normally the portal edit is the newest and wins;
   - if the current value now differs from the Salesforce baseline, run `INSERT INTO outbox … ON CONFLICT (record_key) WHERE status IN ('pending','leased') DO NOTHING`.
4. Commit, then return 200 to the portal user.

The edit is now safe on disk, even if Salesforce is down.

**The worker loop** (concurrency N; 32 in production, 4 in the demo):
1. **Recover:** rows still `leased` after `lease_until` go back to `pending`.
2. **Claim:** run `UPDATE outbox SET status='leased', lease_until=now()+30s, attempt_id=… WHERE id = (SELECT id … WHERE status='pending' AND next_attempt_at<=now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`.
3. **Plan, which is the recheck (R9):** read `field_state` and work out the fields whose **current** value differs from the Salesforce baseline.
   - If there are none, mark the row `acked` with no call. Another path already converged it.
   - If this is a Contact whose customer has no `sf_id` yet, defer it for 1 s; the customer's own row goes first.
   - Write the planned values to `outbound_sends` **before** the call, so an echo that arrives before our response is still recognised.
   - **Our own create can echo back before our call returns the new Salesforce id.** The event carries `Portal_Id__c` (A9), and the inbound path attaches the Salesforce id to our existing record instead of making a placeholder. Without that, the record would be duplicated.
4. **Wait for the pacer** (R11). Then send:
   - an upsert by `Portal_Id__c` if `sf_id` is null;
   - otherwise a PATCH with `If-Unmodified-Since: records.sf_modstamp`.
5. **Handle the outcome**, each in one transaction (R10):

| Response | What we do |
|---|---|
| 2xx | Store `sf_id`. Set the baseline to the values sent, at the returned modified time. Raise `sf_modstamp`. Re-plan: if a field still differs (a newer portal edit came in during the call), set the row back to `pending`; otherwise mark it `acked`. |
| 412 | Salesforce changed the record after the last version we know. Replay the change feed (R8), which brings in the missing Salesforce edits with their real times. If that did not move `sf_modstamp`, re-read the record and run the three-way compare. Then retry at once; this is not counted as a failure. |
| 429 | Pause **all** outbound calls for `Retry-After` (the pacer is global). Set the row back to `pending`. Nothing is dropped. |
| 5xx, timeout, network error | Back to `pending` with exponential backoff (1 s, 2 s, 4 s … up to 60 s, with ±20% jitter). A timeout after sending is "unknown". The retry is safe because an upsert by external id and a conditional PATCH can both be repeated. |
| 400 / 404 (validation, deleted) | Mark the row `quarantined` and keep `last_error`. Counted in metrics. `npm run replay-quarantine` puts the rows back to `pending` after a fix. |

The table above is **R10**, the outbox state machine: `pending → leased → acked | quarantined`, and an expired lease returns the row to `pending`.

**No database lock is held during the HTTPS call.**

**R11: the pacer** (`src/outbound/pacer.ts`).
- **One budget for every call we make to Salesforce:** creates, updates, retries, re-reads and feed pages.
- **It spaces calls evenly instead of letting them burst.** Each call waits until `1000 / rate × 1.02` ms after the **actual** start of the previous one. The 2% covers network jitter compressing the spacing.
  - My first version handed out slots in advance from the *planned* times. When the event loop ran late, every overdue caller fired at once.
  - The unit test caught this under parallel load. Callers now queue, and the spacing is measured from real release times.
- A token bucket that holds 80 tokens could send 80 at once after an idle moment, plus 80 more as it refills, which is about 160 in one rolling second. **Pacing guarantees that no rolling second ever holds more than `rate` calls.**
- We run at **80/s against the cap of 100**. The 20% headroom covers clock differences in how Salesforce counts, plus any other client sharing the integration user.
- A 429 sets a **global** pause until `Retry-After` has passed.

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
- `event_key` (the webhook `eventId`, or `portal:<uuid>`) makes the result deterministic, so a replay or a second worker always picks the same winner.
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

**R5: payload shape.**
- Built for changed fields only (A2).
- If the full record arrives, each field is first compared with `sf_value`. An equal value means Salesforce did not change it, so it is skipped. Only real differences go through R1.

## 9. The rule that stops a loop

**R7.**
1. **Webhooks never produce a Salesforce call directly.** Only the convergence rule (R9) does, and it sends only when our current value **differs** from what Salesforce holds.
2. **Echo detection, field by field.**
   - A webhook field is an echo when `changedBy` is the integration user and the value matches **any** value we sent for that field (`outbound_sends`).
     - My first version compared it only with the *last* value sent, and that broke in this sequence:
       1. portal edits A, then B, leave one after the other;
       2. A's echo comes back after B was sent;
       3. A's echo is treated as a newer Salesforce edit, and the field flips back to A.
     - **Known limit:** if a Salesforce automation sets a field to a value we once sent, we read it as an echo. The convergence rule then re-sends our current value, so the automation's change is overwritten. This is rare; the client could tell us which automations touch these fields (A14).
   - For an echo we only move the Salesforce baseline forward and write one history row (`echo`).
   - The current value and its actor are not touched, so the finance user stays the author of the city.
3. **Automation.** A field in the same webhook that we did **not** send (for example a flow that sets `owner` when `city` changes) is a real Salesforce change. It goes through R1 like any other (A14).

**Why the loop terminates.**
- A send happens only when `current ≠ sf_value`. After our write is acknowledged or echoed, `sf_value = current`, so there is nothing left to send.
- Every further send needs a **new** real edit.
- In the worst race, Salesforce briefly holds a value that lost. The repair then sends the winner once, its echo matches, and the loop stops. This bounds it to one extra call per genuine conflict.
- Code: `src/inbound/webhook.ts` (`isEcho`), `plan()` in `src/outbound/worker.ts`.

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

## 10. The 6-hour outage: what is on disk, how we drain it, and the minutes

**What "unreachable" means here.**
- Our calls to the Salesforce API fail (connection refused, 503).
- Webhooks Salesforce tried to send in that window may never arrive (the brief).
- Sales users keep working in Salesforce.

**On disk (Postgres), so a restart loses nothing:**
- every portal edit, as `field_state`, `field_history` and an `outbox` row per record;
- the change-feed checkpoint, in `sync_state.feed_replay_id`;
- leases expire after 30 s, so rows held by a crashed worker return to `pending`.

**During the outage:**
- Each claimed row fails and backs off, up to 60 s. That is at most about 1 call a minute per record in flight.
- The pacer still applies, so failed calls cannot burst. With 4 worker loops that is negligible traffic.
- A health probe (one call per 10 s) tells us when Salesforce is back.

**When it comes back, in this order (`src/catchup/replay.ts`):**
1. **Replay the change feed from the checkpoint.** Pages of 1,000 events go through the inbound rules (R3 drops anything a webhook already delivered). The checkpoint is committed in the same transaction as each page. This brings our Salesforce baselines and current values up to date first.
2. **Drain the outbox** at the paced rate. Each row is re-planned at send time (R9), so portal edits that Salesforce overtook during the outage are not sent.

Replay comes first because draining first would send portal values without knowing what Salesforce changed. It would cause a 412 per conflicting record and more calls.

**The arithmetic** (A1: portal 10 edits/s, Salesforce 5 edits/s, at peak for all 6 hours, which is the worst case):

| Step | Division | Result |
|---|---|---|
| Outage length | 6 h × 3,600 s | 21,600 s |
| Portal edits queued | 21,600 s × 10 edits/s | 216,000 calls (one per edit, before coalescing) |
| Salesforce edits to recover | 21,600 s × 5 edits/s | 108,000 events |
| Feed pages | 108,000 ÷ 1,000 per page | 108 API calls (1.35 s of budget at 80/s) |
| Replay apply time (assumed 1,000 events/s on server Postgres, one transaction per page) | 108,000 ÷ 1,000/s | **108 s** |
| New portal edits during replay | 108 s × 10/s | 1,080 calls |
| Outbox to drain | 216,000 + 1,080 | 217,080 calls |
| Drain capacity | 80/s budget − 10/s new portal edits still arriving | **70 calls/s** |
| Drain time | 217,080 ÷ 70 | 3,101 s |
| **Total catch-up** | (108 + 3,101) s ÷ 60 | **≈ 53.5 minutes** |

- **With coalescing:** if 20% of the queued edits hit a record that already has an open outbox row, the drain is 173,880 ÷ 70 = 2,484 s, and the total is (108 + 2,484) ÷ 60 ≈ **43.2 minutes**. The real coalescing rate is unknown until we see data.
- **Worst-case extra for conflicts during the drain:** Salesforce users make 5 edits/s × 3,101 s ≈ 15,500 edits while we drain. If every one hit a record still waiting in our queue, each costs at most 2 extra calls (a 412 plus a retry; the feed read is shared). That is 31,000 ÷ 70 ≈ 443 s, about 7.4 min, an **upper bound of ≈ 61 minutes**.
- **What is not counted:** inbound echoes (about 70 webhooks/s during the drain). They arrive at our endpoint and are outside the cap.

## 11. Three numbers to watch, and when to call someone

The service exposes these at `GET /metrics` (`src/service.ts`).

| Number | Normal | Page someone when | Why that value |
|---|---|---|---|
| **Age of the oldest `pending` outbox row** | under 2 s | **over 20 s for 2 minutes, while Salesforce is healthy** | The 30 s promise needs about 10 s left for Salesforce's own processing and the webhook back. 20 s is 1,400 calls of backlog at 70/s. Muted during a declared outage; the next row covers that case. |
| **Outbox depth (pending + leased)** | under 100 | **over 1,400** (more than 20 s of drain at 70/s), or **still growing 15 min after Salesforce recovers** | Above 1,400 the 30 s promise is already broken for the newest edit. Growth after recovery means the drain rate is below the arrival rate, so we would never catch up. |
| **Salesforce call failure rate (5xx + 429 + timeouts) ÷ calls** | under 0.5% | **over 5% over 5 minutes** | 5% means roughly 1 retry in 20 eats budget. Persistent 429s mean someone else is using our cap, or ours is set wrong. |

**Also tracked, without paging:**
- inbound webhook lag (`received_at − occurredAt`), p95;
- the number of quarantined rows;
- placeholders older than 1 h.

**Why the 30 seconds close while both systems are up** (A1, A15):
- **Portal → Salesforce:**
  - load is 10 edits/s against an 80/s budget, which is 12.5% utilisation, so queue wait is about 0;
  - the worker picks a row within its 100 ms poll;
  - one call takes about 300 ms;
  - Little's law: 80/s × 0.3 s = 24 calls in flight at full rate, so production runs 32 worker loops;
  - typical total is under 1 s;
  - a burst of up to 1,400 edits still clears in 1,400 ÷ 70 = 20 s.
- **Salesforce → portal:** webhook delivery (5 s or less, A15) plus our apply (about 10 ms) is under 6 s.
- **The limit, stated plainly:** if Salesforce throttles us (429) for longer than about 10 s, the 30 s promise cannot hold. The first metric pages us.

## 12. What I am leaving out of this weekend's work

- **Out of scope in the brief:** deletes, Salesforce login screens, a visual UI, a second region, and a load test against real Salesforce. The demo uses the fake CRM in `src/fake-salesforce/`.
- **The initial load and matching of the existing 5M records.** We assume both copies are already linked by `sf_id`.
- **Production hardening:**
  - real CDC client (Pub/Sub API, gRPC);
  - real OAuth token refresh;
  - secrets management;
  - partitioning `field_history`;
  - pruning `processed_events` (the job is described, not built);
  - tracing.
- **Multiple worker processes.** The SQL already uses `FOR UPDATE SKIP LOCKED`, but the demo's PGlite is single-connection, so the demo runs one process with 4 loops. Running more workers needs server Postgres and changes no rule.
- **Optimistic locking for the portal UI** (A4, a 409 on a stale save).
- **Field-level validation matching Salesforce's rules.** Those rejections land in quarantine instead.

---

## Rules → code → proof

`npm test` runs the unit tests. `npm run demo` runs 8 end-to-end scenarios against real processes.

| Rule | Code | Shown by |
|---|---|---|
| R1 order, R6 per field | `src/core/order.ts`, `src/core/applyChange.ts` | `test/order.test.ts`, `test/applyChange.test.ts`; demo 1, 3 |
| R2 history | `applyChange.ts`, `field_history` | demo 1 (both actors, Delhi kept), demo 3 (`superseded` kept), demo 7 (stale edit kept) |
| R3 duplicates | `handleWebhook` in `src/inbound/webhook.ts`; the unique key in `schema.sql` | demo 2 (same `eventId`, and a new `eventId` with the same `changeId`) |
| R4 order, placeholders | `applyChange.ts`, `recordForSfId` in `webhook.ts` | demo 3, unit tests |
| R5 payload shape | `applySnapshot` / `snapshotDecision` in `src/core/threeWay.ts` | `test/threeWay.test.ts` |
| R7 loop stop | `isEcho` in `webhook.ts`; `outbound_sends` written in `plan()` in `src/outbound/worker.ts` | demo 4 (1 write total; an automation field is still applied) |
| R8 three-way | `src/core/threeWay.ts`; `reread()` in `worker.ts` | `test/threeWay.test.ts` |
| R9 convergence | `plan()` in `worker.ts` (send current winners only) | demo 7 (stale portal value never sent), unit test "race" |
| R10 outbox | `worker.ts`, `outbox` in `schema.sql` | demo 5 (service killed during the outage, work survives), demo 8 (quarantine) |
| R11 pacer | `src/outbound/pacer.ts`, used by every call in `salesforceClient.ts` | demo 6 (cap 5/s, rolling-second count), `test/pacer.test.ts` |
| R12 signature | `src/inbound/signature.ts` | demo 2 (forged signature gets 401) |
| Outage recovery order | `probeLoop()` in `worker.ts`, `src/catchup/replay.ts` | demo 5 (lost webhook recovered from the feed before the drain) |