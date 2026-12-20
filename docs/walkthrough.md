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

- **The budget is 76.9 calls/s, not 80:** calls leave at least 13 whole milliseconds apart, and 1000 ÷ 13 = 76.9.
- **Steady state:** 10 edits/s against that budget, under 1.5 s typical.
- **30 seconds, as an estimate with conditions:** a 1,400 backlog takes 1,400 ÷ 66.9 = 20.9 s, plus a 0.1 s poll, plus a 1 s call, so about 22 s. It breaks on a long 429, a slow write, or a server error, which pauses sending until the next probe (up to 10 s). The age alert says when.
- **The outage:**
  - 6 × 3,600 × 10 = 216,000 queued;
  - replay 108,000 Salesforce events in about 108 s first (108 feed reads; the feed's newest replay id says where the end is);
  - then (216,000 + 1,080) ÷ 66.9 = 3,244 s;
  - **≈ 55.9 min**, or about 45 min with 20% coalescing; about 65 min if Salesforce users conflict at full rate the whole time, and 71.5 min if every conflict also needs its own feed read and a re-read.
- **Paging:**
  - oldest pending row over 20 s for 1 minute;
  - backlog over 1,400;
  - Salesforce failures over 5% in the last 5 min.

## 9:30–10:00 Where I pushed back

- **On the AI review:** I kept a small three-way compare that the reviewer suggested cutting, because it is what stops a stale snapshot from overwriting a newer portal edit.
- **Two bugs my own tests found:**
  - the echo check against only the last sent value;
  - the pacer bursting when the event loop ran late.
- **A second AI review of the finished code** found real holes, and I fixed them with a regression test each. The one I would show:
  - our write's HTTP response set the baseline, so automation changing a field in the same save could never correct it, and the worker re-sent forever.
  - Fix: the response is provisional, and a real event at the same time wins.
- **A rule I chose in the second round:** when Salesforce's change time is unknown (a snapshot) and a portal edit is waiting, the portal edit wins, like an exact tie. The real event decides later if it was newer.
- **What I declined from that review:** storing pacer state across restarts. A restart costs at most one burst that Salesforce answers with a 429, which we already honour. Stated as a limit.
- **If asked to run the demo:** `npm run demo`. Scenarios 2, 3 and 5 are the ones they named.
