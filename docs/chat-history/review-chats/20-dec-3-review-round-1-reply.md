**Verdict — hold the submission.** The fixes improve the original implementation, but several correctness guarantees still fail under plausible event sequences. The most serious remaining issues concern reconciliation, pacing and quarantine.

Read-only review of all three commits against the previous findings. No files changed, dependencies installed, or tests rerun.

## Blockers

1. **blocker — `src/core/applyChange.ts:103–135` — Snapshot reconciliation loses a legitimate portal winner (#7).**  
   Salesforce changes city to Pune at 10:00. Finance enters Noida at 10:30. Salesforce changes phone at 11:00. A snapshot assigns Pune the 11:00 timestamp, defeating Noida. The real city event arrives and downgrades Pune to 10:00, but Noida is never reconsidered. Both copies settle on the wrong city.  
   **Fix:** Recompute the winner from authoritative history after replacing a snapshot, then ensure outbound convergence.

2. **blocker — `src/outbound/salesforceClient.ts:78–83` — The guard breaks rate enforcement (#2, #8).**  
   At 5/s, pacer releases occur at 0, 204, 408, 612, 816 and 1,020 ms. Delay the first database guard by 50 ms. Six requests can now start within 970 ms. A 429 arriving during a guard can likewise be ignored by that caller.  
   **Fix:** Serialize guard completion and actual dispatch through the pacer. Record spacing at dispatch.

3. **blocker — `src/inbound/webhook.ts:113–128` — Full payloads can permanently erase newer portal edits (#14).**  
   Known city is Delhi. Salesforce changes it to Pune at 10:00, but delivery is delayed. Finance enters Noida at 10:30. An 11:00 phone webhook includes Pune. The handler invents an 11:00 city edit by the phone editor. The real 10:00 event subsequently loses.  
   **Fix:** Treat inferred full-record differences as provisional observations and resolve them against authoritative field events.

4. **blocker — `src/portal/portalApi.ts:34–41`, `src/core/applyChange.ts:80–84` — Valid UUID casing can cause infinite PATCHes (#1, #10).**  
   An existing contact references a lowercase customer UUID. Submit the identical UUID uppercase. Validation succeeds, but field comparison is textual. Salesforce receives the same translated ID, performs no change and returns the previous timestamp. The provisional baseline refuses to advance, leaving a permanent difference.  
   **Fix:** Store the canonical UUID returned by Postgres.

## Major

5. **major — `src/core/applyChange.ts:103–105` — Reconciliation matches unrelated historical edits (#7).**  
   Salesforce changes A→B→C→B. A snapshot observes the final B. The first delayed B event claims the snapshot, allowing the intervening C to become current and potentially be sent back.  
   **Fix:** Reconcile against ordered feed progress and the latest matching authoritative edit.

6. **major — `src/outbound/worker.ts:290–302,342–350` — 412 recovery still expires and writes unfenced results (#2, #7).**  
   Replay takes 40 seconds against a 30-second lease. Another loop reclaims the row. The original worker can still apply a snapshot and enqueue work.  
   **Fix:** Renew during recovery and verify ownership inside the snapshot transaction.

7. **major — `src/outbound/worker.ts:233,250–267` — The guard ignores record identity (#2, #4).**  
   A create succeeds after its lease expires. Its result is discarded. Another attempt plans an unconditional upsert. The delayed create event attaches `sf_id` while the pending field differences remain identical. The guard permits the obsolete upsert.  
   **Fix:** Recheck `sf_id`, modification time and translated wire values. Preserve safely attachable create IDs independently of acknowledgement ownership.

8. **major — `src/outbound/worker.ts:84–97,226–235` — Recovery does not stop already queued sends (#4).**  
   Worker A encounters a network failure. Worker B is waiting in the pacer. Salesforce returns before the next probe. B's guard never checks `healthy`, so it sends before replay.  
   **Fix:** Invalidate outstanding plans when the breaker opens and check recovery generation before dispatch.

9. **major — `src/inbound/webhook.ts:128`, `src/core/applyChange.ts:194–199` — Quarantine silently retries (#9).**  
   An invalid email is quarantined. The periodic feed replays an already processed event for that contact. `ensureOutbox()` sees the unresolved email and creates another pending row. Salesforce rejects it again.  
   **Fix:** Suppress unchanged quarantined work until correction or explicit replay.

10. **major — `src/outbound/worker.ts:323–326` — Corrected edits can still disappear on server Postgres (#3).**  
    The rejection transaction reads the old difference. Finance commits a correction before `finish()`, finding the leased row already open. The rejection then quarantines it. PGlite serialization hides this race.  
    **Fix:** Lock the record consistently across saves, difference checks and completion.

11. **major — `src/db/housekeeping.ts:30–38` — Replay remains vulnerable to concurrent saves (#9).**  
    On server Postgres, a save can insert pending work between retirement and requeue. The second UPDATE then violates the partial unique index.  
    **Fix:** Serialize replay with record saves or use conflict-safe per-record insertion.

12. **major — `src/outbound/salesforceClient.ts:94–98`, `src/outbound/worker.ts:113` — Recovery can die on a truncated response.**  
    Feed headers arrive with 200, then the connection drops. The client converts the failed body read into `{}`. Replay dereferences missing `events`, and `probeLoop()` has no exception handler.  
    **Fix:** Validate successful response bodies and catch recovery exceptions with backoff.

13. **major — `src/db/schema.sql:15–101` — Existing databases cannot upgrade.**  
    Restart HEAD against an e27a48e database. `CREATE TABLE IF NOT EXISTS` leaves the old columns and status constraint intact. Queries referencing `sf_key`, `status` or `replaced_by` fail.  
    **Fix:** Add an explicit schema migration preserving pending work.

14. **major — `docs/design.md:394` — 65.4 minutes is not a worst-case bound (#12).**  
    A conflict can cost a failed PATCH, unshared feed GET, snapshot GET and successful PATCH. That is three additional calls. At five conflicts/s, `(108 + 217080 / 51.9) / 60` gives **71.5 minutes**.  
    **Fix:** Model this branch separately and state the sharing assumption.

15. **major — `docs/design.md:412–427`, `docs/walkthrough.md:41` — The 30-second guarantee remains unsupported (#13).**  
    The depth alert cannot constrain backlog. Percentiles cannot establish maximum latency. A retryable failure also opens a breaker with a default 10-second probe interval, already exceeding the claimed eight-second slack in some cases.  
    **Fix:** Present 22 seconds as a conditional estimate and specify enforceable capacity, latency and recovery bounds.

## Minor

16. **minor — `src/service.ts:43–46,72–90` — Alert windows are inaccurate (#13).**  
    After six idle minutes, inbound p95 still reports old samples. Two bad metrics polls a minute apart can also conceal recovery between them.  
    **Fix:** Filter samples on read and evaluate age independently of scraping.

17. **minor — `scripts/demo.ts:173–192` — Demo 4 misses the original regression (#15).**  
    Only city is submitted. Removing provisional baseline correction still passes because owner was never sent.  
    **Fix:** Submit city and owner together and force response-first delivery.

18. **minor — `scripts/demo.ts:208–229` — Demo 5 cannot prove completed replay.**  
    Starting the feed request and immediately draining can pass. Salesforce also remains down during restart.  
    **Fix:** Restart with Salesforce already available and delay a second feed page containing a conflicting edit.

19. **minor — `scripts/demo.ts:251–263` — Demo 6 cannot prove global throttling.**  
    Removing `pacer.pause()` still passes because the single rejected row has its own retry delay.  
    **Fix:** Queue independent records and verify dispatch against the actual HTTP-date deadline.

20. **minor — `scripts/demo.ts:300–306` — Demo 8 cannot prove replay works.**  
    Salesforce already has the correction before replay. Simply retiring every quarantined row would pass.  
    **Fix:** Inject a removable Salesforce rejection and require replay itself to deliver the unchanged pending value.

21. **minor — `docs/design.md:164–165`, `README.md:41`, `docs/walkthrough.md:58` — Remaining documentation drift (#16).**  
    History is unpartitioned, acknowledged outbox rows remain seven days, and eight regression tests do not cover every finding.  
    **Fix:** Correct all three claims.

## What is good

- The provisional baseline closes the original automation ordering example.
- The 19-digit sequence sorts correctly throughout the positive PostgreSQL bigint range.
- Retry-After parsing, transactional customer validation and retention pruning are worthwhile improvements.
- The 76.9/s ceiling, 109 static-feed reads and rounded 55.9/45.1/65.4-minute calculations check out under their stated throughput models.