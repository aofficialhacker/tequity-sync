# 10-minute walkthrough (speaker notes)

The order follows the brief: assumptions and open questions, then the diagram, then the rules, then the arithmetic.

## 0:00–2:00 Assumptions and open questions (design §1)

- The three that change the design most:
  - **A3, the change feed.** Can we read what changed during the outage, with the actor and every intermediate value? If yes, no history is lost. If we only get snapshots, current values still converge through the three-way compare, but the intermediate history from inside the outage is gone. I say so instead of hiding it.
  - **A1, the edit rate.** I assumed 10 portal edits/s and 5 Salesforce edits/s at peak. All the arithmetic scales linearly with it.
  - **A9, the external id field `Portal_Id__c`.** It makes portal creates safe to retry. The brief says Salesforce stays as it is, so this is a request to the client.
- Then mention that A8 (city is on Contact, though the story says "billing city") was flagged, not guessed silently.

## 2:00–3:30 Who calls whom (design §2)

- Salesforce → us: a signed webhook. We acknowledge only after the commit.
- Us → Salesforce: the record API (upsert by external id, conditional PATCH), plus the change feed for catch-up.
- One process, two roles. **Only Postgres rows cross between the webhook side and the worker.**

## 3:30–7:30 The rules (design §7–9)

- **Current value:** per field, the largest `(version_at, source_priority, event_key)`.
  - `version_at` is `occurredAt` on a webhook.
  - On a portal save it is the Postgres clock after the row lock.
- **History:** every edit is kept, winners and losers.
- **Duplicate:** `eventId` once, plus a unique key on `(source, changeId, field)`, which covers a redelivery under a new id.
- **Out of order:** an older event loses on the tuple and is kept as `superseded`.
- **Loop:**
  - we only send when our current value differs from what Salesforce holds;
  - echoes are matched per field against the values we sent;
  - automation fields still apply.
- **Convergence, the subtle one:**
  - the outbox says "this record needs syncing", not "send this value";
  - the worker sends the current winner at send time;
  - so a stale queued portal value is never pushed over a newer Salesforce edit.
  - That is demo 7.

## 7:30–9:30 The arithmetic (design §10–11)

- **Steady state:** 10 edits/s against an 80/s budget, under 1 s typical. A 1,400-call burst clears in 1,400 ÷ 70 = 20 s, which is the paging threshold.
- **The outage:**
  - 6 × 3,600 × 10 = 216,000 queued;
  - replay 108,000 Salesforce events in about 108 s first;
  - then (216,000 + 1,080) ÷ 70 = 3,101 s;
  - **≈ 53.5 min**, or about 43 min with 20% coalescing, and at most about 61 min with conflicts.
- **Paging:**
  - oldest pending row over 20 s;
  - backlog over 1,400;
  - Salesforce failures over 5% for 5 min.

## 9:30–10:00 Where I pushed back

- **On the AI review:** I kept a small three-way compare that the reviewer suggested cutting, because it is what stops a stale snapshot from overwriting a newer portal edit.
- **Two bugs my own tests found:**
  - the echo check against only the last sent value;
  - the pacer bursting when the event loop ran late.
- **If asked to run the demo:** `npm run demo`. Scenarios 2, 3 and 5 are the ones they named.
