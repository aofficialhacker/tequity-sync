You are a principal engineer with 15+ years building integration and data-sync systems (Salesforce integrations, outbox/inbox patterns, CDC, idempotency, rate-limited clients). Review a design-and-build PLAN for a take-home exercise. Be harsh and specific. Do NOT write code and do NOT modify any files; this is a read-only review.

Read these two files:
1. The client's brief (raw HTML; read the text): C:\Users\visha\Downloads\Round1-Problem Statement.html
   (Same text as Markdown: D:\FREELANCING PROJECT 2\Tequity Project\docs\problem-statement.md)
2. The plan to review: C:\Users\visha\.claude\plans\crystalline-shimmying-kitten.md

Find every loophole, gap, wrong rule, and unclosed number. In particular, check:
- Does every requirement and every "say X / state Y / name the field / mark as assumption" instruction in the brief have a matching item in the plan? List any the plan misses.
- Conflict rule: per-field last-writer-wins comparing Salesforce occurredAt with our Postgres now(). Clock skew between two systems, ties, a portal edit whose outbound call is still pending when a newer Salesforce webhook arrives for the same field, and what the portal then sends Salesforce. Is the rule justifiable and convergent (do both sides end with the same value)?
- Duplicate/out-of-order: dedup by eventId only. What if Salesforce redelivers the same change with a new eventId? Retention of processed_events at scale. Creates arriving after updates for an unknown recordId. Contact arriving before its Customer.
- Loop rule: "changedBy = integration user means echo". What if a Salesforce automation (flow/trigger) changes other fields in the same transaction as our update? What if a real sales user edits between our PATCH and the echo? Does the echo carry occurredAt that must update version_at?
- Portal creates: no sf_id yet, an external id assumption, a duplicate create on retry/timeout (request succeeded but response lost), coalescing a create with later updates.
- Outbox: coalescing correctness (field-level merge, ordering), FOR UPDATE SKIP LOCKED with PGlite (single connection: does it even apply?), poison rows (400 validation errors from Salesforce), the 'sent' state after a crash mid-call, at-least-once vs idempotent PATCH.
- Rate limit: the token bucket counting retries, catch-up poll calls and creates; behaviour under 429 with Retry-After; whether 80 req/s against 100 cap is argued; the 30-second SLA under the assumed peak rate (Little's law / queue math), not just outage drain.
- Outage arithmetic: is it correct and complete? It must include the catch-up poll and Salesforce-side edits, coalescing effects, and whether "unreachable" means webhooks from Salesforce also stop. Are the assumed rates stated and defensible for 5M records?
- Catch-up: the watermark choice (SystemModstamp vs LastModifiedDate), overlap window, pagination, records changed during the poll itself, and applying polled full records through a per-field rule without per-field timestamps (polled records have only a record-level modstamp). This one is subtle; say exactly what breaks and propose the fix.
- History requirement: "who changed the phone/city", and "dropping history counts as losing a change". Does the plan keep history for coalesced and overwritten edits on both sides, including Salesforce edits made during the outage that we only learn about from the poll (we lose the intermediate values and actors)? Is that stated honestly as a limit?
- Demo: does it satisfy "npm install plus one command from a fresh checkout", Node 20+, enforce the cap it is given, and the four checks (duplicate, older-after-newer, no echo back, pending call survives restart while fake Salesforce is down)? Is PGlite a sound choice; any Windows/WASM gotchas?
- Evaluation criteria: is the subproblem ORDER justified by risk? Is there anything the graders will ask on the call that the plan cannot answer?
- Anything over-engineered for a 4-hour exercise that should be cut, and anything missing that a senior reviewer would expect (metrics thresholds, observability, security of the webhook endpoint such as signature/auth, PII in logs).

Output format:
1. A verdict in 2 lines.
2. Findings ranked by severity: CRITICAL / HIGH / MEDIUM / LOW. Each finding has: the problem; the concrete failure scenario (inputs leading to a wrong result); and the fix to put in the plan (specific rule, field, table or number).
3. A corrected outage arithmetic block with your assumed rates, showing the division.
4. Questions for the client that the plan is missing.
5. What to cut.
Keep it under ~1,500 words. Plain language.
