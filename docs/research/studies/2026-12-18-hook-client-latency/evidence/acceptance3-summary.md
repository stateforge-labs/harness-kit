# G13 latency acceptance, round 3 (perf/aot-hook-client at 2be9310, the review fixes)

Targets, as written: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms. Nothing loosened. Discard rule fixed before any number was read: `acceptance3-discard-rule.md` (a sample of our binary without a Server-Timing row is discarded; never for being slow; the local front does not cross the gateway, so no `/healthz` check applies). Discarded: 0 in every table below.

Setup: bundle built from 2be9310 (`--platforms linux-x64`), real hooks-server plus fake Authentik on loopback, Claude Code 2.1.353, Codex 0.179.0. Forms and phases run in the activated sandbox: real `systemctl --user` units (prefix `hh-accept-577339`), `HOOK_RELAY_HTTP=1`, relay port 20000 (`acceptance3-client-env-s.txt`), so the SessionStart relay re-check runs as it does on a machine with a systemd user manager. Raw: `acceptance3-forms-samples.tsv` (load1 next to every sample), `acceptance3-forms-runs.tsv`, `acceptance3-host.txt`.

## 1. Claude SessionStart, n = 100 per form, one interleaved rotation (Claude's own `(N ms)`)

| Form | kept n | discarded | p50 | p95 | max | n > 50 ms | p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| our binary, exec form | 100 | 0 | 25.0 | 28.0 | 50.0 | 0 | PASS | PASS |
| our binary, shell form | 100 | 0 | 26.0 | 29.0 | 62.0 | 1 | PASS | PASS |
| `/bin/true`, exec form | 100 | 0 | 12.0 | 14.0 | 35.0 | 0 | PASS | PASS |
| `/bin/true`, shell form | 100 | 0 | 13.0 | 16.0 | 19.0 | 0 | PASS | PASS |

Samples by load1 at the end of the run (below / at or above 2), kept samples:

| Form | load | n | p50 | p95 | max | n > 50 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| fexec | < 2 | 66 | 25.0 | 28.0 | 50.0 | 0 |
| fexec | >= 2 | 34 | 25.5 | 29.0 | 39.0 | 0 |
| fshell | < 2 | 65 | 26.0 | 29.8 | 62.0 | 1 |
| fshell | >= 2 | 35 | 26.0 | 29.0 | 30.0 | 0 |
| texec | < 2 | 65 | 12.0 | 15.0 | 35.0 | 0 |
| texec | >= 2 | 35 | 12.0 | 13.3 | 14.0 | 0 |
| tshell | < 2 | 64 | 13.0 | 17.0 | 19.0 | 0 |
| tshell | >= 2 | 36 | 13.0 | 15.0 | 16.0 | 0 |

Verdicts per form, from this run only: both of our forms PASS p50 and p95 (exec 25 / 28, shell 26 / 29). Exec and shell are indistinguishable (1 ms apart at p50, 1 ms at p95); the single sample over 50 ms is a shell-form sample at 62 ms (load1 1.9), and an exec sample sits at exactly 50. Over the `/bin/true` baseline of the same form our binary adds about 13 ms at p50 and 14 to 15 ms at p95. The form is not chosen on speed from this run: the difference is inside the noise. (Round 2's exec p95 of 59 ms did not reproduce: round 2 ran with the shim-less on-demand agent and no re-check; this run has the activated agent and the re-check.)

## 2. Where the SessionStart tail comes from

Method (harness only, no product code touched): a transparent timing proxy on the agent socket (`../scripts/acceptance3-proxy.py`), the Python spawn harness (`../scripts/acceptance3-phases.py`), the front's `Server-Timing` and receive-time log. n = 150 per series, four series interleaved. Tables: `acceptance3-phases-table.md`.

#### Whole hook, our binary SessionStart spawned by a Python harness (spawn to exit), four series interleaved

| Series | n kept | discarded | p50 | p95 | max | n > 50 ms | load1 range |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| direct (relay re-check on, as installed) | 150 | 0 | 14.1 | 17.0 | 19.5 | 0 | 0.65 to 0.86 |
| through the timing proxy | 150 | 0 | 14.3 | 17.6 | 20.5 | 0 | 0.62 to 0.86 |
| `HOOK_RELAY_HTTP=0` (re-check off) | 150 | 0 | 14.0 | 17.2 | 21.0 | 0 | 0.62 to 0.86 |
| re-check on, empty `/proc/net` tables (seam) | 150 | 0 | 14.1 | 17.3 | 19.7 | 0 | 0.65 to 0.86 |

#### Phase split of the proxied series (n = 150, ms, wall clock of one machine)

| Phase | p50 | p95 | max |
| --- | ---: | ---: | ---: |
| process start to the agent socket connect | 10.1 | 12.9 | 15.5 |
| connect to the request fully sent | 0.5 | 0.7 | 0.7 |
| time in the agent (request sent to reply, includes the gateway and server round trip) | 1.6 | 2.1 | 4.2 |
| reply to process exit | 1.9 | 2.6 | 4.1 |
| of which Server-Timing total (hooks-server) | 0.4 | 0.6 | 3.0 |
| of which front to server round trip | 0.8 | 1.1 | 3.4 |

#### The slowest samples (all series): which phase grew

| series | i | load1 | total | start to connect | agent | server total | front rtt |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| nowatch | 32 | 0.68 | 21.0 | - | - | 0.46 | 0.847 |
| proxy | 8 | 0.65 | 20.5 | 15.1 | 2.2 | 0.39 | 1.086 |
| emptyproc | 117 | 0.85 | 19.7 | - | - | 0.50 | 0.913 |
| direct | 46 | 0.70 | 19.5 | - | - | 0.53 | 0.988 |
| proxy | 6 | 0.65 | 19.4 | 12.6 | 2.1 | 0.44 | 1.015 |
| direct | 4 | 0.65 | 19.3 | - | - | 0.48 | 0.851 |
| emptyproc | 7 | 0.65 | 19.3 | - | - | 2.24 | 2.773 |
| proxy | 14 | 0.65 | 19.3 | 15.5 | 1.6 | 0.44 | 0.823 |

#### Cost of the SessionStart relay re-check (paired by iteration, ms; positive = the re-check adds time)

| Comparison | n pairs | median diff | mean diff | p95 of diff |
| --- | ---: | ---: | ---: | ---: |
| direct minus nowatch | 150 | 0.2 | 0.1 | 3.6 |
| direct minus emptyproc | 150 | -0.1 | 0.1 | 3.3 |

Reading:
- Spawned directly, the whole hook is 14 ms at p50, 17 ms at p95, 21 ms at most. No sample of 600 exceeds 21 ms. Of these 14 ms, about 10 ms are process start to the agent connect (the binary starting), 0.5 ms the request, 1.6 ms the agent (request to reply), 1.9 ms reply to exit. Gateway plus server is inside the agent figure: Server-Timing total 0.4 ms p50 (3.0 ms max), front to server round trip 0.8 ms (3.4 max). The server leg is not where time goes.
- The tail in the Claude runs is not in these phases. The two slowest of our samples (62 ms shell form, 50 ms exec form) had a Server-Timing total of 0.52 and 0.61 ms and a front round trip of 0.9 and 2.5 ms. The `/bin/true` control (no product code) shows a 35 ms sample in the same rotation.
- What does move with the tail: Claude runs every SessionStart command hook of the user's own settings beside ours, in parallel (four other hooks, slowest about 53 ms at p50). `acceptance3-cohooks.md`: Spearman rho between our (and `/bin/true`'s) milliseconds and the slowest co-hook is 0.34 to 0.50, and the three slowest samples of ours ran beside co-hooks of 87, 80 and 60 ms. So the growth is process-start contention inside Claude Code's parallel hook launch, not the socket, the agent or the server. I could not split the inside of Claude's own timer further without product instrumentation (no strace or perf on this host).
- Server round trip options: not needed; the round trip is under 1 ms at p50 and 3.4 ms at the worst. No cache is proposed and none was tried.

