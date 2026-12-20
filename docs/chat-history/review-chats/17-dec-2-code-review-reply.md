# Verdict — hold the submission

The design reads well, but several guarantees are stronger than the implementation. The biggest risks are silent divergence, stale workers, and recovery that depends on timing.

Read-only review completed. `npm test` failed before executing tests because of a sandbox-related `tsx` error. The approval request to rerun outside the sandbox failed. I skipped the demo because `scripts/demo.ts:16` deletes existing data. No files changed.

## CRITICAL

**1. Successful writes can cause infinite retries.**  
`src/outbound/worker.ts:191–202`, `src/core/applyChange.ts:57–60`, `src/fake-salesforce/server.ts:82–85`

Send city and owner together. Automation overrides owner. The HTTP response arrives first and records the requested owner as Salesforce's baseline. The webhook carries the actual owner at the same timestamp. Strict `<` prevents correcting the baseline. Subsequent no-op PATCHes return the same timestamp forever.

**Fix** — distinguish provisional acknowledgements from authoritative Salesforce events. Let authoritative events correct equal-time baselines.

**2. Expired workers can still send and corrupt state.**  
`src/outbound/worker.ts:124–130,134–170,180–203`

Worker A plans a write, then waits through a long 429 pause. Its lease expires. Worker B reclaims the row. A subsequently sends its stale plan and updates baselines. Only `finish()` checks `attempt_id`.

**Fix** — renew leases while waiting, verify ownership immediately before dispatch, and fence every completion-side mutation. Re-plan after pacing.

**3. A corrected edit can disappear into quarantine.**  
`src/outbound/worker.ts:229–232`, `src/core/applyChange.ts:123–134`

An invalid email is in flight. Finance corrects it. The existing leased row prevents another enqueue. The original request returns 400 and quarantines the row, taking the valid correction with it.

**Fix** — version the planned work. Quarantine only if the failed version remains current. Otherwise retry the latest values.

**4. Restart bypasses replay-first recovery.**  
`src/outbound/worker.ts:36,44–47,85–95`, `docs/design.md:337–341`

The service crashes during an outage. Salesforce recovers before restart. `healthy` starts true, so workers drain before replay. An uncertain create can repeat an unconditional upsert over a newer Salesforce edit. Recovery now depends on subsequent feed delivery.

**Fix** — start in recovery mode, replay to a defined checkpoint, then enable draining. Resolve uncertain creates by external ID before updating existing records.

## HIGH

**5. Echo matching can erase genuine automation changes.**  
`src/inbound/webhook.ts:74–80`, `src/outbound/worker.ts:162–169`, `docs/design.md:297–305`

An automation restores a previously sent owner. It is classified as an echo and overwritten. Even failed and unsent plans qualify. The documented one-repair bound is unjustified.

**Fix** — correlate echoes with actual write/change identifiers. Track attempt outcomes and implement retention.

**6. Equal timestamps break ordering guarantees.**  
`src/portal/portalApi.ts:28–35`, `src/inbound/webhook.ts:96`, `src/core/applyChange.ts:60`

Two serialized portal saves in one millisecond are ordered by random UUID. The earlier save can win. Salesforce ties use mutable delivery IDs while baselines ignore equal timestamps entirely.

**Fix** — use a per-record portal sequence and stable Salesforce change sequence. Apply consistent ordering to baselines.

**7. 412 recovery races and invents history.**  
`src/outbound/worker.ts:208–216`, `src/core/threeWay.ts:41–50`

The row becomes pending before replay completes. Another worker can immediately repeat the 412. Failed replay can trigger a snapshot that attributes an earlier city change to the latest phone editor. Later feed delivery adds another history entry under a different ID.

**Fix** — retain ownership through recovery, distinguish failed replay from exhausted replay, and reconcile provisional snapshot observations with real events.

**8. The pacer guarantee fails across restarts.**  
`src/outbound/pacer.ts:13–15,31–43`, `src/outbound/salesforceClient.ts:59–60`

Restart immediately after several calls or a 429. Both spacing and pause state disappear. An HTTP-date `Retry-After` also produces `NaN`, potentially blocking callers indefinitely.

**Fix** — persist the cooldown, enforce restart spacing, use monotonic elapsed time, and parse both header formats.

