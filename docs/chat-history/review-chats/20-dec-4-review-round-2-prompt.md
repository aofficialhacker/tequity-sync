You are a senior reviewer and tester. Be harsh and specific. This is a READ-ONLY review: do not edit, create or delete any file, and do not run npm install. You may read any file and run read-only commands (git diff, git log, git show, cat, grep, rg).

## The project

D:\FREELANCING PROJECT 2\Tequity Project (the current directory): a take-home for a two-way sync of customers and contacts between Salesforce (faked in src/fake-salesforce) and a portal on Postgres (PGlite). TypeScript, Node 20+. Brief: docs/problem-statement.md. Design (graders check that code matches it): docs/design.md.

## What to review: ONLY the uncommitted fixes (`git diff HEAD`), and check they did not break anything

Your previous review found 21 issues. The author fixed all except #13. The fixes, in short:
- #1/#3/#5 (decision by the author: when Salesforce's change time is UNKNOWN and a portal edit to the same field is waiting, the portal edit wins): `observeChangedField` in src/core/threeWay.ts and `recordUnknownOrder` / `hasPendingPortalEdit` in src/core/applyChange.ts. Snapshots and full-record webhook fields that differ from the baseline go through it. A later real event no longer moves the current version's time back; it only names the author (cur_actor) and sets replaced_by on the snapshot row, the latest matching event wins the attribution. New history column unknown_order.
- #2: Pacer.take(guard) runs the guard inside the pacer turn; spacing measured after the guard; a refused turn uses no slot; a pause that arrives during the guard makes the turn wait and re-run the guard.
- #4: customerId stored lower-case; plus a safety net in the worker: a 2xx whose lastModifiedDate is not newer than the planned modstamp is a no-op write, and the sent values become the baseline.
- #6: lease renewed by a timer during 412 recovery; reread() checks ownership in its transaction.
- #7: the guard also requires the same sf_id and sf_modstamp as at plan time; a create's sf_id is stored even when the result is fenced.
- #8: breaker generation counter; the guard refuses plans made before the breaker last opened, and refuses while unhealthy.
- #9: ensureOutbox does not queue a record whose differing values equal exactly the values of its newest quarantined attempt.
- #10/#11: lockRecord (records row FOR UPDATE) first in the webhook path, every worker transaction and quarantine replay; lock order records -> field_state -> outbox.
- #12: unreadable / unparseable 2xx body = retryable; replay checks the events array; catchUp never rejects; probeLoop catches errors.
- #14/#15/#21: docs (71.5 min worst case with 3 extra calls; the 30 s promise as a conditional estimate; history partitioning and test-count wording).
- #16: inbound p95 filtered on read; age alert evaluated by a 5 s timer.
- #17-#20: demo 4 sends city+owner with the HTTP answer before the webhook (verified: it FAILS if the provisional-baseline fix is removed); demo 5 checks the feed was read to its end before the first write started; demo 6 queues 3 records behind an injected 429; demo 8 uses a removable validation rule, checks no retry after a Salesforce edit to the parked contact, and that the replay itself delivers.

Already run by the author: tsc clean, `npm test` 29/29, `npm run demo` 8/8 (the sandbox may block tsx; you do not need to run them).

## Focus

1. Does each fix close its finding fully? Give a concrete sequence of events if not.
2. Regressions the fixes introduced, especially: deadlocks or lock-order violations (e.g. the portal createRecord path, the customer placeholder in the webhook path, ensureOutbox on a customer record from inside a contact's transaction); the pacer guard running a DB transaction inside the pacer chain (can it stall all calls? what if the guard throws?); the no-op write net hiding a real divergence; the parked-values check suppressing work it should not; the unknown-order rule making the sides diverge permanently; the generation counter refusing forever.
3. Doc vs code for the changed parts. Re-check the 71.5 minute arithmetic.
4. Any demo or unit test that would still pass if its rule were broken.

## Already decided, do not raise again

- #13 schema migration: not done; documented in design section 12 as out of scope (nothing deployed, demo starts empty).
- Pacer state is NOT persisted across restarts (stated limit).
- docs/chat-history/ is missing on purpose (the author adds it himself).
- Missing changeId falls back to eventId (documented, A13).
- The echo window cannot match exactly (stated limit in R7).
- When the order is unknown the portal edit wins (the author's decision, documented in R8).

## Output

One finding per item: severity (blocker / major / minor), file:line, what goes wrong with a concrete sequence of events, and the suggested fix. Then at most 3 lines on what is good. Plain language, under ~900 words. End with "NO FINDINGS" if there is nothing.
