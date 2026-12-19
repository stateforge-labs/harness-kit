---
id: R-2026-12-18-03
name: "Hook client latency, step by step"
question: "Where do the ~200 ms warm / ~1 s cold of one hook go on the client, and how much do an AOT binary, an agent-held keep-alive connection and Claude Code http hooks remove?"
date: 2026-12-18
owner: "harness-kit architect"
method: benchmark
status: open
superseded_by: null
confidence: medium
informs: [G13 fast hook client (plan docs/plans/g13-fast-hook-client/)]
tags: [hooks, latency, client, bun, aot]
---

# Hook client latency, step by step

## Question

Where does the time of one hook go on the client today, and which transport per harness and event meets the owner's acceptance
target: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms, end to end as the harness runs the hook?

It matters now because the owner made latency an acceptance criterion of phase 21 and of harness-kit. Reported today: ~200 ms warm and
~1 s cold per hook from the client, against ~10 ms for gateway plus hooks-server on a reused connection (t2w, 2026-12-18, reported, not
measured here).

## Method

**Protocol (written before collecting).**

- Candidates: today's chain (`sh run-shim.sh` -> `bun hook-shim.mjs` -> agent socket for the token -> a new HTTP connection), each step
  of it alone, the same shim compiled with `bun build --compile` (plain, `--bytecode`, `--bytecode --minify`), a prototype AOT client
  that only forwards to the agent (Node APIs, then Bun-native I/O), Claude Code `http` hooks to a loopback agent, OpenCode's in-process
  plugin, and the agent's start. Pinned versions: Bun 1.4.4 (the CI image), Claude Code 2.1.353, Codex CLI 0.177.4, OpenCode 1.18.30.
- Workloads: generated (an empty program, one I/O call) for the runtime floor; real: the Claude `PreToolUse` Bash fixture
  (`packages/hooks/fixtures/claude/PreToolUse/04-bash.json`) answered by a real hooks-server.
- Timing: one timer per candidate (`scripts/bench.ts`, `performance.now()` around a spawn), candidates interleaved per round, 50 warm
  rounds and 20 cold rounds, one smoke round whose output is kept. Cross-check with hyperfine 2.0.0 (`-N`, 5 warm-ups). Median with the
  range; raw TSV in `evidence/`.
- Cold: the page cache of the files the candidate runs (script, `.mjs`, compiled binary, Bun) is dropped before each run with
  `posix_fadvise(DONTNEED)` (`scripts/evict.py`, no root needed).
- End to end as the harness runs it: Claude Code's own debug log (`--debug-file`): command hooks print `finished with status 0 (N ms)`;
  http hooks are timed from the `HTTP hook POST` line to the `response status` line (1 ms resolution).
- Network leg: the gateway's hook route from this host, new connection vs kept-alive, from curl and from one Bun process (the agent's
  shape). Without a token the gateway answers 401, so this leg times TLS plus the gateway, not hooks-server.
- Time box: one working session (2026-12-18, ~3 h). Judge: a transport passes when its measured or derived p50/p95/cold are within the
  target with the network leg added.

**Deviations.** No hyperfine package on the host: it ran through `mise x hyperfine@latest`. The Bun binary stayed in the page cache in
cold runs because other Bun processes on the host map it (`DONTNEED` does not drop mapped pages), so the cold numbers of today's chain
are optimistic; the compiled binaries are single-use files and were truly evicted. No real Authentik token was used (rule: no secrets),
so the authenticated gateway path is derived from the 401 path plus the server's own time.

Host: Intel Xeon W-2175, 16 CPUs, 51 GB RAM, Linux 6.12 x86_64, load average 7.6 (other agents running) during the step runs and ~1.5
later (`evidence/host.txt`).

## Findings

### F1. Today's chain costs ~60 ms on this host before any network; most of it is the Bun process, not the hook

Warm, 50 interleaved rounds, loopback hooks-server, no TLS (`evidence/client-steps-warm.tsv`, summary `.summary.txt`):

