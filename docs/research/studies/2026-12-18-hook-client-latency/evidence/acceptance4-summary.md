# G13 round 4: Claude PreToolUse and PostToolUse, our binary against the loopback http relay, warm

Question for the owner: what does each hook cost Claude Code with our AOT binary (command hook, exec form) and with the http relay (`type: "http"` to the local agent), so that the decision on removing the http relay can rest on a number. Code: `perf/aot-hook-client` at 089b9ad merged into `g13/accept`; bundle built from it (`--platforms linux-x64`, commit 089b9adde33f). Claude Code 2.1.353, model haiku. Discard rule fixed and committed before the first measured run: `acceptance4-discard-rule.md` (commit 243ee03). Raw: `acceptance4-samples.tsv` (one row per hook, load1 before and after the session next to each), `acceptance4-turns.tsv`, `acceptance4-health.tsv`, `acceptance4-runs.tsv`, `acceptance4-server-timing.tsv`.

## Headline (measure B, ms, kept samples; discarded 0 and errors 0 in every cell)

| Cell | binary p50 / p95 / max | http p50 / p95 / max | p50 difference |
| --- | --- | --- | ---: |
| Part 1 PreToolUse, n = 112 per variant | 15.5 / 20.0 / 25 | 5.0 / 15.0 / 18 | binary +10.5 |
| Part 1 PostToolUse, n = 112 per variant | 15.0 / 18.4 / 125 (1 over 50 ms) | 3.0 / 4.4 / 9 | binary +12 |
| Part 2 PreToolUse per hook, n = 108 | 15.0 / 19.0 / 25 | 6.0 / 15.6 / 19 | binary +9 |
| Part 2 PostToolUse per hook, n = 108 | 15.0 / 24.9 / 33 | 5.0 / 17.0 / 19 | binary +10 |
| Part 2 PreToolUse per turn (slowest of 3), 36 turns | 17.0 / 20.8 / 25 | 12.0 / 19.0 / 19 | binary +5 |
| Part 2 PostToolUse per turn (slowest of 3), 36 turns | 18.0 / 28.0 / 33 | 11.0 / 18.0 / 19 | binary +7 |

Reading, in plain terms: the http relay is faster than the binary by about 10 ms per hook at p50 (a hook that does not start a process). Both are far below the targets as written (p50 <= 30, p95 <= 50): one sample of 880 is over 50 ms (a binary PostToolUse of 125 ms at load1 0.9; the sample is kept). Per tool call (a Pre plus a Post) the binary adds about 22 ms over the relay; per three-call turn about 12 ms over the relay (the hooks of the parallel calls overlap). Server time is the same for both (0.5 ms p50, last table). The cost the relay saves is the process start of the binary; that is all it saves. Whether 10 ms per hook is worth keeping a second transport is the owner's decision; this study does not make it.

One cost of the relay that the table hides: the first http hook of a session is slower (12 ms p50, 16 p95, 18 max, n = 28, PreToolUse) than the later ones (4 ms), which looks like Claude Code's connection set-up to the relay. It stays below the binary's 16 ms for the first hook. PostToolUse of the first call is not affected (3 ms).

## Tables (all from `acceptance4-tables.md`)

Measures: B = hook start to Claude's `Hook ... success` log line (command: finished line minus Claude's own `(N ms)`; http: the `HTTP hook POST` line); A = Claude's own timer as earlier rounds read it (command: `(N ms)`; http: POST line to `response status` line); C = PostToolUse only: the `tool_dispatch_end` line of the tool call to the success line (an anchor that does not depend on the hook transport, includes about 2 ms of Claude's own work before the hook starts). Details under Method.

#### Part 1: one tool call per turn (all hooks of the session)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 112 | 0 | 0 | 15.5 | 20.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 112 | 0 | 0 | 15.0 | 20.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 112 | 0 | 0 | 5.0 | 15.0 | 18.0 | 0 |
| PreToolUse | http | A Claude timer | 112 | 0 | 0 | 5.0 | 15.0 | 18.0 | 0 |
| PostToolUse | binary | B start to success | 112 | 0 | 0 | 15.0 | 18.4 | 125.0 | 1 |
| PostToolUse | binary | A Claude timer | 112 | 0 | 0 | 15.0 | 18.4 | 125.0 | 1 |
| PostToolUse | binary | C dispatch end to success | 112 | 0 | 0 | 16.0 | 20.4 | 127.0 | 1 |
| PostToolUse | http | B start to success | 112 | 0 | 0 | 3.0 | 4.4 | 9.0 | 0 |
| PostToolUse | http | A Claude timer | 112 | 0 | 0 | 3.0 | 4.4 | 8.0 | 0 |
| PostToolUse | http | C dispatch end to success | 112 | 0 | 0 | 5.0 | 8.0 | 12.0 | 0 |

