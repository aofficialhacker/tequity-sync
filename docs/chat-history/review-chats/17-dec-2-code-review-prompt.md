You are a principal engineer reviewing a take-home submission before it goes to the client. Be harsh and specific. This is a READ-ONLY review: do not modify files, do not run npm install. You may read any file in this repo and run read-only commands (git log, cat, grep). You may run `npm test` and `npm run demo` only if node_modules already exists (it does).

Repo: the current directory (D:\FREELANCING PROJECT 2\Tequity Project).
- Brief: docs/problem-statement.md
- Design: docs/design.md (the main deliverable; graders check that code matches it)
- Code: src/ (core rules in src/core, webhook in src/inbound, portal API in src/portal, worker/pacer/client in src/outbound, feed replay in src/catchup, fake Salesforce in src/fake-salesforce), scripts/demo.ts, test/.

Find:
1. CORRECTNESS BUGS in the code: race conditions, wrong SQL, lost updates, a path where the two sides can end with different values, a path where history is lost or duplicated, an echo misclassified, a retry that can double-create, lease/attempt_id mistakes in src/outbound/worker.ts, feed replay checkpoint mistakes, pacer guarantee holes, anything that breaks after a process restart. For each: file:line, a concrete sequence of events that triggers it, and the fix.
2. DOC vs CODE MISMATCHES: any rule, number, table, column, function name or behaviour that docs/design.md states but the code does differently (or not at all). The brief says: "A rule that is only in the document, and a demo that does something else, will come up on the call."
3. BRIEF GAPS: any explicit brief requirement the doc or code still misses (the 12-section outline, the four rules with numbers, "say which you choose", "name the field", "show the division", etc.).
4. ARITHMETIC: re-check every number in design sections 10 and 11.
5. DEMO HONESTY: does any demo scenario pass for the wrong reason (e.g., asserts something trivially true, or would pass even if the rule were broken)? Name the scenario and how to make it a real check.

Output: findings ranked CRITICAL / HIGH / MEDIUM / LOW, each with file:line, the failure scenario and the fix. Then a short list of what is good (max 5 lines). Under ~1,200 words. Plain language.
