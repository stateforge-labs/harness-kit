# Round 4 discard rule (fixed before any round 4 number was read; committed before the first measured run)

Study question: Claude Code PreToolUse and PostToolUse, our AOT binary (command hook, exec form) against the loopback http relay, warm.

Sample = one hook (one PreToolUse or PostToolUse as Claude Code ran it). A sample is discarded only if one of these holds:

1. The health check failed for its session: before every session the script checks that the local front answers, the hooks-server behind it answers `/healthz`, and the agent socket unit is active (`health4.tsv`, column 4 `ok` or `fail`). A `fail` discards every sample of that session. (The local front stands in for the gateway; it is the only gateway/front check that exists on this setup. The real gateway is not crossed.)
2. The server's Server-Timing row for that hook is missing. The front writes one row per hook request (`event`, receive time). A hook has a row if, among the rows of its session window with the same event, one is left unclaimed whose receive time lies inside the hook's start/end interval (plus or minus 5 ms); rows are claimed in time order. Without a row the hook never reached the server.

Never discarded: a slow sample, a sample at high load, the first sample of a session. A hook that Claude Code reports as not successful (error, timeout) is not a latency sample either; it is counted and listed apart as `errors` (it normally also has no Server-Timing row).

The count discarded and the count of errors are printed under every table. Load1 (`/proc/loadavg`) is recorded before each session (`health4.tsv`) and at the end of each session (`runs.tsv`), and printed next to every sample.

Fixed design (also before any number):
- Rotation: session k (1 based) of a phase runs variant `binary http http binary` repeated, `ROT[(k-1) % 4]`; one warm-up session per variant first, kept apart.
- Part 1: 28 sessions per variant, each asks for 4 sequential Bash calls (`true`), so up to 112 PreToolUse and 112 PostToolUse hooks per variant. Hooks that Claude Code ran in a segment with more than one tool call are not part of part 1.
- Part 2: 36 sessions per variant, each asks for 3 parallel Bash calls in one assistant message. A turn is the set of hooks of one event between two API requests; only turns with exactly 3 hooks count as turns.
- Same plugin matcher for both variants: PostToolUse `Agent|Bash` (the installed plugin matches `Agent` only, so Bash calls would fire no PostToolUse).
- Pushes use `git push -o ci.skip origin g13/accept`.