#### Part 1, first hook of the session only (ord 1)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 28 | 0 | 0 | 16.0 | 21.0 | 22.0 | 0 |
| PreToolUse | binary | A Claude timer | 28 | 0 | 0 | 16.0 | 21.0 | 22.0 | 0 |
| PreToolUse | http | B start to success | 28 | 0 | 0 | 12.0 | 16.0 | 18.0 | 0 |
| PreToolUse | http | A Claude timer | 28 | 0 | 0 | 12.0 | 16.0 | 18.0 | 0 |
| PostToolUse | binary | B start to success | 28 | 0 | 0 | 15.0 | 18.0 | 21.0 | 0 |
| PostToolUse | binary | A Claude timer | 28 | 0 | 0 | 15.0 | 17.6 | 21.0 | 0 |
| PostToolUse | binary | C dispatch end to success | 28 | 0 | 0 | 17.0 | 20.6 | 24.0 | 0 |
| PostToolUse | http | B start to success | 28 | 0 | 0 | 3.0 | 4.6 | 8.0 | 0 |
| PostToolUse | http | A Claude timer | 28 | 0 | 0 | 3.0 | 4.6 | 7.0 | 0 |
| PostToolUse | http | C dispatch end to success | 28 | 0 | 0 | 6.0 | 8.0 | 12.0 | 0 |

#### Part 1, hooks 2 and later of the session

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 84 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 84 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 84 | 0 | 0 | 4.0 | 7.0 | 8.0 | 0 |
| PreToolUse | http | A Claude timer | 84 | 0 | 0 | 4.0 | 7.0 | 8.0 | 0 |
| PostToolUse | binary | B start to success | 84 | 0 | 0 | 15.0 | 18.8 | 125.0 | 1 |
| PostToolUse | binary | A Claude timer | 84 | 0 | 0 | 15.0 | 18.8 | 125.0 | 1 |
| PostToolUse | binary | C dispatch end to success | 84 | 0 | 0 | 16.0 | 20.0 | 127.0 | 1 |
| PostToolUse | http | B start to success | 84 | 0 | 0 | 3.0 | 4.0 | 9.0 | 0 |
| PostToolUse | http | A Claude timer | 84 | 0 | 0 | 3.0 | 4.0 | 8.0 | 0 |
| PostToolUse | http | C dispatch end to success | 84 | 0 | 0 | 5.0 | 7.8 | 12.0 | 0 |

#### Part 2: three parallel tool calls, per hook (hooks in turns of exactly 3)

| Event | Variant | Measure | kept n | discarded | errors | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B start to success | 108 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | binary | A Claude timer | 108 | 0 | 0 | 15.0 | 19.0 | 25.0 | 0 |
| PreToolUse | http | B start to success | 108 | 0 | 0 | 6.0 | 15.6 | 19.0 | 0 |
| PreToolUse | http | A Claude timer | 108 | 0 | 0 | 6.0 | 15.6 | 19.0 | 0 |
| PostToolUse | binary | B start to success | 108 | 0 | 0 | 15.0 | 24.9 | 33.0 | 0 |
| PostToolUse | binary | A Claude timer | 108 | 0 | 0 | 15.0 | 24.9 | 33.0 | 0 |
| PostToolUse | binary | C dispatch end to success | 108 | 0 | 0 | 17.0 | 26.6 | 35.0 | 0 |
| PostToolUse | http | B start to success | 108 | 0 | 0 | 5.0 | 17.0 | 19.0 | 0 |
| PostToolUse | http | A Claude timer | 108 | 0 | 0 | 5.0 | 17.0 | 19.0 | 0 |
| PostToolUse | http | C dispatch end to success | 108 | 0 | 0 | 7.0 | 20.0 | 22.0 | 0 |

#### Part 2: per turn, the slowest of the three hooks

| Event | Variant | Measure | turns kept | turns dropped | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| PreToolUse | binary | B slowest | 36 | 0 | 17.0 | 20.8 | 25.0 | 0 |
| PreToolUse | binary | A slowest | 36 | 0 | 17.0 | 20.8 | 25.0 | 0 |
| PreToolUse | http | B slowest | 36 | 0 | 12.0 | 19.0 | 19.0 | 0 |
| PreToolUse | http | A slowest | 36 | 0 | 12.0 | 19.0 | 19.0 | 0 |
| PostToolUse | binary | B slowest | 36 | 0 | 18.0 | 28.0 | 33.0 | 0 |
| PostToolUse | binary | A slowest | 36 | 0 | 18.0 | 28.0 | 33.0 | 0 |
| PostToolUse | binary | C slowest | 36 | 0 | 20.0 | 30.0 | 35.0 | 0 |
| PostToolUse | http | B slowest | 36 | 0 | 11.0 | 18.0 | 19.0 | 0 |
| PostToolUse | http | A slowest | 36 | 0 | 11.0 | 18.0 | 19.0 | 0 |
| PostToolUse | http | C slowest | 36 | 0 | 14.0 | 21.0 | 22.0 | 0 |

