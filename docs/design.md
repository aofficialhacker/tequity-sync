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
