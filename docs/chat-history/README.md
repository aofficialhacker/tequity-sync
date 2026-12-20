# AI chat history for this task

Every AI chat I used for this exercise, unedited, in the order it happened. The files are byte-for-byte
exports; nothing inside them was reworded, shortened or reordered.

## Tools

- **Claude Code** (CLI and desktop app, model Opus 5.5): the main working session. I gave the
  instructions and made the decisions (rates, payload shape, tie rule, the unknown-order rule, what to
  fix and what to leave); it wrote the design doc, the code and the tests with me, and ran the checks.
- **OpenAI Codex CLI** (model GPT-6.3 Astra, high reasoning effort, read-only sandbox): used five times
  as an independent reviewer, of the plan and then of the code. Each review is kept as the prompt I sent,
  its final reply, and the full log of the run (every file it read and command it ran).

## Files

| File | What it is |
|---|---|
| `01-session-17-dec.txt` | Working session, 17 Dec: reading the brief, the plan, the plan review, assumptions, design doc, all the code, the demo, the first code review. It ends with the tool's safeguard errors; the session stopped there. |
| `02-session-20-dec.txt` | Working session, 20 Dec: fixing the first code review, then three more review rounds (explained, decided by me, fixed), the commits, and assembling this folder. |
| `review-chats/17-dec-1-plan-review-*` | Review of the plan before any code. |
| `review-chats/17-dec-2-code-review-*` | First review of the finished code (16 findings). |
| `review-chats/20-dec-3..5-review-round-1..3-*` | Three review rounds of the fixes (21, 15 and 10 findings). |

For each review: `-prompt.md` is what I sent, `-reply.md` is its answer, `-full.log` is the whole run.

## What is not here, and why

- **The start of the 17 Dec session.** That session was open before this task: it began with my
  own job-search work, which has nothing to do with this exercise and names other companies and people.
  `01-session-17-dec.txt` therefore starts at my first message about this task
  ("now lets focus on the tequity assignment..."). Everything from that message on is included.
- **Nothing else is left out.** The 20 Dec session file starts with my first message of that session
  about this task and runs to the end.

The commit history (`git log`) shows the same work as small commits, each stating its decision.
