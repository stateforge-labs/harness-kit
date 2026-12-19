### Claude Code 2.1.353 as it runs the hooks (hook duration from the debug log; ms)

| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| SessionStart | aot | 40 | 40.0 | 86.0 | 91.0 | 139.0 / 184.0 (10) | 40 / 99.0 / 144.0 | p50 FAIL, p95 FAIL, cold p50 PASS, cold max FAIL | 43.0 / 92.6 |
| SubagentStart | http | 40 | 4.0 | 15.0 | 18.0 | - | 40 / 79.0 / 120.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 21.6 |
| PreToolUse:Bash | http | 160 | 5.0 | 11.0 | 32.0 | 30.0 / 38.0 (10) | 160 / 80.0 / 123.0 | p50 PASS, p95 PASS, cold p50 PASS, cold max PASS | 8.0 / 17.6 |
| PreToolUse:Agent (first http call of the session) | http | 40 | 23.0 | 43.0 | 61.0 | - | 40 / 86.0 / 117.0 | p50 PASS, p95 PASS, cold n/a | 26.0 / 49.6 |
| PostToolUse:Agent | http | 40 | 4.0 | 40.0 | 43.0 | - | 40 / 82.0 / 142.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 46.6 |
| SubagentStop | http | 40 | 4.0 | 6.0 | 42.0 | - | 40 / 79.0 / 107.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 12.6 |

BEFORE (shim), cold SessionStart: n 10, p50 224.0, max 277.0.

### Codex CLI 0.177.4 (wall time around the hook command, `acceptance-wrap.sh`; ms)

| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | OTel mean (AFTER / BEFORE) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| SessionStart | aot | 40 | 15.9 | 23.7 | 23.7 | 100.9 / 123.2 (10) | 21.6 / 78.1 | 40 / 71.2 / 95.5 | p50 PASS, p95 PASS, cold p50 PASS, cold max PASS | 18.9 / 30.3 |
| PreToolUse | aot | 121 | 16.5 | 20.9 | 48.3 | - | 33.0 / 87.8 | 120 / 72.1 / 90.7 | p50 PASS, p95 PASS, cold n/a | 19.5 / 27.5 |
| PostToolUse | aot | 118 | 15.9 | 22.4 | 47.1 | - | 22.3 / 77.0 | 120 / 69.8 / 89.0 | p50 PASS, p95 PASS, cold n/a | 18.9 / 29.0 |
| SubagentStart | aot | 0 | | | | | | | not exercised (Codex fired no such hook in the scenario) | |
| SubagentStop | aot | 0 | | | | | | | not exercised (Codex fired no such hook in the scenario) | |

BEFORE (shim), cold SessionStart: n 10, p50 163.8, max 180.2.

### hooks-server time per hook request (Server-Timing `total`) and the front's round trip to it (ms), warm runs

| Variant | Harness | n | server total p50 / p95 / max | front round trip p50 / p95 / max |
| --- | --- | ---: | --- | --- |
| AFTER (binary, http/aot) | claude | 360 | 0.7 / 1.1 / 4.4 | 1.2 / 3.0 / 8.5 |
| AFTER (binary, http/aot) | codex | 279 | 0.5 / 0.7 / 1.5 | 1.0 / 1.6 / 14.4 |
| BEFORE (shim) | claude | 360 | 0.7 / 1.3 / 4.1 | 1.2 / 3.2 / 6.1 |
| BEFORE (shim) | codex | 280 | 0.5 / 0.8 / 2.2 | 1.0 / 1.5 / 3.7 |

### Control: a `/bin/true` command hook as Claude Code times it (the floor of its own timer in these sessions; ms)

| Event | n | p50 | p95 | max |
| --- | ---: | ---: | ---: | ---: |
| SessionStart | 10 | 20.0 | 33.0 | 33.0 |
| PreToolUse | 10 | 11.0 | 18.0 | 18.0 |

### The client commands timed directly (spawn to exit, `bench.ts` method; no harness around them; ms)

| Candidate (a = binary, b = shim) | mode | n | p50 | p95 | max |
| --- | --- | ---: | ---: | ---: | ---: |
| a-claude-PreToolUse | warm | 50 | 15.7 | 19.7 | 23.6 |
| a-claude-SessionStart | warm | 50 | 15.4 | 20.9 | 24.6 |
| a-codex-PreToolUse | warm | 50 | 15.5 | 20.3 | 24.1 |
| a-codex-SessionStart | warm | 50 | 15.4 | 19.6 | 25.0 |
| b-claude-PreToolUse | warm | 50 | 69.0 | 80.1 | 90.1 |
| b-claude-SessionStart | warm | 50 | 69.7 | 87.5 | 88.0 |
| b-codex-PreToolUse | warm | 50 | 69.1 | 86.6 | 92.6 |
| b-codex-SessionStart | warm | 50 | 70.2 | 85.9 | 90.7 |
| a-claude-SessionStart | cold | 10 | 97.9 | 127.9 | 127.9 |
| b-claude-SessionStart | cold | 10 | 158.4 | 166.3 | 166.3 |

### Claude http hook with the agent down: n 5, POST to error p50 9.0 ms, max 10.0 ms, ok flag set in 0 of 5 (see acceptance-agent-down.txt)