| Step | p50 ms | p95 ms | Note |
| --- | ---: | ---: | --- |
| spawn a process (`/bin/true`) | 1.2 | 1.4 | floor |
| `sh run-shim.sh` up to `exec` (client.env checks, 4 `find` calls) | 11.7 | 13.6 | ~10.5 ms of shell work |
| `bun empty.mjs` | 7.5 | 9.3 | Bun start |
| `bun hook-shim.mjs`, direct to the server, no agent | 43.0 | 59.7 | module load, Node streams, one new HTTP connection |
| same, token from the agent socket | 47.9 | 57.4 | +~5 ms socket round trip and settings read |
| **today's full chain** (`sh run-shim.sh` -> bun shim -> agent -> server) | **60.1** | **68.7** | |
| curl, new loopback connection, same POST | 12.7 | 16.6 | the server and connection share |

Measured as Claude Code 2.1.353 runs the hook (`evidence/claude-code-capture.tsv`, 29 calls after the first): today's chain
**p50 61 ms, p95 70 ms, first call 65 ms**; one earlier first call of a fresh session was 142 ms. Confidence: high for this host; the
~200 ms reported on users' machines adds TLS per hook (F5) and slower machines (UNMEASURED here).

### F2. The compiled shim is no faster until its code stops using `process.stdin`/`process.stdout`

| Candidate (warm) | p50 ms | p95 ms | cold p50 ms |
| --- | ---: | ---: | ---: |
| `hook-shim` compiled, plain | 47.4 | 54.6 | 89.4 |
| compiled `--bytecode` | 21.3 | 27.0 | 57.7 |
| compiled `--bytecode --minify` | 21.6 | 28.0 | 58.1 |

(`evidence/client-steps-{warm,cold}.tsv`.) `--bytecode` halves the start of the real shim; `--minify` changes nothing measurable.

The compiled start floor depends on the I/O API (hyperfine, 40 runs each, `evidence/hyperfine-io-apis.json`):

| Compiled program (bytecode, minify) | mean ms |
| --- | ---: |
| `console.log("{}")` | 5.8 |
| `Bun.write(Bun.stdout, ...)` | 6.4 |
| `await Bun.stdin.text()` then `Bun.write(Bun.stdout)` | 7.6 |
| `fetch` to loopback | 6.8 |
| `import { connect } from "node:net"` | 9.4 |
| `process.stdout.write(...)` | 22.2 |
| `for await (... of process.stdin)` then `process.stdout.write` | 27.5 |

A copy of the `bun` executable runs `empty.mjs` in 8.6 ms (`bun` itself 7.9 ms), so the file is not the cost; touching Node's
`process.stdin`/`process.stdout` costs ~15-20 ms in a compiled binary. Confidence: high (two timers agree).

### F3. An AOT client that only forwards to the agent, with Bun-native I/O, takes ~10 ms

Prototype `scripts/proto-forward-native.ts` (stdin -> agent unix socket -> agent forwards on its kept-alive connection -> stdout,
fail-open `{}`), 50 warm / 20 cold rounds (`evidence/aot-native-{warm,cold}.tsv`):

| Candidate | warm p50 | warm p95 | cold p50 | cold p95 |
| --- | ---: | ---: | ---: | ---: |
| same prototype with Node APIs (`node:net`, `process.std*`) | 18.7 | 23.3 | 44.2 | 52.7 |
| **Bun-native prototype** | **9.5** | **12.4** | **32.9** | **38.0** |
| Bun-native, agent down (fail-open `{}`) | 7.9 | 11.1 | 30.9 | 36.7 |

As Claude Code runs it (command hook, `evidence/claude-code-capture.tsv`): **p50 13 ms, p95 15 ms, max 15 ms**, first call 15 ms.
The cold rows evict the 111 MB binary each run; ~23 ms of cold is reading it back.