Cost of the SessionStart relay re-check (the `/proc/net/tcp` read and the import; 150 pairs, `acceptance3-phases-table.md`): direct minus `HOOK_RELAY_HTTP=0` is 0.2 ms median (0.1 mean); direct minus the empty-tables seam is -0.1 ms median (0.1 mean). It is not measurable above the noise (p95 of the pair difference 3.3 to 3.6 ms comes from run-to-run jitter, the same size for both comparisons). The import is bundled in the compiled binary. Measured on this host's TCP tables (a small table: a handful of listeners); a host with many thousand sockets would read more.

## 3. Warming (335 ms token endpoint) and fail-closed

UNMEASURED in round 3, by the coordinator's instruction: the warming logic is changing and a separate brief follows. Round 2's numbers (first hook 174 ms against FIRST_HOOK_WAIT_MS 100) are for the old code and do not apply to 2be9310.

## 4. Codex hooks, n = 100 sessions (wrapper-timed, 0.179.0)

| Event | n kept | discarded | p50 | p95 | max | n > 50 ms | p50 | p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| SessionStart | 100 | 0 | 13.2 | 15.8 | 16.6 | 0 | PASS | PASS |
| PreToolUse | 301 | 0 | 13.2 | 16.0 | 19.2 | 0 | PASS | PASS |
| PostToolUse | 298 | 0 | 13.0 | 15.2 | 16.9 | 0 | PASS | PASS |

load1 at the end of each session: min 0.98, median 1.30, max 2.18

Each session runs `true` three times, so PreToolUse and PostToolUse have about 300 samples. SubagentStart and SubagentStop were not repeated in round 3 (round 2: they fire, n = 10 only). Load: the host load1 stayed at 1 to 2.2 (median 1.3); the other agent's heavy tests did not push it higher during this phase. Round 2's n = 10 "p95" values are relabelled "max of 10" in `acceptance2-summary.md` and `acceptance2-tables.md`.

## 5. Verdict per target (as written)

| Event | Transport | p50 | p95 | cold | baseline | Result |
| --- | --- | ---: | ---: | --- | --- | --- |
| Claude SessionStart, exec form | aot | 25 | 28 | not re-measured in round 3 (round 2: 103 / max 116 with the old warming code) | `/bin/true` exec 12 / 14 | PASS p50, PASS p95 |
| Claude SessionStart, shell form | aot | 26 | 29 (1 sample of 100 over 50 ms: 62) | not re-measured | `/bin/true` shell 13 / 16 | PASS p50, PASS p95 |
| Codex SessionStart | aot | 13.2 | 15.8 | not re-measured | | PASS |
| Codex PreToolUse | aot | 13.2 | 16.0 | not re-measured | | PASS |
| Codex PostToolUse | aot | 13.0 | 15.2 | not re-measured | | PASS |
| Warming first hook, fail-closed | | | | | | UNMEASURED |

Not done in round 3: cold-start (activation) re-measure on the new code, Claude http tool events (the http path is used only when a systemd user manager holds the relay port; this run measured SessionStart and Codex only), warming, fail-closed.

## 6. Housekeeping

- The m*.tsv scratch files were byte-identical or superseded merge intermediates of committed round 2 files; the four were removed as allowed.
- Nothing else was deleted. The temporary units (prefix `hh-accept-577339`, and `hh-accept-173226` from round 2) are stopped and disabled; their unit files and drop-ins remain in `~/.config/systemd/user`.
- No call to the live Authentik was made.
