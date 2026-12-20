## 1. Verdict

**Strong architecture, but the plan is not ready to build.** It can silently lose edits, corrupt history and leave Salesforce and the portal permanently inconsistent.  
The biggest risk is spending four hours proving that a demo works while the underlying conflict and recovery rules are wrong.

## 2. Findings, ranked by severity

### CRITICAL

**1. The conflict rule does not guarantee convergence (lines 62–78).**  
Portal saves city A at 10:00. Salesforce saves B at 10:01. The webhook correctly makes B current. The worker subsequently sends queued A. Salesforce now holds A, the portal holds B, and the echo is ignored.  
**Fix:** Store the winning event ID per outbound field. Recheck winners before dispatch and discard superseded fields. Protect against changes during the request using conditional PATCH, then reread and reconcile on conflict. Salesforce documents [If-Unmodified-Since](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources-sobject-retrieve-patch.htm). Verify its precision and suitability. The worker cannot read only `outbox`.

**2. Catch-up invents field changes (lines 80–82, 96–100).**  
Salesforce stores Delhi. During the outage, finance changes city to Noida at 10:00. Sales changes only phone at 11:00. The polled record contains Delhi and a modification timestamp of 11:00. Applying it per field overwrites Noida. Comparing values does not solve this.  
**Fix:** Prefer replayable field-level events. Otherwise maintain a last-confirmed Salesforce value per field and perform a three-way comparison against that baseline. Preserve portal-only changes, accept Salesforce-only changes, and explicitly resolve concurrent changes. A snapshot cannot establish their true chronological order.