Hooks per segment size in part 2 (variant, event: tool calls in the segment -> hooks): binary PostToolUse: 3->108; binary PreToolUse: 3->108; http PostToolUse: 3->108; http PreToolUse: 3->108

#### Load1 (at the end of the session) against the kept samples, measure B

| Part | Event | Variant | load | n | p50 | p95 | max | n > 50 ms |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| seq | PreToolUse | binary | < 2 | 108 | 15.0 | 20.0 | 25.0 | 0 |
| seq | PreToolUse | binary | >= 2 | 4 | 17.0 | 18.0 | 18.0 | 0 |
| seq | PreToolUse | http | < 2 | 108 | 5.0 | 15.0 | 18.0 | 0 |
| seq | PreToolUse | http | >= 2 | 4 | 5.5 | 14.5 | 16.0 | 0 |
| seq | PostToolUse | binary | < 2 | 108 | 15.0 | 18.6 | 125.0 | 1 |
| seq | PostToolUse | binary | >= 2 | 4 | 15.5 | 17.9 | 18.0 | 0 |
| seq | PostToolUse | http | < 2 | 108 | 3.0 | 4.6 | 9.0 | 0 |
| seq | PostToolUse | http | >= 2 | 4 | 3.0 | 3.0 | 3.0 | 0 |
| par | PreToolUse | binary | < 2 | 42 | 15.0 | 18.0 | 20.0 | 0 |
| par | PreToolUse | binary | >= 2 | 66 | 15.0 | 19.0 | 25.0 | 0 |
| par | PreToolUse | http | < 2 | 45 | 7.0 | 17.6 | 19.0 | 0 |
| par | PreToolUse | http | >= 2 | 63 | 5.0 | 14.9 | 19.0 | 0 |
| par | PostToolUse | binary | < 2 | 42 | 15.5 | 20.9 | 26.0 | 0 |
| par | PostToolUse | binary | >= 2 | 66 | 15.0 | 27.8 | 33.0 | 0 |
| par | PostToolUse | http | < 2 | 45 | 5.0 | 18.0 | 19.0 | 0 |
| par | PostToolUse | http | >= 2 | 63 | 5.0 | 15.9 | 18.0 | 0 |

#### Server-Timing total (hooks-server, ms), kept samples

| Part | Event | Variant | n | p50 | p95 | max |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| seq | PreToolUse | binary | 112 | 0.56 | 0.77 | 2.96 |
| seq | PreToolUse | http | 112 | 0.58 | 0.82 | 2.58 |
| seq | PostToolUse | binary | 112 | 0.57 | 0.83 | 4.67 |
| seq | PostToolUse | http | 112 | 0.57 | 0.78 | 3.02 |
| par | PreToolUse | binary | 108 | 0.49 | 0.63 | 0.74 |
| par | PreToolUse | http | 108 | 0.51 | 0.71 | 2.37 |
| par | PostToolUse | binary | 108 | 0.48 | 0.64 | 2.41 |
| par | PostToolUse | http | 108 | 0.48 | 0.67 | 0.86 |

Sessions: seq-binary: 28, seq-http: 28, par-binary: 36, par-http: 36
Health failures: 0 of 128 sessions

Hooks per segment in part 2: every one of the 72 sessions issued the three Bash calls in one assistant message (3 hooks per event in each of the 72 turns; 36 turns per variant per event; none dropped).

Discards and errors: 0 discarded (0 health failures in 128 sessions, every hook had its Server-Timing row), 0 hooks not successful. Load1 over the run (`acceptance4-samples.tsv`): 0.66 to 3.38; another agent ran tests on this host, so the later part 2 sessions mostly ran at load1 >= 2 (66 of 108 binary hooks, 63 of 108 http hooks); the load table shows the p50 unchanged and the p95 of the binary PostToolUse rising from 20.9 to 27.8.

## Method

