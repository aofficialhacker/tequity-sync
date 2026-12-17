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
| `field_state` | (record, field) | **current:** `value`, `cur_at`, `cur_priority`, `cur_event_key`, `cur_actor`, `cur_source`. **Salesforce baseline:** `sf_value`, `sf_at`, `sf_known`. **Last sent:** `sent_value`, `sent_at`. | The current value, and why it won. What Salesforce holds, used for the three-way compare and convergence. What we last sent, used for echo detection. |
| `field_history` | received edit × field | `value`, `actor`, `source`, `occurred_at`, `received_at`, `event_key`, `change_id`, `outcome` (`applied` / `superseded` / `echo`), `approx_time`. Unique key on (`source`, `change_id`, `field`). | Append-only. "Who changed the phone, who changed the city" is a query. Losers are kept. |
| `processed_events` | webhook `eventId` | `event_id` PK, `received_at` | Fast duplicate check. Pruned after 7 days (longer than Salesforce's retry window). The unique key in `field_history` is the permanent guard. |
| `outbox` | record that needs a Salesforce write | `status` (`pending` / `leased` / `acked` / `quarantined`), `attempts`, `next_attempt_at`, `lease_until`, `attempt_id`, `sent_fields`, `last_error`. Partial unique index: **at most one open row per record**. | The durable "work to do". It survives restarts. One open row per record gives coalescing and one in-flight call per record. |
| `sync_state` | key | `feed_replay_id` | The change-feed checkpoint, committed with each page. |

**Size at 5M records.**
- `field_state` holds about 5M × 4.5 average fields ≈ 23M rows, or about 3–4 GB with indexes.
- `field_history` grows with edits: 15 edits/s at peak is about 1.3M rows a day at most, so it is partitioned by month.
- `outbox` holds only open work: during the outage peak that is 216k rows; normally a few hundred.
