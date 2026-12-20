You are a senior reviewer and tester. Be harsh and specific. This is a READ-ONLY review: do not edit, create or delete any file, and do not run npm install. You may read any file and run read-only commands (git log, git diff, git show, cat, grep, rg).

## The project

D:\FREELANCING PROJECT 2\Tequity Project (the current directory): a take-home for a two-way sync of customers and contacts between Salesforce (faked in src/fake-salesforce) and a portal backed by Postgres (PGlite). TypeScript on Node 20+.
- Brief: docs/problem-statement.md. Design (the main deliverable, graders check that code matches it): docs/design.md.
- Code: src/core (ordering + apply rule + three-way compare), src/inbound/webhook.ts, src/portal/portalApi.ts, src/outbound (worker, pacer, Salesforce client), src/catchup/replay.ts, src/db (schema, housekeeping), src/service.ts, scripts/demo.ts, test/.

## What changed (review THIS)

An earlier review of this repo is at ../Tequity_handoff/codex_code_review.md (findings 1-16). The three commits after e27a48e fix those findings. See them with `git diff e27a48e..HEAD` and `git log e27a48e..HEAD` (the commit messages state the decision per finding). In short:
- Our write's HTTP response now sets a PROVISIONAL Salesforce baseline; a real Salesforce event at the same timestamp replaces it. Baselines are ordered by (sf_at, sf_key).
- The worker checks ownership right before sending (a guard after the pacer wait: renews the lease, re-plans, marks outbound_sends 'sent'), and fences every result write on attempt_id.
- A 400 quarantines only if the rejected values are still current; otherwise it retries.
- The worker starts unhealthy and replays the change feed before draining (restart = recovery). The 412 path keeps its lease, backs off on a failed feed read, and only re-reads (snapshot) when the feed was read to its end. A real event later "reconciles" a snapshot (takes over the current version, marks the snapshot history row replaced_by).
- Echoes match only outbound_sends rows with status 'sent', within 15 s before / 2 s after occurredAt.
- Portal saves use a DB sequence key taken after the row lock; Salesforce R1 ties use changeId.
- Retry-After parsed as seconds or HTTP-date; quarantine replay merges per record (retired status); save validation (empty create, customerId must be an existing customer uuid); 5-minute alert windows; WEBHOOK_PAYLOAD=full mode with observeUnchanged; 7-day pruning job.
- Demo checks 4-8 made strict; design doc arithmetic corrected (76.9 calls/s effective ceiling, 55.9 / 45.1 / 65.4 minutes, 109 feed reads, ~22 s worst case for the 30 s promise).

Already run by the author (you do not need to run them; the sandbox may block tsx): `npx tsc --noEmit` clean, `npm test` 22/22 pass, `npm run demo` 8/8 pass, also from a fresh clone.

## Focus

1. Did each fix actually close its original finding? Name any that only partly closes it, with a concrete sequence of events.
2. NEW bugs introduced by the fixes: races between the guard and the HTTP call, the fence dropping a result that should be kept (e.g. sf_id of a create), the reconcile rule in applyChange misfiring, observeUnchanged re-dating wrongly, the echo window misclassifying, recovery mode never ending or ending too early, quarantine replay edge cases, the sequence key ordering (lexical compare of lpad), validation rejecting legal input.
3. Doc vs code: any rule, number, column, function name or behaviour in docs/design.md, README.md or docs/walkthrough.md that the code does differently or not at all. Re-check the arithmetic in design sections 10 and 11.
4. Demo honesty: any demo check that would still pass if the rule were broken.

## Already decided, do not raise again

- Pacer state is NOT persisted across restarts (a stated limit in design section 6, the author's decision).
- docs/chat-history/ is missing on purpose: the author adds it himself before submission.
- Missing changeId falls back to eventId (documented in A13 as what the code does today).
- The echo window cannot match exactly because Salesforce's write response has no change id (stated limit in R7).

## Output

One finding per item:
- severity: blocker / major / minor
- file:line
- what goes wrong, with a concrete sequence of events
- the suggested fix

Then at most 5 lines on what is good. Plain language, under ~1,200 words. End with "NO FINDINGS" if there is nothing.
