#### 1. Claude Code SessionStart: exec form against shell form (Claude's own `(N ms)`, one hook per session)

| Form | n | p50 | p95 | max | p50 verdict | p95 verdict |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| our binary, exec form (`command` = binary, `args` = [hook, claude, SessionStart]) | 40 | 27.0 | 59.0 | 92.0 | PASS | FAIL |
| our binary, shell form (`command` = `<bin> hook claude SessionStart`) | 40 | 28.0 | 50.0 | 57.0 | PASS | PASS |
| `/bin/true`, exec form (args []) | 40 | 13.0 | 19.0 | 20.0 | PASS | PASS |
| `/bin/true`, shell form | 40 | 14.0 | 18.0 | 22.0 | PASS | PASS |
| our binary, exec form, daily refresh due (stamps moved aside; n = 10: the p95 column is the max of 10) | 10 | 29.0 | 35.0 | 35.0 | PASS | PASS |

Over the no-op baseline of the same form (p50 / p95): exec 14.0 / 40.0 ms; shell 14.0 / 32.0 ms. Exec against shell: p50 -1.0 ms, p95 9.0 ms.

Warm samples split by the load average at the end of the run (below / at or above 4):

| Form | load | n | p50 | p95 | max |
| --- | --- | ---: | ---: | ---: | ---: |
| fexec | low | 40 | 27.0 | 59.0 | 92.0 |
| fshell | low | 40 | 28.0 | 50.0 | 57.0 |
| texec | low | 40 | 13.0 | 19.0 | 20.0 |
| tshell | low | 40 | 14.0 | 18.0 | 22.0 |

#### 3a. First hook after the agent exited (service stopped, both sockets listening, refresh token good)

| Measure | n | p50 | max of 10 | max | cold verdict (<= 150 ms, p50 / max) |
| --- | ---: | ---: | ---: | ---: | --- |
| binary, SessionStart, the activating hook (direct timer) | 10 | 87.9 | 103.9 | 103.9 | PASS / PASS |
| binary, PreToolUse, 0.5 s later (agent warm) | 10 | 14.9 | 19.1 | 19.1 | PASS / PASS |
| Claude Code, SessionStart (aot, exec form), the activating hook | 10 | 103.0 | 112.0 | 112.0 | PASS / PASS |
| Claude Code, PreToolUse:Bash http right after that SessionStart | 10 | 19.0 | 26.0 | 26.0 | PASS / PASS |
| Claude Code, PreToolUse:Bash http as the FIRST hook (relay socket activates the service) | 10 | 81.0 | 90.0 | 90.0 | PASS / PASS |

#### 3b. Warming: the token endpoint answers a refresh after 335 ms

Binary SessionStart as the first hook, then a PreToolUse 0.6 s later; `server rows` = hook requests that reached hooks-server since the sample began.

| Measure | n | p50 | max of 10 | max | verdict |
| --- | ---: | ---: | ---: | ---: | --- |
| first hook (answered `{}` while the refresh runs) | 10 | 173.4 | 187.5 | 187.5 | limit 100 ms + overhead 50: FAIL |
| second hook (token ready) | 10 | 14.0 | 17.7 | 17.7 | PASS p50 |

First hook reached the server in 0 of 10 samples (0 expected: fail-open `{}` answer, reason warming); the second hook was forwarded with the token in 10 of 10.

Claude Code, two http PreToolUse hooks per run, first after the service stopped, same 335 ms delay:

| run | hooks seen | server rows | hook ms |
| --- | ---: | ---: | --- |
| 1 | 2 | 0 | 172 111  |
| 2 | 2 | 0 | 190 114  |
| 3 | 2 | 0 | 169 114  |
| 4 | 2 | 0 | 179 112  |
| 5 | 2 | 0 | 185 115  |
| 6 | 2 | 0 | 190 116  |
| 7 | 2 | 0 | 182 115  |
| 8 | 2 | 0 | 183 114  |
| 9 | 2 | 0 | 199 114  |
| 10 | 2 | 0 | 188 112  |

#### 3c. After the refresh token is refused

| step | ms | rc | answer |
| --- | --- | --- | --- |
| same-session-1 | 82.3 | 0 | {"systemMessage":"harness-hooks: not logged in; run 'harness-hooks login'"} |
| same-session-2 | 12.6 | 0 | {} |
| same-session-3 | 11.8 | 0 | {} |
| new-session-first | 14.6 | 0 | {"systemMessage":"harness-hooks: not logged in; run 'harness-hooks login'"} |
| new-session-second | 12.3 | 0 | {} |

#### 3d. Guards on the activated relay (HTTP status; `socket-mode` is the octal mode)

| case | status |
| --- | --- |
| valid | 200 |
| nokey | 403 |
| wrongkey | 403 |
| wronghost | 403 |
| origin | 403 |
| getmethod | 405 |
| socket-mode | 600 |
| socket-dir-mode | 700 |
