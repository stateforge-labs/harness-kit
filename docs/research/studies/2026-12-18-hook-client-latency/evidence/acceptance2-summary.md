# G13 latency acceptance, round 2 (code: perf/aot-hook-client, socket-activated agent, exec-form SessionStart)

Targets, as written: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms. Raw tables: `acceptance2-tables.md`. Samples: `acceptance2-claude-samples.tsv`, `acceptance2-codex-sub-samples.tsv`, `acceptance2-activation-*`. Host: `acceptance2-host*.txt`, `acceptance2-facts.txt`. Scripts: `../scripts/acceptance2*.{sh,py}`.

Setup facts: Claude Code 2.1.353, Codex 0.179.0, load average 1 to 3 during the runs (the low-load split in the tables holds all samples), `/bin/true` and our binary measured in the same rotating runs.

## 1. Claude Code SessionStart, warm (Claude's own `(N ms)`, n = 40 per row)

| Form | p50 | p95 | max | p50 | p95 |
| --- | ---: | ---: | ---: | --- | --- |
| our binary, exec form | 27 | 59 | 92 | PASS | **FAIL** |
| our binary, shell form | 28 | 50 | 57 | PASS | PASS (50 is at the limit) |
| `/bin/true`, exec form | 13 | 19 | 20 | PASS | PASS |
| `/bin/true`, shell form | 14 | 18 | 22 | PASS | PASS |
| our binary, exec form, daily refresh due (n = 10; the p95 column is the max of 10) | 29 | 35 | 35 | PASS | PASS |

Over the `/bin/true` baseline of the same form: p50 +14 ms (exec) and +14 ms (shell). Exec does not beat shell at p50 (27 against 28); at p95 exec is worse in this run (59 against 50), driven by a few outliers (max 92). I did not tune or drop samples. Round 1 measured 35/58 ms (aot, under load median 11); BEFORE (old shim) was 70-85 ms p50.

The cold figure for SessionStart is in section 3a (first hook after the agent exited).

## 2. Codex, wrapper-timed (n = 10 sessions, 0.179.0)

| Event | p50 | max of 10 (20 for PreToolUse and PostToolUse) | verdict |
| --- | ---: | ---: | --- |
| SessionStart | 14.2 | 15.5 | PASS |
| PreToolUse | 13.4 | 26.4 | PASS |
| PostToolUse | 13.5 | 24.0 | PASS |
| SubagentStart | 13.7 | 24.6 | PASS |
| SubagentStop | 13.4 | 21.4 | PASS |

Relabelled in round 3: n = 10 gives no p95, so these are maxima, not percentiles. The same holds for every n = 10 row below (the refresh row in section 1, sections 3a and 3b): the former "p95" column is the max of 10. Round 3 takes n = 100 for Codex SessionStart and PreToolUse (`acceptance3-summary.md`).

SubagentStart and SubagentStop fire (prompt asks Codex to spawn one subagent; 10 of 10 each). n = 10 is below the 40 asked for warm samples, so this is indicative. Earlier in the session, right after Codex auto-updated 0.177.4 to 0.179.0, wrapper timings read 190-260 ms per hook; I could not reproduce that in later runs (12-15 ms, also with a tee wrapper around the binary) and have no cause. It is not in the committed samples.

## 3. Live socket activation (real `systemctl --user`, sandbox HOME, real XDG_RUNTIME_DIR)

(a) First hook after the agent exited (service and sockets stopped, then the sockets started again; n = 10, cold limit 150 ms)

| Measure | p50 | max | cold verdict |
| --- | ---: | ---: | --- |
| binary SessionStart, the activating hook | 93.6 | 107.7 | PASS |
| binary PreToolUse 0.5 s later | 15.1 | 15.9 | PASS |
| Claude Code SessionStart (exec form), activating | 103 | 116 | PASS |
| Claude Code PreToolUse:Bash http right after | 12 | 15 | PASS |
| Claude Code PreToolUse:Bash http as the FIRST hook (relay socket activates) | 80 | 94 | PASS |

(b) Warming, token endpoint answers a refresh after 335 ms (n = 10): the first hook returned `{}` in p50 174 ms (max 177), against the stated ~100 ms plus overhead: **FAIL** if overhead is bounded at 50 ms. The cost is the 100 ms wait plus about 75-90 ms of activation (see 3a). The first hook reached the server in 0 of 10 runs (fail-open, as designed); the second hook (p50 14.2 ms) was forwarded with the token in 10 of 10. Through Claude Code (two http hooks per run): 164-207 ms for the first, 101-119 ms for the second (the second still waits for the refresh to finish).

(c) Refresh token refused: `login-needed` written, mode 600, content `refresh_refused <time>`. The notice `not logged in; run 'harness-hooks login'` appears exactly once per session (first SessionStart of each of two sessions, then `{}`). `harness-hooks status` reports the refusal. Test note: the notice stamps live in the socket directory and stay across runs, so a re-run with reused session ids shows no notice; the final run uses fresh session ids.

(d) Guards on the activated relay: valid 200, no key 403, wrong key 403, wrong Host 403, Origin present 403, GET 405; socket mode 600 and socket directory mode 700.

Deviations and observations:
- With the seam `HOOK_UNIT_PREFIX` the socket path in the unit becomes `%t/<prefix>/agent.sock`, not `%t/harness-hooks/agent.sock`. The harness edits the sandbox unit to the real path before starting (the agent refuses a socket bound elsewhere). This is a seam artefact, not a product defect.
- `systemctl --user stop <service>` alone is not a cold start here: with the sockets listening, systemd restarted the service within 250 ms of every stop from the fourth cycle on, and start-limit hits wedged the units. The harness stops the sockets with the service, starts them again, and sets `StartLimitIntervalSec=0` in test-only drop-ins.
- Earlier attempts left on-demand agents and socket files behind; they were stopped by `kill`.

## 4. Reboot facts (post-reboot, `acceptance2-facts.txt`)

loginctl: Linger=yes, State=lingering; `systemctl --user is-system-running`: running; DBUS_SESSION_BUS_ADDRESS is set in the user manager; no Secret Service on the session bus and no `secret-tool`, so install.sh logged "no working keyring" and the 0600 refresh-token file fallback applies.

## 5. Verdict per target

- Claude SessionStart exec form: warm p50 PASS (27), warm p95 FAIL (59), cold PASS (p50 103, max 116). Shell form: PASS on all three (p95 50 on the limit).
- Claude http events and Codex events: PASS (see round 1 for http numbers, section 2 for Codex).
- Warming first hook: FAIL against 100 ms + 50 ms overhead (174 ms).
- Activation, guards, login-needed: working as specified.

## 6. Left behind (owner rule: nothing deleted)

See the final reply of the run for the list with sizes. The temporary systemd units were stopped and disabled; their unit files and drop-ins remain in `~/.config/systemd/user` (prefix `hh-accept-<pid>`).
