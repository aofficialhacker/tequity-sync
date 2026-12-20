## Findings

1. **Blocker — `src/outbound/worker.ts:332–334`** — The no-op handler can permanently hide divergence. Salesforce already holds B, so PATCH B changes nothing. Before its response arrives, Salesforce changes to C, its webhook arrives, and finance saves B again. The delayed response overwrites the C baseline with B and closes the outbox. Replaying C is a duplicate. Only accept the no-op baseline if the stored Salesforce version has not advanced.

2. **Major — `src/core/threeWay.ts:40–44`** — A delayed full webhook can undo a delivered portal edit. Finance sets B at 10, Salesforce changes phone at 11 while city is A, the feed processes that phone change, and B lands at 12. The 11 o’clock full webhook arrives afterward. No portal edit is pending, so A beats B’s original timestamp and gets sent back. Reject observations older than the field’s confirmed baseline.

3. **Major — `src/core/applyChange.ts:261`** — `diff.every()` accepts subsets. A rejected PATCH contains bad email and valid city. Finance restores email to its Salesforce value. Only city now differs, but it remains parked indefinitely. Require equal field counts and matching values.

4. **Major — `src/core/applyChange.ts:256–261`** — Old quarantines suppress legitimate future edits. A is rejected, B is corrected and delivered, the validation rule disappears, then finance deliberately changes back to A. The old rejection still suppresses A. Retire obsolete quarantines when a correction succeeds.

5. **Major — `src/outbound/worker.ts:327–330`** — A fenced create stores `sf_id` without `sf_modstamp`. The next plan sees an existing record with a null timestamp and sends an unconditional PATCH. An intervening Salesforce edit can be overwritten. Persist the confirmed timestamp monotonically or require a read before updating.

6. **Major — `src/outbound/worker.ts:281–290`** — The breaker check precedes the asynchronous transaction. A guard starts healthy, waits for a record lock, another request opens the breaker, then the guard completes and sends anyway. Recheck generation and health immediately before dispatch.

7. **Major — `src/outbound/pacer.ts:47–49`** — A 429 arriving during the guard leaves values marked `sent` before anything leaves. If a portal edit invalidates the second guard, those unsent values remain echo-matchable. Separate validation from final send marking, or invalidate refused attempts.

8. **Major — `src/outbound/pacer.ts:40–53`** — One blocked database guard stalls every outbound call, including recovery reads. A record lock held for 40 seconds can stop unrelated records for 40 seconds. Bound database lock and statement waits. A thrown guard does release the chain, but its row remains leased until expiry.

9. **Major — `src/catchup/replay.ts:30–31`, `src/portal/portalApi.ts:90–93`** — Server Postgres can deadlock. Replay locks customer X, then needs contact Y. A portal edit locks Y, then requests `FOR SHARE` on X. Each waits for the other. Acquire related record locks in consistent order or retry aborted transactions. PGlite hides this.

10. **Major — `src/db/housekeeping.ts:32–43`** — Quarantine replay locks one set of records but updates a potentially larger set. A worker quarantines another record after the initial SELECT. A portal correction opens work after the retirement UPDATE. The final UPDATE can violate the unique index. Restrict both updates to the captured, locked records.

11. **Major — `src/outbound/salesforceClient.ts:101–130`** — A 429 with a dropped response body now becomes `retryable` before `Retry-After` is processed. Other callers can continue during the required pause. Handle 429 from headers immediately. Also validate successful write bodies. An empty 200 becomes `{}` and reaches the worker with an invalid date.

12. **Major — `docs/design.md:242,399–406`** — **71.5 minutes is mathematically correct**, but the throughput assumption is wrong. The pacer waits 13 ms *then* runs the guard. A 3 ms guard gives 62.5 writes/s, making even the conflict-free estimate approximately 70.7 minutes. Include guard latency in capacity and the 30-second estimate.

13. **Major — `src/core/applyChange.ts:117–118,173–176`** — A snapshot assigns phone 222 to Zoe. Another full webhook repeats 222 and replaces `cur_event_key`. Bob’s real earlier phone event arrives, but attribution now fails because the key no longer starts with `snapshot:`. Preserve snapshot provenance separately.

14. **Minor — `test/reviewFixes.test.ts:125–139`** — The A→B→C→B regression test can pass with the original rollback bug. C temporarily wins, then the final B restores the expected result. Assert the value and pending diff immediately after C.

15. **Minor — `scripts/demo.ts:232–240,274–276`** — Demo 5 selects the first completed PATCH, which can differ from the earliest started PATCH. Its small feed also never exercises pagination. Demo 6 accepts a fixed 900 ms pause even when the deadline is nearly two seconds away. Test multiple pages, minimum PATCH start time, and the actual advertised deadline.

## What is good

Canonical customer IDs, rolling inbound metrics, and recovery-loop exception handling are worthwhile fixes. Demo 4 and demo 8 are materially stronger. No permanent generation-counter refusal was apparent.

Read-only static review of the uncommitted diff. No files changed or tests rerun.