**3. The history guarantee is impossible with snapshot polling alone.**  
Sales changes phone A → B → C during the outage. Polling retrieves C. B, its actor and timestamp are gone. The plan claims recovery incorrectly.  
**Fix:** Assume an existing replayable audit/change feed covering every required field and actor. Salesforce [CDC retains events for three days](https://developer.salesforce.com/docs/platform/change-data-capture/guide/cdc-subscribe-delivery.html), subject to availability and permissions. Persist replay checkpoints. Without an adequate feed, explicitly declare the requirement unsatisfied. Preserve every portal edit before coalescing, including losers.

**4. Portal creation is incorrectly described as idempotent (line 50).**  
POST succeeds, response disappears, retry creates another customer.  
**Fix:** Assume an existing unique `Portal_Id__c` external ID. Use [PATCH upsert by external ID](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources-sobject-upsert-patch.htm). Generate the portal UUID before saving. Merge subsequent edits into an unsent create. Resolve uncertain outcomes by external ID before resending. The brief says Salesforce stays unchanged, so adding this field needs explicit agreement.

### HIGH

**5. Clock ordering and ties are underspecified.**  
A Salesforce clock five seconds ahead defeats a genuinely later portal edit. Equal timestamps produce different winners because the stated tie-breaker contradicts the strict `>` implementation. PostgreSQL [`now()` is transaction-start time](https://www.postgresql.org/docs/current/functions-datetime.html).  
**Fix:** Define one atomic comparison tuple `(version_at, source_priority, event_id)`, with explicit priorities. Serialize same-record portal saves, timestamp after locking, and generate a local revision. State the clock-skew assumption and acknowledge that deterministic ordering cannot prove real chronology. Show the losing user the winning value and retain both edits.

**6. Integration identity is insufficient for echo detection.**  
Our PATCH changes city. A Flow changes owner in the same transaction. Ignoring the webhook loses owner. A delayed echo can also overwrite a subsequent sales edit.  
**Fix:** Correlate individual sent fields and values with an operation ID where available. Process additional or transformed fields normally. Store the Salesforce acknowledgement timestamp separately from the original edit version. Never promote an old echo over a newer genuine edit. Allow echoes before HTTP acknowledgement.

**7. The outbox has no recovery state machine.**  
The worker crashes after Salesforce accepts a PATCH but before local acknowledgement. Alternatively, a permanent 400 retries forever.  
**Fix:** Use `pending → leased → acknowledged`, with `lease_until`, attempt ID and expired-lease recovery. Reconcile ambiguous outcomes. Quarantine permanent validation failures with a repair/replay path. PATCH assignment may be repeatable while Salesforce automation still repeats side effects. State at-least-once delivery explicitly.

**8. Coalescing lacks ordering guarantees.**  
Pending city A, phone B, city C become only city C if the last payload wins. Concurrent workers can send C before A.  
**Fix:** Merge independently by field version, preserve explicit nulls, permit one in-flight operation per record and acknowledge only the exact included revisions. Never hold database locks during HTTPS.

**9. Duplicate detection and dependency ordering are incomplete.**  
The same change arrives with two event IDs and creates fictional history. An update arrives before its create, or a contact before its customer.  
**Fix:** Require a stable source change identifier or transaction/sequence combination. Value hashing can suppress legitimate repeated edits. Retain delivery IDs beyond the replay window, e.g. seven days, partition by date, and retain durable history uniqueness. Create incomplete record placeholders, merge late creates per field, and defer unresolved relationships.

**10. The watermark is unsafe.**  
A crash halfway through pagination or an edit during polling can permanently skip records.  
**Fix:** Use indexed `SystemModstamp` where available, a fixed upper bound, an overlapping lower bound, deterministic pagination and committed per-object checkpoints. Salesforce [getUpdated](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources-getupdated.htm) returns IDs and `latestDateCovered`, requiring additional reads. It does not return complete records. Prefer replay checkpoints for history.

**11. The limiter and 30-second guarantee are unproven.**  
A full 80-token bucket can exceed 100 calls in a rolling second. Measuring 50 calls over ten seconds hides bursts.  
**Fix:** Enforce rolling-window limits or evenly paced dispatch across creates, updates, retries, reconciliation and polling. Apply `Retry-After` globally. Reserve 20% headroom for uncertainty. At 200 ms average latency, sustaining 80/s requires approximately 16 concurrent requests. Specify burst and downstream latency bounds. Arbitrarily long throttling makes an unconditional SLA impossible.

### MEDIUM

**12. The demo is plausible but unverified.**  
All four required checks are planned. [PGlite is single-connection](https://pglite.dev/docs/multi-tab-worker), so `SKIP LOCKED` proves nothing about competing workers.  
**Fix:** Use one demo worker, pin dependencies and commit the lockfile. Test Node 20 on Windows, paths containing spaces, WASM initialization, abrupt termination and reopening the same disk directory. Assert rolling-second counts, history counts, final values on both sides and zero unwanted outbound calls. Exit nonzero on failure.

**13. Security and observability are unfinished.**  
A forged webhook changes ownership, or an error log exposes contact details.  
**Fix:** Assume supported webhook authentication, verify signatures before applying, validate allowed fields and redact PII. Page on oldest pending age >20 seconds while healthy, backlog >1,400 calls, or Salesforce failure rate >5% over five minutes. Track inbound lag and quarantined rows too.

**14. Explicit brief gaps remain.**  
The plan promises sections without closing their contents. Missing or incomplete items include quiet-hour rates, concurrent portal-user experience, exact field mappings, HTTPS diagram, additional webhook-field justification, risk rationale, complete paging thresholds and a timed walkthrough. The scenario mentions customer billing city, but the permitted field list assigns city only to contacts. Flag this discrepancy.

### LOW

**15. Submission mechanics risk losing evidence.**  
Starting another chat does not exempt earlier task-related chats. An ordinary ZIP can omit Git history. Include this review and every relevant original conversation unedited, verify a Git bundle restores history, and confirm the earlier of the interview or 24-hour deadline.

## 3. Corrected outage arithmetic

Assumptions for planning, pending client validation:

| Input | Assumption |
|---|---:|
| Portal peak / quiet | 10 / 1 edits/s |
| Salesforce peak / quiet | 5 / 0.5 edits/s |
| Outbound budget | 80 requests/s |
| Replay page | 1,000 changes |
| Replay processing | 500 changes/s |

Assume all six hours run at peak, all webhooks are lost, and live delivery resumes at recovery.

- Portal backlog = 21,600 × 10 = **216,000 edits**.
- Salesforce backlog = 21,600 × 5 = **108,000 changes**, or 108 replay calls.
- Replay first = 108,000 ÷ 500 = **216 seconds**.
- Additional portal edits during replay = 216 × 10 = 2,160.
- Net drain capacity = 80 − 10 = **70 calls/s**.
- Total = (216 + 218,160 ÷ 70) ÷ 60 = **55.5 minutes**.
- With 20% coalescing of the original backlog = (216 + 174,960 ÷ 70) ÷ 60 = **45.3 minutes**.

These estimates assume one write per distinct operation, no additional retries and adequate replay throughput. Additional reads and retries consume capacity. Five million records alone cannot establish edit frequency.

For healthy operation, a 1,400-call burst clears in 1,400 ÷ 70 = **20 seconds**, leaving ten seconds for processing and network latency. State these as assumed bounds and separately bound inbound delivery.

## 4. Missing client questions

- Is complete historical replay available, including actors, intermediate values and automation?
- Are conditional writes, unique external IDs and operation correlation already supported?
- What clock error and conflict policy are acceptable?
- What are actual burst rates, webhook delay guarantees and API latency percentiles?
- Is city a Customer field, Contact field or both?
- How are existing five million records matched and initially reconciled?
- What audit retention, webhook authentication and failed-edit notification are required?

Record what changes if each assumption proves false.

## 5. What to cut

Keep the design primary. Build the smallest executable proof of the four required checks and the rate cap. Cut production-style module boundaries, elaborate fake-server controls, speculative multi-worker locking, artificial commit targets and full catch-up implementation.

**Build in risk order:** history feasibility → conflict convergence → identity and retry safety → durable outbox → replay and capacity → demo.

The strongest interview demonstration would be the pending-portal-edit/newer-Salesforce-edit race. It exposes whether the architecture actually converges.

*Read-only review completed. No files were modified, and no code was executed for the proposed demo.*