### Claude Code 2.1.353 as it runs the hooks (hook duration from the debug log; ms)

| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| SessionStart | aot | 40 | 35.0 | 58.0 | 58.0 | 138.0 / 194.0 (10) | 40 / 85.0 / 132.0 | p50 FAIL, p95 FAIL, cold p50 PASS, cold max FAIL | 38.0 / 64.6 |
| SubagentStart | http | 40 | 4.0 | 13.0 | 13.0 | - | 40 / 74.0 / 94.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 19.6 |
| PreToolUse:Bash | http | 160 | 4.0 | 11.0 | 24.0 | 28.0 / 47.0 (10) | 160 / 71.0 / 96.0 | p50 PASS, p95 PASS, cold p50 PASS, cold max PASS | 7.0 / 17.6 |
| PreToolUse:Agent (first http call of the session) | http | 40 | 20.0 | 27.0 | 31.0 | - | 40 / 73.0 / 95.0 | p50 PASS, p95 PASS, cold n/a | 23.0 / 33.6 |
| PostToolUse:Agent | http | 40 | 4.0 | 25.0 | 39.0 | - | 40 / 70.0 / 115.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 31.6 |
| SubagentStop | http | 40 | 4.0 | 11.0 | 12.0 | - | 40 / 70.0 / 94.0 | p50 PASS, p95 PASS, cold n/a | 7.0 / 17.6 |

BEFORE (shim), cold SessionStart: n 10, p50 210.0, max 271.0.

### Codex CLI 0.177.4 (wall time around the hook command, `acceptance-wrap.sh`; ms)

| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | OTel mean (AFTER / BEFORE) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |
| SessionStart | aot | 40 | 18.7 | 29.4 | 45.8 | 100.4 / 122.1 (10) | 25.4 / 91.5 | 40 / 79.3 / 167.6 | p50 PASS, p95 PASS, cold p50 PASS, cold max PASS | 21.7 / 36.0 |
| PreToolUse | aot | 120 | 19.1 | 25.9 | 43.1 | - | 35.4 / 91.9 | 122 / 76.7 / 96.7 | p50 PASS, p95 PASS, cold n/a | 22.1 / 32.5 |
| PostToolUse | aot | 119 | 18.8 | 24.7 | 28.4 | - | 24.2 / 80.6 | 120 / 76.4 / 92.4 | p50 PASS, p95 PASS, cold n/a | 21.8 / 31.3 |
| SubagentStart | aot | 0 | | | | | | | not exercised (Codex fired no such hook in the scenario) | |
| SubagentStop | aot | 0 | | | | | | | not exercised (Codex fired no such hook in the scenario) | |

BEFORE (shim), cold SessionStart: n 10, p50 158.6, max 182.6.

### hooks-server time per hook request (Server-Timing `total`) and the front's round trip to it (ms), warm runs

| Variant | Harness | n | server total p50 / p95 / max | front round trip p50 / p95 / max |
| --- | --- | ---: | --- | --- |
| AFTER (binary, http/aot) | claude | 360 | 0.6 / 1.0 / 5.6 | 1.1 / 2.5 / 7.7 |
| AFTER (binary, http/aot) | codex | 279 | 0.5 / 0.8 / 4.7 | 1.1 / 2.8 / 5.3 |
| BEFORE (shim) | claude | 360 | 0.6 / 1.0 / 5.5 | 1.1 / 2.4 / 6.2 |
| BEFORE (shim) | codex | 282 | 0.5 / 0.9 / 4.9 | 1.0 / 3.0 / 6.2 |

### Warm samples split by the host load average at the end of their run (below / at or above 4; ms)

| Harness | Event | Transport | load | n | p50 | p95 | max |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| claude | SessionStart | aot | low | 11 | 31.0 | 48.0 | 48.0 |
| claude | SessionStart | aot | high | 29 | 39.0 | 58.0 | 58.0 |
| claude | PreToolUse | http | low | 55 | 5.0 | 20.0 | 22.0 |
| claude | PreToolUse | http | high | 145 | 5.0 | 25.0 | 31.0 |
| codex | SessionStart | aot | low | 3 | 15.7 | 17.4 | 17.4 |
| codex | SessionStart | aot | high | 37 | 18.8 | 29.4 | 45.8 |
| codex | PreToolUse | aot | low | 9 | 14.5 | 19.3 | 19.3 |
| codex | PreToolUse | aot | high | 111 | 19.2 | 25.9 | 43.1 |

### Control: a `/bin/true` command hook as Claude Code times it (the floor of its own timer in these sessions; ms)

| Event | n | p50 | p95 | max |
| --- | ---: | ---: | ---: | ---: |
| SessionStart | 10 | 24.0 | 42.0 | 42.0 |
| PreToolUse | 10 | 12.0 | 18.0 | 18.0 |

### The client commands timed directly (spawn to exit, `bench.ts` method; no harness around them; ms)

| Candidate (a = binary, b = shim) | mode | n | p50 | p95 | max |
| --- | --- | ---: | ---: | ---: | ---: |
| a-claude-PreToolUse | warm | 50 | 18.8 | 24.7 | 36.3 |
| a-claude-SessionStart | warm | 50 | 18.9 | 29.7 | 57.6 |
| a-codex-PreToolUse | warm | 50 | 17.9 | 26.2 | 47.1 |
| a-codex-SessionStart | warm | 50 | 18.5 | 21.5 | 21.8 |
| b-claude-PreToolUse | warm | 50 | 77.7 | 86.8 | 100.6 |
| b-claude-SessionStart | warm | 50 | 80.9 | 95.1 | 165.9 |
| b-codex-PreToolUse | warm | 50 | 77.9 | 92.4 | 161.5 |
| b-codex-SessionStart | warm | 50 | 79.8 | 90.9 | 102.2 |
| a-claude-SessionStart | cold | 10 | 126.4 | 163.4 | 163.4 |
| b-claude-SessionStart | cold | 10 | 201.8 | 360.7 | 360.7 |

### Claude http hook with the agent down: n 5, POST to error p50 8.0 ms, max 11.0 ms, ok flag set in 0 of 5 (see acceptance-agent-down.txt)
