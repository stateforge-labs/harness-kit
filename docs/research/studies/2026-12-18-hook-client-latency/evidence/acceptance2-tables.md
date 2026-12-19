#### 1. Claude Code SessionStart: exec form against shell form (Claude's own `(N ms)`, one hook per session)

| Form | n | p50 | p95 | max | p50 verdict | p95 verdict |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| our binary, exec form (`command` = binary, `args` = [hook, claude, SessionStart]) | 40 | 27.0 | 59.0 | 92.0 | PASS | FAIL |
| our binary, shell form (`command` = `<bin> hook claude SessionStart`) | 40 | 28.0 | 50.0 | 57.0 | PASS | PASS |
| `/bin/true`, exec form (args []) | 40 | 13.0 | 19.0 | 20.0 | PASS | PASS |
| `/bin/true`, shell form | 40 | 14.0 | 18.0 | 22.0 | PASS | PASS |
| our binary, exec form, daily refresh due (stamps deleted) | 10 | 29.0 | 35.0 | 35.0 | PASS | PASS |

Over the no-op baseline of the same form (p50 / p95): exec 14.0 / 40.0 ms; shell 14.0 / 32.0 ms. Exec against shell: p50 -1.0 ms, p95 9.0 ms.

Warm samples split by the load average at the end of the run (below / at or above 4):

| Form | load | n | p50 | p95 | max |
| --- | --- | ---: | ---: | ---: | ---: |
| fexec | low | 40 | 27.0 | 59.0 | 92.0 |
| fshell | low | 40 | 28.0 | 50.0 | 57.0 |
| texec | low | 40 | 13.0 | 19.0 | 20.0 |
| tshell | low | 40 | 14.0 | 18.0 | 22.0 |

#### 3a. First hook after the agent exited (service stopped, both sockets listening, refresh token good)

| Measure | n | p50 | p95 | max | cold verdict (<= 150 ms, p50 / max) |
| --- | ---: | ---: | ---: | ---: | --- |

#### 3b. Warming: the token endpoint answers a refresh after 335 ms

Binary SessionStart as the first hook, then a PreToolUse 0.6 s later; `server rows` = hook requests that reached hooks-server since the sample began.

| Measure | n | p50 | p95 | max | verdict |
| --- | ---: | ---: | ---: | ---: | --- |