- Host and setup as round 3: real hooks-server plus the fake Authentik on loopback behind the local front (stands in for the gateway; the real gateway and the live Authentik are not touched), sandbox installed by the bundle's own `install.sh` with real `systemctl --user` socket units (prefix `hh-accept4-<pid>`, relay socket on loopback port 20001, because another test held 20000), `HOOK_RELAY_HTTP=1` in `client.env`. The Claude login is the user's own, used through the normal Claude config (nothing copied); only the plugin comes from the sandbox (`--plugin-dir`).
- Variant `http`: a snapshot copy of the rendered plugin of that install (`acceptance4-rendered-hooks.txt`: SessionStart is the binary, SubagentStart, PreToolUse, PostToolUse and SubagentStop are `type: http` to `127.0.0.1:20001/hook/claude`, key and claim headers in `headers`, key masked).
- Variant `binary`: the same install rendered by the installer's own helper, `harness-hooks install-helper claude-render ... <relay port> - <claims>`, called with no relay key (`-`): the helper turns every `http` choice into the AOT binary in exec form (`command` plus `args: ["hook","claude","<Event>"]`, no shell) when there is no key to prove the port (code path `noHttp` in `claudeRender`). Result checked in `acceptance4-rendered-hooks.txt`. SessionStart is the same command in both.
- Both variants use the same install, the same running agent (socket activated, `active` after every one of the 128 sessions, `acceptance4-units.txt`), the same token and the same server. Each session starts with SessionStart (binary in both), so no measured hook is the first of its session.
- Rotation, written down before the first run: one warm-up session per variant, then session k of 2 x N runs `binary http http binary` repeated. Part 1: 28 sessions per variant, prompt asks for four Bash calls `true` one per turn. Part 2: 36 sessions per variant, prompt asks for three Bash calls (`true`, `pwd`, `uname`) in one message; all 72 did so.
- Timing source: Claude Code's `--debug-file` log, 1 ms resolution, one clock for both variants. Claude logs no start line for a command hook, so the start of a command hook is the finished line minus its own `(N ms)` (A and B are then equal for the binary, the success line shares the millisecond of the finished line). For http the start is the POST line. B is therefore the same interval for both: Claude's start of the hook to the success line. C anchors on an upstream line for PostToolUse. Server-Timing: the front logs one row per hook request with the event and the tool call id; each hook claims the first unclaimed row of its event inside its interval (plus or minus 5 ms), so within a parallel turn which row belongs to which hook can be swapped (the presence check is exact, the value assignment inside a turn is not).
- Statistics: `../scripts/acceptance4-stats.py` (percentiles by linear interpolation, as earlier rounds). Run: `../scripts/acceptance4.sh setup | seq 28 | par 36 | teardown`.

## Deviations

- The installed plugin matches PostToolUse for the `Agent` tool only. A Bash call would fire no PostToolUse, so both variants use the matcher `Agent|Bash` for PostToolUse (edited in the copied hooks.json of each; PreToolUse already matches `Agent|Bash`). Nothing else differs between the two files except the transport.
- The variants run from copies loaded with `--plugin-dir`, not from the installed marketplace, so that the SessionStart relay re-check cannot rewrite the http variant mid-run. The re-check itself still runs each session (HOOK_RELAY_HTTP=1). The relay was proven by the install and the rendering kept `http` in every http session (every http hook got status 200 and a server row; no error).
- The binary variant also turns SubagentStart and SubagentStop into the binary; those events do not occur in these sessions.
- Stats script change: `acceptance-front.ts` now also logs the event name and the tool call id of each hook request (two columns appended; earlier readers use columns 0 to 5 only). `acceptance2.sh` takes the unit prefix from `ACT_PREFIX` and accepts `hh-accept4-*` in its cleanup guard.

## Limits

- One host, one Claude Code version (2.1.353), model haiku, 16 CPUs, load1 0.66 to 3.38 with another agent testing at the same time. The sessions of the two variants were interleaved so a load change hits both, but the later part 2 sessions ran at higher load than part 1.
- 1 ms resolution: the http hook's p50 of 3 to 5 ms is within a few quantization steps; differences under 2 ms are not resolved.
- The measure is Claude Code's view of the hook, with Claude's own scheduling included. It does not show CPU cost (the binary starts a process per hook, the relay does not; CPU time was not measured).
- The local front replaces the gateway: a real gateway adds its round trip to both variants alike (earlier rounds: the server leg is under 1 ms; `acceptance3-summary.md`).
- Cold paths (first hook after agent start, token refresh, warming, fail-closed) are not part of this study. The http relay when the agent is down was measured in round 1 (`acceptance-summary.md`), not here.
- The 125 ms binary PostToolUse sample (session 56 of part 1) has no explanation in the data (server total 0.45 ms, load1 0.9); a single sample of 880.
- The Claude Code and the herdr/user hooks of the user's own settings run beside ours in each session, as in earlier rounds; they are the same for both variants.

## Housekeeping

Nothing deleted. Units `hh-accept4-1098697-*` stopped (their files and drop-ins stay in the user's systemd directory); the stray on-demand agent of the sandbox was stopped with SIGTERM; the stale socket file under the runtime directory stays. The study's raw debug logs are not in the repository (they hold the user's own hook output): they are in the run directory named in the report.