**9. Quarantine replay can fail wholesale.**  
`src/service.ts:100–104`, `src/db/schema.sql:75–76`

A quarantined record receives another edit, creating a pending row. Bulk replay violates the partial unique index and rolls back every replay.

**Fix** — merge work per record and retire superseded quarantine rows.

**10. Invalid customer references strand work.**  
`src/portal/portalApi.ts:18–23`, `src/outbound/worker.ts:148–155`

An unknown customer UUID causes endless deferrals. Malformed UUIDs cause SQL errors. An empty create succeeds without ever opening an outbox row.

**Fix** — validate nonempty creates, customer UUIDs, existence and object type transactionally.

**11. Required chat history is missing.**  
`README.md:58`, `docs/problem-statement.md:175–181`

`docs/chat-history/` does not exist in the working tree or tracked files. Include every unedited chat, including this review, before submission.

## MEDIUM

**12. The outage arithmetic overstates throughput.**  
`docs/design.md:343–360,377–386`, `src/outbound/pacer.ts:19,31`

| Calculation | Rechecked result |
|---|---:|
| Six hours | 21,600 s |
| Portal / Salesforce edits | 216,000 / 108,000 |
| Replay at 1,000 events/s | 108 s |
| New portal edits | 1,080 |
| Total queued | 217,080 |
| Nominal drain at 70/s | 3,101.14 s |
| Nominal total | 53.49 min |
| Nominal coalesced total | 43.20 min |

Those calculations check out under the stated capacity. However, the 2% margin and integer-millisecond clock require at least 13 ms between releases at 80/s. Effective maximum is 76.92/s. Corrected totals are **55.86 minutes**, or **45.10 minutes** with coalescing.

The conflict estimate of 15,500 edits, 31,000 calls and 443 seconds ignores conflicts during the extension. Even nominally, continuous extra demand gives `(108 + 217080 / 60) / 60 = 62.1 minutes`. The claimed 61-minute upper bound fails. Exactly 108 full feed pages also require a 109th empty read.

**13. The 30-second worst case is unproven.**  
`docs/design.md:368–386`, `src/service.ts:41–64`

12.5% utilization, 24 concurrent calls and nominal 1,400/70 = 20 seconds are correct. Actual paced drain takes 20.92 seconds. P99 webhook latency and average API latency establish no worst case. Metrics use lifetime failures, immediate age alerts, and omit recovery growth and inbound p95.

**Fix** — specify bounded latency assumptions, calculate retry headroom and implement the documented alert windows.

**14. Full-record webhook handling is absent.**  
`docs/design.md:283–285,415`, `src/inbound/webhook.ts:87–98`

A full webhook applies unchanged fields as new edits, potentially reversing portal changes. Snapshot tests never exercise this endpoint.

**Fix** — implement an explicit payload mode and test it through HTTP.

**15. Demo assertions overclaim proof.**  
`scripts/demo.ts:183–185,203–217,233–236,259–270`

- **4** checks echo existence, not exactly one. Count matching rows after draining.
- **5** checks existence, not one creation or replay-before-write. Assert record count and ordered request traces.
- **6** resets traffic history after restart. Preserve timestamps across restart and inject 429s.
- **7** counts successful writes only. A stale PATCH rejected with 412 passes. Assert zero PATCH attempts.
- **8** checks quarantine count only. Verify stored error, no further retries and successful replay after correction.

## LOW

**16. Remaining document drift.**  
`docs/design.md:28,32–44,142–151,190,333–335`

Missing `changeId` falls back to `eventId`, not the proposed composite key. Acknowledged outbox rows accumulate. Sent-value pruning is absent. History can exceed 1.3M rows/day through multi-field edits and echoes. Claim ordering includes `next_attempt_at`. The circuit breaker stops ordinary retries during outages. Correct these statements and add alternative outcomes for every remaining assumption.

## What is good

- All 12 sections, four required rules, service choice and ordering fields are present.
- Transactional history, deduplication and outbox design are sound foundations.
- Feed events and their checkpoint commit atomically.
- The fake CRM and genuine process-kill scenario are useful.
- Eleven meaningful commits demonstrate incremental design decisions.