### F4. A Claude Code `http` hook to the agent on loopback costs ~2 ms, and Claude Code keeps the connection

Claude Code 2.1.353, `type: "http"`, URL `http://127.0.0.1:<port>/hook/claude` (the fake agent, which forwards to the server on its
kept-alive connection): **p50 2 ms, p95 5 ms, first call 7 ms** (`evidence/claude-code-capture.tsv`). All calls of one session came from
one client TCP port (`evidence/claude-http-hook-env-and-connection.md`): Claude Code reuses one connection per session. A header value
`$VAR` with `allowedEnvVars` is filled from the settings file's `env` block or from the process environment (same file).

Docs (`evidence/claude-code-hooks-doc.md`, https://code.claude.com/docs/en/hooks.md, 2026-12-18): http hooks exist on every event
harness-kit uses except `SessionStart` ("supports only `command` and `mcp_tool` hooks") and `Setup` ("only `command`"); `SubagentStart`
is in the http list. Failure (non-2xx, connection error, timeout) is a non-blocking error, so the action proceeds (fail-open); the
default timeout is 600 s, so the hook must set its own. `mcp_tool` hooks on `SessionStart` at launch are skipped ("before the session's
MCP servers are available"). Headers take only `$VAR` interpolation; there is no per-call header helper. Confidence: high (docs plus a
live probe).

### F5. The network leg: a kept-alive connection to the gateway costs ~3 ms; a new one ~11-24 ms

From this host to the gateway hook route (401 without a token; `evidence/gateway-keepalive.tsv`, one Bun process, 200 rounds
interleaved): **kept-alive p50 3.0, p95 6.6, p99 27.6 ms**; new connection per request p50 10.8, p95 21.3 ms. curl, new connection
per run (`evidence/gateway-new-conn.tsv`, 40 runs): TLS handshake p50 20.9 ms, total p50 24.1, p95 36.9 ms. Today's shim opens a new
connection per hook, so it pays this on every hook. The 401 path does not include JWT validation of a real token or the hop to
hooks-server: derived, add the server's own time (F7).

### F6. The agent's start and OpenCode

- Agent start to its first socket answer (`evidence/agent-start-{bun,aot}.tsv`, 15 runs): **bun-run 52.7 ms p50**, **compiled 20.9 ms
  p50**. It is paid once per boot or crash, on the first hook.
- OpenCode's in-process plugin `forward()` (`evidence/opencode-inprocess.tsv`, 300 calls in one Bun process): **p50 0.88, p95 1.55,
  p99 2.87 ms** with the token from the agent socket and the plugin's own kept-alive connection. Routing it through the agent would add a
  hop and remove nothing.

### F7. hooks-server's own time is under 1 ms; compiling it cuts its cold start, not its per-request time

Measured by a Sonnet subagent and checked against its raw files (`evidence/server-load.tsv`, `server-load-*.json`, `server-misshit.tsv`,
`server-cold.tsv`, `server-rss-afterload.txt`, `server-sizes.txt`, `server-compat.txt`; scripts `scripts/server-*`). Load: oha 1.17.0,
10 s per level after 3 s warm-up, keep-alive, loopback, a mix of 6 real fixtures; (a) auth off, (b) policy URL to a fake OHS that
answers at once, trusted-proxy identity headers. Load generator and server share the 16 CPUs.

| Config | c | p50 ms | p95 ms | p99 ms | req/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| (a) bun-run | 1 | 0.20 | 0.33 | 1.82 | 4164 |
| (a) AOT | 1 | 0.18 | 0.29 | 1.59 | 4619 |
| (a) bun-run | 32 | 3.63 | 7.99 | 11.2 | 7096 |
| (a) AOT | 32 | 3.17 | 6.62 | 8.84 | 8805 |
| (b) bun-run | 1 | 0.22 | 0.34 | 1.88 | 3821 |
| (b) AOT | 1 | 0.20 | 0.32 | 1.78 | 4122 |
| (b) bun-run | 32 | 4.73 | 8.90 | 10.7 | 6115 |
| (b) AOT | 32 | 4.07 | 8.15 | 11.0 | 6503 |

- Policy: a cache hit costs ~0.03 ms; a miss ~0.6-0.9 ms plus the OHS round trip (fake OHS: zero).
- Cold start, spawn to first 200 (20 runs): **bun-run p50 123 ms, AOT p50 38 ms**.
- Memory: RSS after the first request 57.7 MB (bun-run) vs 40.9 MB (AOT), but **after load 60-64 MB (bun-run) vs 217-308 MB (AOT)**.
  Not explained; a threat to running the compiled server in a pod with a tight memory limit until it is understood.
- Compiled-mode gap: `HOOK_MIDDLEWARE` pointing at an external `.ts` file that imports `@stateforge-labs/harness-hooks` fails ("Cannot
  find package"); a self-contained middleware file loads. Phase 21's deployment does not set `HOOK_MIDDLEWARE` (checked in the k3s
  manifests for `apps/agent-hooks`). Policy, trusted proxy, unix socket and `/install/*` behaved as in bun-run.
- Size: binary 112.4 MB (53.4 MB gzip), dynamically linked to glibc, so a bare `scratch` image does not run it; a glibc distroless
  base is needed. Estimated image ~135 MB vs ~245 MB today (`oven/bun:1.4.4` measured 237 MB in podman; the glibc base is an estimate).

For the hook latency budget the server is not the problem: its share is ~0.2 ms per request at c=1 against ~3 ms for the kept-alive
gateway leg and 60 ms for today's client.

### F8. Codex: the AOT command meets the target; mcp_tool is faster but skips SessionStart and cannot carry the environment

Measured by a Sonnet subagent with Codex CLI 0.177.4 (`codex exec`, temporary `CODEX_HOME` with the auth file linked, hooks and MCP
server given only as `-c` overrides; `scripts/codex-*`; raw `evidence/codex-capture.tsv`, `codex-wrap-us.tsv`,
`codex-sink.trimmed.jsonl`, `codex-hdr-helper.log`, facts `evidence/codex-facts.md`). I re-read the TSV and the facts file. Codex writes
no per-hook log line; its own timing is the OTel histogram `codex.hooks.run.duration_ms` (integer ms, a mean per run), so percentiles
come from a wrapper around the command (`date +%s%N` before and after, adds ~1-2 ms).

| Transport (loopback server, through the fake agent) | Codex OTel mean ms | wrapper p50 | wrapper p95 | max |
| --- | ---: | ---: | ---: | ---: |
| today's chain (command) | 68-79 | 64 | 86 | 93 |
| AOT client (command) | 18 | 12 | 14 | 15 |
| `mcp_tool` to a local MCP server that forwards | 1.6-1.9 | n/a | n/a | 4 |

- `SessionStart`: command today 68-77 ms, AOT 19 ms; `mcp_tool` **failed at launch** (OTel `status=failed`, 0 ms; the MCP server connects
  after `SessionStart` fires). So `SessionStart` stays a command in Codex too.
- `mcp_servers.<id>.http_headers_helper` works for an `http://127.0.0.1` server and ran **once per session**, not per request (3 helper
  runs for 3 sessions, ~30 calls each). A short-lived Authentik token from that helper would go stale in a session longer than its
  lifetime (1 h), so the helper can carry a long-lived local key, not the gateway token.
- One MCP session per server per Codex process, all calls on one TCP connection; the session is shared with the model's own tool calls,
  so a `hook` tool is listed to the model too.
- `input` templates: a value that is exactly one `${path}` keeps its JSON type (`"${tool_input}"` arrives as an object); there is **no
  whole-payload placeholder**, and an unknown path (`${nope}`) makes the hook fail with no call sent. The installer would have to list
  every field per event and per Codex version.
- An `mcp_tool` hook cannot read the environment, so the `ENG_PROJECT`/`ENG_AGENT_ROLE` claims (`x-hook-project`, `x-hook-role`, from
  the hook process's environment today) cannot reach the server on that path. Inferred from the template rules above: templates resolve
  paths of the hook input only.

### F9. Binary size and download cost

`evidence/binary-sizes.txt` (Bun 1.4.4, `--compile --bytecode --minify`):

| Target | raw MB | gzip MB | xz MB |
| --- | ---: | ---: | ---: |
| linux x64 | 111.2 | 52.9 | 40.3 |
| linux arm64 | 111.3 | 52.7 | 37.2 |
| darwin arm64 | 91.3 | 41.9 | 28.0 |
| darwin x64 | 100.2 | 44.5 | 32.6 |

The Bun runtime is nearly all of it; the hook code is under 1 MB of the total. A client downloads one platform's binary (42-53 MB
gzip) per release that changes it. All four targets cross-compile on linux x64 (darwin and arm64 binaries not run here).

### F10. Capability matrix: harness x event x transport

Events are the phase 21 eng set (`packages/hooks-server/scripts/lib/client-config.ts`, `ENG_HOOKS`): `SessionStart`, `SubagentStart`,
`PreToolUse` (`Agent|Bash`), `PostToolUse` (`Agent`), `SubagentStop`; OpenCode's plugin hooks for the same moments. Latency: measured on
loopback as the harness ran it (M), or derived (D) = measured parts added. "+net" = the agent's kept-alive gateway leg, 3.0 ms p50 / 6.6
p95 (F5), plus the server's ~0.2 ms (F7).

| Harness | Event | Transport | Docs and version checked | Fresh token | On failure | Warm p50 / p95 ms | Cold ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | SubagentStart, PreToolUse, PostToolUse, SubagentStop | **http -> agent loopback** | hooks.md 2026-12-18; 2.1.353 live | agent adds it | non-blocking (fail-open), own timeout | M 2 / 5, D +net = 5 / 12 | D ~60-80 (agent started by SessionStart) |
| Claude Code | SessionStart | **AOT command** (http not supported; mcp_tool skipped at launch) | hooks.md; 2.1.353 live | agent adds it | exit 0 + `{}` (fail-open) | M 13 / 15, D +net = 16 / 22 | D 33 + agent start 21 + TLS 11-24 = ~65-80 |
| Claude Code | any | today's shim (fallback: unknown platform) | 2.1.353 live | agent token per hook | `{}` | M 61 / 70 (+ TLS 11-24 per hook) | M 65-142 first hook |
| Codex | every eng event | **AOT command** | learn.chatgpt.com/docs/hooks 2026-12-18; 0.177.4 live | agent adds it | exit 0 + `{}` | M 12 / 14 (OTel mean 18), D +net = 15 / 21 | D ~65-80 |
| Codex | PreToolUse, PostToolUse, SubagentStart/Stop | mcp_tool -> agent MCP (option, not chosen) | same; 0.177.4 live | agent adds it (helper: once per session, local key only) | non-blocking | M OTel mean 1.6-1.9, D +net = ~5 / ~10 | n/a: skipped at SessionStart |
| Codex | any | today's shim (fallback) | 0.177.4 live | agent token per hook | `{}` | M 64 / 86 | M 68-77 |
| OpenCode | the plugin's hooks | **in-process plugin, own kept-alive fetch** | OpenCode 1.18.30 installed; plugin API per G11 study | agent socket per call (today) | plugin returns null (fail-open) | M 0.9 / 1.6 (in-process), D +net = 4 / 8 | D first call: new TLS 11-24 |

No cell is UNKNOWN for the eng events on these versions. Older harness versions are not measured: the matrix takes the version checked
here as the minimum until an older one is checked.

## Options rejected and drawbacks

- **Compile today's shim unchanged (owner's first direction).** Measured 21 ms warm / 58 ms cold with `--bytecode`, and it still opens a
  new TLS connection per hook (+11-24 ms) and reads the token over the socket. It meets the warm target only without the network; the
  Bun-native forwarder is 2x faster and keeps the token out of the hook process.
