# Two-way sync: Salesforce ↔ Tequity portal

Round 1 exercise.
- **The design is in [`docs/design.md`](docs/design.md).** It is the main deliverable.
- The brief is in [`docs/problem-statement.md`](docs/problem-statement.md).
- The 10-minute walkthrough is in [`docs/walkthrough.md`](docs/walkthrough.md).

## Run it

Needs Node.js 20.6 or newer. Nothing else: no Docker, no database server.

```
npm install
npm run demo
```

The demo starts a **fake Salesforce** and **our service** as two separate processes. Then it plays 8 scenarios against them and prints PASS or FAIL for each:

1. **The brief's story.**
   - A Salesforce user creates a contact.
   - A finance user fixes the city in the portal.
   - A sales user changes the phone in Salesforce.
   - Both changes survive on both sides, and the history names each author.
2. **Duplicate webhooks.**
   - The same `eventId` arrives twice.
   - The same change arrives again under a new `eventId`.
   - A webhook with a forged signature is rejected with 401.
3. **Out of order.** An older webhook arrives after a newer one. The newer value stays current; the older one is kept in history.
4. **Loop.** We send city and owner; Salesforce automation overrides the owner in the same save, and Salesforce's answer reaches us before its webhook. Exactly one PATCH and one echo row: the automation's owner is applied, the baseline agrees, and nothing is re-sent.
5. **Outage.**
   - Salesforce goes down while portal edits queue up.
   - The service process is **killed** and restarted; the pending work and its attempt counts survive, and the new process starts in recovery mode.
   - When Salesforce returns, the change feed is read to its end (recovering the webhook that was lost) before the first write starts. The portal-created customer exists exactly once.
6. **Rate cap.** With the cap set to 5/s, no rolling second ever holds more than 5 calls, and there are no 429s. Then Salesforce answers one call with a 429 whose `Retry-After` is an HTTP-date: all 3 queued records wait out the pause, then each lands once.
7. **Race.** A queued portal edit is beaten by a *newer* Salesforce edit. Both sides converge on the Salesforce value, and the stale value is never even attempted (0 PATCH calls).
8. **Quarantine.** When Salesforce rejects a value (a validation rule), the work is parked with Salesforce's error and not retried, even when a sales user then edits the same contact. Once the rule is lifted, the quarantine replay itself delivers the value, and nothing stays parked.

Process logs go to `data/demo/logs/`. The demo exits non-zero if any scenario fails.

```
npm test          # unit tests: ordering, apply rule, three-way compare, pacer, and regression tests for the code-review findings that can be tested without the network (the others are covered by the demo)
npm run typecheck
```

## Layout

| Path | What it is |
|---|---|
| `src/core/` | The rules: `order.ts` (which edit is current), `applyChange.ts` (apply plus history), `threeWay.ts` (snapshot compare), `fields.ts` |
| `src/db/schema.sql` | Postgres schema. It runs on PGlite (Postgres in WASM) here and unchanged on a Postgres server |
| `src/db/housekeeping.ts` | Retention pruning (7 days) and the per-record quarantine replay |
| `src/inbound/` | Webhook endpoint: signature, dedupe, placeholders, echo check |
| `src/portal/` | Portal API: create, edit, read with history |
| `src/outbound/` | Worker (outbox leases, recheck, conditional PATCH, retries), pacer, Salesforce client |
| `src/catchup/replay.ts` | Change-feed replay from a committed checkpoint |
| `src/service.ts` | Our process: HTTP plus worker. `GET /metrics` exposes the paging numbers |
| `src/fake-salesforce/server.ts` | The fake CRM: record API, 429s, outage switch, signed webhooks, change feed, fault knobs |
| `scripts/demo.ts` | The demo |
| `docs/chat-history/` | The AI chats used for this work, unedited |

## Running the pieces by hand

```
npm run fake-sf      # :4100, sends webhooks to :4000
npm run service      # :4000, data in ./data/portal, 80 calls/s budget
```

Settings come from environment variables: `SF_RATE`, `WORKERS`, `PROBE_MS`, `MAX_BACKOFF_MS`, `FEED_POLL_MS`, `LEASE_MS`, `HOUSEKEEPING_MS`, `DATA_DIR`, and `WEBHOOK_PAYLOAD` (`changed`, the default, or `full` for webhooks that carry the whole record). See `src/service.ts`.

Operations: `GET /admin/quarantine` lists parked rows with Salesforce's error; `npm run replay-quarantine` re-queues them after a fix.