- **Codex `mcp_tool` hooks to the gateway with `http_headers_helper`.** The helper runs once per session (F8), so a 1 h token goes stale;
  `SessionStart` is skipped; the env claims cannot be sent; the hook tool is visible to the model. Kept only as a later option through
  the local agent (key, not token), for ~10 ms less per hook.
- **OpenCode through the agent.** The plugin already pays 0.9 ms in process on its own kept-alive connection (F6); one more hop would
  add time.
- **Per-hook token in a Claude http header.** Headers take only `$VAR`; no per-call helper exists (F4); a token in the environment would
  be stale after 1 h and visible to every child process.
- **A bare `scratch` server image.** The compiled server links glibc (F7).

Drawbacks of the recommended design: a 42-53 MB download per platform per release that changes the binary (F9); a loopback port that
other local users can reach (needs a per-user key and, on Linux, a peer uid check); the agent becomes the single path for Claude Code
http hooks, so a dead agent means fail-open hooks until the next `SessionStart` or AOT hook restarts it.

## Limits and threats to validity

- One host (x86_64 Linux, loaded); macOS and arm64 UNMEASURED. Users' laptops may be slower; the ratios should hold, the absolute numbers
  may not.
- The Bun runtime stayed cached in cold runs of today's chain (see Deviations): today's cold is understated.
- The authenticated gateway path is derived (401 path + server time), not measured with a real token.
- Claude Code's http timing has 1 ms resolution; its command timing is Claude Code's own number.
- Compiled binaries autoload `.env` and `bunfig.toml` from the working directory unless built with `--no-compile-autoload-dotenv` and
  `--no-compile-autoload-bunfig` (Bun 1.4.4 `bun build --help`, `evidence/bun-compile-flags.md`); every binary here was built with both.

## Recommendation

**Proceed, with conditions** (confidence medium: client and harness numbers are measured on one Linux host; the gateway leg with a real
token and macOS are derived).

1. Make the login agent the client's hook relay: it keeps one kept-alive connection to the gateway and adds the fresh token; it serves
   the unix socket (AOT command clients) and a loopback HTTP endpoint (Claude Code http hooks) guarded by a per-user key and, on Linux,
   a peer uid check.
2. Claude Code: http hooks to the agent for every event that supports them; `SessionStart` as the AOT command, which also starts the
   agent. Codex: the AOT command for every event. OpenCode: keep the in-process plugin. Unknown platforms and older versions: today's
   shim.
3. The AOT client is one compiled binary per platform, written with Bun-native I/O only (no `process.stdin`/`process.stdout`, no
   `node:net` on the hook path), built with `--bytecode` and with `.env`/`bunfig.toml` autoload off; CI builds all four platforms; the
   install endpoint serves only the client's platform.
4. Choose per event from one capability matrix kept in harness-kit, with the source and version of each row (F10), tested end to end.
5. The compiled server is not needed for hook latency (F7); build it, but deploy it only after its memory growth under load is explained.

Derived result against the target: warm p50 ~5 ms (Claude http) and ~16-21 ms (AOT command), warm p95 ~12-22 ms, cold ~65-80 ms; all
within 30 / 50 / 150 ms. The real check is a capture with a real login through the gateway after the build.

## Open questions and follow-ups

- Measure with a real token through the gateway, on macOS (arm64) and on a slower laptop: the capture scripts here run as they are.
- Why the compiled server's RSS grows to 217-308 MB under load (F7).
- The lowest Claude Code and Codex versions that support each transport; until checked, the matrix uses the versions measured here.
- Whether Claude Code reconnects to the hook URL after the agent restarts mid-session (expected: a new connection per call after an
  error; to be captured).
