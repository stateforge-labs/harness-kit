# G13 interface contract: fast hooks (agent socket op, AOT binary, install negotiation)

Owner decisions (2026-12-18): build the plan (`plan.md`) as one MR; Codex uses the AOT command for every event; OpenCode keeps its
in-process plugin unchanged; the client binaries live in the hooks-server image and only the client's platform is served; no server
AOT (keep today's server, add `Server-Timing`). Acceptance: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms, measured on the built
artifacts as the harness runs the hook. Evidence: study `docs/research/studies/2026-12-18-hook-client-latency/`.

This file fixes the names more than one work item uses. Do not change one without telling the orchestrator.

**Amended 2026-12-20 (ADR 0008, `docs/decisions/0008-every-claude-and-codex-hook-runs-the-prebuilt-program.md`).** Claude's tool events no longer use `http` hooks: the prebuilt `harness-hooks` command runs every Claude and Codex event. The agent's loopback listener (the relay, with its key, port, socket unit and untrusted state) is removed; C2, C11 (relay parts), C12 and the relay parts of C5, C6, C8, C10 and C13 are marked removed below (the numbers stay). A cold first hook may wait up to 1 s for the login (C9).

## Rules (all items)

- G12 rules hold: the access token goes only to the gateway (https, or http on loopback) as `authorization: Bearer`, never to disk,
  a log, argv, the environment of a hook, or the screen. The agent holds it. The refresh token stays where G12 put it.
- Fail open: any error gives the harness's fallback answer (`{}`, or the fail-closed answer when `HOOK_SHIM_FAIL=closed`), exit 0,
  within the hook's deadline (`HOOK_SHIM_TIMEOUT_MS`, default as today). One "not logged in" notice per session, as in G12.
- Clients never compile or install a toolchain. On the binary path the client needs only `sh`, `curl`, `gzip` and one of `sha256sum`,
  `shasum` or `openssl`: no Bun, no Node.
- The old shim (`sh run-shim.sh` + a runtime + `hook-shim.mjs`) stays, unchanged in behaviour, for platforms without a binary and for
  harness versions below the matrix rows.
- Tests are e2e through the real server (`packages/hooks-server/test/e2e/harness.ts`) and the fakes there (fake Authentik, fake
  agent clients). No unit tests. Every `rm` in a script or command has its guard in the command (`"${DIR:?}"/name`) or a literal path.
- The hook path of the binary uses Bun-native I/O only: `Bun.stdin.text()`, `Bun.write(Bun.stdout, ...)`, `Bun.connect({ unix })`. No
  `process.stdin`, `process.stdout`, `node:net`, `node:stream` or `zod` on that path (measured: +15-20 ms). Everything else loads with
  `import()` only when another command runs.
- Compiled with the pinned Bun (CI image `oven/bun:1.4.4`): `bun build --compile --splitting --bytecode --format esm --minify
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig --target bun-<os>-<arch>`.

## Names

| Name | Value |
| --- | --- |
| Platforms | `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64` (`uname -s` Linux/Darwin, `uname -m` x86_64/amd64 -> x64, aarch64/arm64 -> arm64) |
| Binary in the bundle | `bin/<platform>/harness-hooks.gz` (gzip -9 of the compiled file) |
| Installed binary | `$STATE/current/bin/harness-hooks` (replaces the G12 sh wrapper on the binary path; the wrapper stays on the shim path) |
| `client.env` new key | `HOOK_BIN` (absolute path of the installed binary, binary path only) |
| Env (test seam, only with `HOOK_TEST_SEAMS=1`) | `HOOK_REPORT_LOGIN_WAIT=1` (the binary prints the login wait on stderr, C9) |
| Claim headers | as today: `HOOK_SHIM_ENV_HEADERS` (`ENG_PROJECT=project,ENG_AGENT_ROLE=role`) -> `x-hook-project`, `x-hook-role` |
| Transports | `aot` (the binary as a command), `plugin` (OpenCode in-process), `shim` (today's chain) |

## C1. Agent socket op `hook` (item A implements, item B calls)

Request, one line of JSON on the 0600 socket:
`{"op":"hook","harness":"claude"|"codex","body":"<the hook payload, a JSON text>","headers":{"x-hook-project":"...","x-hook-role":"..."}}`

- `harness` matches `^[a-z0-9-]{1,32}$`; `body` is a string of at most 8 MiB; `headers` only names `^x-hook-[a-z0-9-]{1,40}$` with values
  that pass the shim's `SHIM_ENV_VALUE_PATTERN`; anything else in `headers` is dropped. The request line limit for op `hook` is 8 MiB
  (the other ops keep 64 KiB).
- Answers (one line): `{"ok":true,"status":<upstream status>,"body":"<upstream body text>"}`, or
  `{"ok":false,"reason":"not_logged_in"|"refresh_failed"|"insecure_url"|"upstream_unreachable"|"timeout"|"warming"|"bad_request","definitive"?:true}`.
  Either answer carries `"waited_ms":<n>` when the hook waited for the start-up login (C9); it is absent when the hook did not wait. With
  `HOOK_TEST_SEAMS=1` and `HOOK_REPORT_LOGIN_WAIT=1` the binary prints it on stderr as `harness-hooks hook: login wait <n> ms` (0 when absent).
- The agent posts `POST <HOOK_URL>/hook/<harness>` on one kept-alive connection (Bun `fetch`, keepalive), with `content-type`,
  `authorization: Bearer <fresh token>`, `x-hook-client: harness-hooks/<version>` and the claim headers. On 401/403 it drops its access
  token (as op `forget`) and answers the status. It never sends the token to a URL that is not https or loopback (`insecure_url`).
- A hook resets the agent's idle timer.

## C2. Agent loopback listener: removed 2026-12-20 (ADR 0008)

The agent has no TCP listener: no key, no port, no `Host` or `Origin` check, no peer-uid check, no HTTP parser. The agent listens on its 0600 unix socket only (C8). Claude Code runs the binary for every event (C6).

## C3. The binary (item B)

One executable, `harness-hooks`, commands:

| Command | What |
| --- | --- |
| `hook <harness> [<Event>]` | stdin payload -> stdout answer, exit 0 always. Socket op `hook` with the claim headers from its environment and `client.env`. Agent down: start `<self> agent` detached under the G12 start lock and retry until the deadline minus the direct budget; no agent by then: one direct call in process (load the stored login, refresh, post) within the deadline; else the fallback. |
| `agent`, `login`, `logout`, `status` | the G12 commands, same flags and behaviour (the relay line of `status` is gone, ADR 0008) |
| `install-helper <cmd> ...` | the JSON helper `install.sh` uses (item D defines the commands); replaces the inline `j.mjs` when a binary is present |
| `version` | prints `harness-hooks <version>` |

The agent started by the binary is the binary (`<self> agent`), not a runtime.

## C4. Install negotiation (item C serves, item D asks)

`GET /install/manifest?os=<linux|darwin>&arch=<x64|arm64>&claude=<v>&codex=<v>&opencode=<v>` and `GET /install/manifest.txt?...` (same
query). A harness that is absent is left out. Versions match `^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.]+)?$`, at most 40 chars; a bad
value is 400. An unknown os/arch gives `platform: null` (shim for everything). Same authentication and cache rules as `/install/*`.

JSON (`schema: 2`):

```json
{ "schema": 2, "name": "harness-hooks", "version": "0.4.0", "serial": 161, "commit": "...", "built_at": "...",
  "platform": "linux-x64",
  "matrix": "<sha256 of the matrix rows used>",
  "harnesses": { "claude": { "version": "2.1.353", "events": { "SessionStart": { "transport": "aot", "row": "claude-sessionstart-aot", "reason": "..." } } } },
  "files": [ { "path": "bin/linux-x64/harness-hooks.gz", "sha256": "...", "size": 0, "unpacked_sha256": "...", "unpacked_size": 0 } ] }
```

Text form, one record per line, nothing else (install.sh parses it with `case` and strict patterns):

```text
schema 2
version 0.4.0
serial 161
platform linux-x64            (or: platform none)
matrix <sha256>
choice <harness> <Event> <transport> <row-id>
file <sha256> <size> <path>
unpacked <sha256> <size> <path>      (only for .gz files: the sha256 and size after gunzip)
```

`files` lists only what this client needs: `install.sh`; the platform's binary, or without one `install/helper.mjs` (the install
helper for a runtime) and, when the shim or OpenCode is used, the sh wrapper and the agent bundle; the shim files only when some event
uses `shim`; the OpenCode plugin when OpenCode is present; the Claude marketplace template when Claude is present (its shim copies only
when a Claude event uses `shim`); the Codex template when Codex is present (the renderer keeps its events, matchers and timeouts). A
bundle without a binary for the asked platform answers `platform none`. The old `GET /install/manifest.json` (no query: G11 clients and the bootstrap) lists the bundle without its `bin/<platform>/` files, so an old client does not download four binaries.

Serving: the bundle's `manifest.json` gains `platform` on binary entries and `unpacked_sha256`/`unpacked_size` on `.gz` entries.
Binaries are not kept in memory: their sha256 is checked once at load (streamed), and they are served from disk with a streaming body.
`MAX_FILE_BYTES` stays for in-memory files.

## C5. Capability matrix (item C)

`packages/hooks/src/capabilities/matrix.ts`, exported from the package:

```ts
export type Transport = "aot" | "plugin" | "shim";
export interface CapabilityRow {
  id: string; harness: "claude" | "codex" | "opencode"; events: readonly string[]; transport: Transport;
  minVersion: string; checkedVersion: string;
  source: { url: string; accessed: string }; token: string; failure: string;
  latency: { p50Ms: number; p95Ms: number; kind: "measured" | "derived"; study: string };
}
export const MATRIX: readonly CapabilityRow[];
export function choose(input: { platform: string | null; versions: Partial<Record<"claude" | "codex" | "opencode", string>> }):
  Record<string, { version: string; events: Record<string, { transport: Transport; row: string; reason: string }> }>;
```

Rows are in order of preference; the first row whose harness, event and `minVersion` match and whose transport is possible wins
(`aot` needs a platform binary; `shim` is always possible; `plugin` is OpenCode only). Rows for the eng event set (study
F10): Claude `SubagentStart|PreToolUse|PostToolUse|SubagentStop` -> `claude-tools-aot` (the binary in exec form, as SessionStart; latency derived from the Codex aot numbers), Claude `SessionStart` -> `aot`, Codex all eng events ->
`aot`, OpenCode -> `plugin`, and `shim` rows for every harness and event as the last resort. `minVersion` = the checked version until
an older one is checked.

## C6. What install.sh renders (item D)

- Claude: a per-user marketplace at `$STATE/rendered/claude-marketplace/` (dir 0700, files 0600), rebuilt on install and refresh, not
  inside `versions/` (it is per user: the binary's path). `hooks.json` per chosen transport (ADR 0008: no `http` entry):
  - `aot`: `{"type":"command","command":"<STATE>/current/bin/harness-hooks","args":["hook","claude","<Event>"],"timeout":10}` (the claim headers come from the binary's environment, `HOOK_SHIM_ENV_HEADERS`);
  - `shim`: today's handler. The plugin version is `<bundle version>-<first 12 hex of the sha256 of hooks.json>` so Claude Code reloads
    it when it changes. Matchers as in `ENG_HOOKS`.
- Codex: `$CODEX_HOME/hooks.json` with `aot` -> `"<STATE>/current/bin/harness-hooks hook codex <Event>"`, `shim` -> today's command.
- OpenCode: unchanged.
- Records `$STATE/negotiated` (the query string sent). `--refresh` detects versions again; a changed query or a new serial applies.
- After a swap the agent is stopped (as today), so the next hook starts the new binary's agent. The shim and the OpenCode plugin start
  the agent by running `bin/harness-hooks agent` directly when that file is the compiled binary (ELF or Mach-O magic), else with `sh`.
- The old registered path serves the rendered hooks (measured, Claude Code 2.1.353, capture 2026-12-20): after the marketplace path in settings.json changes, the next
  session start still loads the plugin in place from the location Claude recorded before (`known_marketplaces.json`), and only the start after that uses the new one. A
  pre-G13 install registered `$STATE/current/claude-marketplace`, which after the swap holds the new bundle's template (shim hooks). So on every render the two files that
  the render changes (`harness-hooks/hooks/hooks.json`, then `.claude-plugin/plugin.json`) are copied there, each by a temp file and a rename in its own directory
  (`install-helper claude-serve-old <rendered> <old dir>`): real files, never a missing path, never a half-written file. The bundle's pristine template is kept as
  `versions/<serial>/claude-template/` (copied once, before the first render) and is what renders read and what the manifest hashes of those two files are checked against
  (`tree_matches`, `--check`). `--check` also compares the old path's hooks.json with the rendered one. Claude's own files (`known_marketplaces.json`,
  `installed_plugins.json`) are never edited. The released client's own refresh (before G13's install.sh runs) leaves the template's shim hooks at that path, as before.
- A Claude settings entry that is exactly what a pre-G13 install wrote (`$STATE/current/claude-marketplace`) is moved to the rendered
  marketplace; any other `harness-hooks` entry is left alone and the block is printed, as before.
- The bootstrap hands install.sh the login as one line `{"access_token":"..","refresh_token":"..","expires_in":N}` (mode 0600), which
  install.sh reads with strict sh patterns, so the binary path needs no JSON parser.

## C7. Server-Timing (item C)

Every hook answer from hooks-server carries `Server-Timing: total;dur=<ms with 2 decimals>`, plus `policy;desc="hit"|"miss";dur=<ms>`
when the policy middleware looked up a policy for the request.

## Work items (one branch each, merged by the orchestrator)

| Item | Scope | Branch |
| --- | --- | --- |
| A | agent: op `hook`, kept-alive upstream (the loopback listener of the first plan was removed, ADR 0008) | `g13/relay` |
| B | the binary: entry, `hook` path, agent start, direct fallback, `version`; CI job that compiles the four platforms into the bundle; darwin signing check | `g13/bin` |
| C | matrix module, `choose`, `/install/manifest(.txt)` route, bundle manifest fields, streamed binaries, `Server-Timing` | `g13/negotiate` |
| D | install.sh and the bootstrap: detection, text manifest, download and verify, binary as helper, rendering (C6), key and port, refresh; `install-helper` commands in TS | `g13/install` |
| E | orchestrator: integration, the latency acceptance on built artifacts, MR | `perf/aot-hook-client` |

## Addendum (owner decisions 2026-12-18): socket activation and the agent's login

The OS starts the agent on the first connection (Linux: `systemd --user` socket units; macOS: a launchd agent with `Sockets`). The
agent may still exit when idle; the next hook starts it again. Without a reachable user manager (no systemd, no `systemctl --user`, or
no session and no linger) today's on-demand start stays: the hook that finds no agent starts `<binary> agent`.

Measured before building (study R-2026-12-18-03, evidence `activation-*`): Bun 1.4.4 serves only through `Bun.listen({ fd })` on an
inherited fd (`Bun.serve` ignores `fd`; `node:net`/`node:http` `listen({ fd })` report listening and never accept). Authentik's token
endpoint from the measuring host: p50 335 ms, p95 357 ms on a new connection (TLS 203 ms) for a refused token, so a refresh cannot sit
inside the 150 ms cold budget.

### C8. Agent listeners (item F1)

- The agent's one listener uses `Bun.listen`: the op socket `{ unix: <path> }` or `{ fd }`. No `node:net`/`node:http` server remains in the agent.
- Inherited fds. Linux: only when `LISTEN_PID` equals the agent's pid; `LISTEN_FDS` = n, fds 3..3+n-1, named by `LISTEN_FDNAMES`
  (`agent` = the op socket; set by `FileDescriptorName=` in the unit). The agent removes the `LISTEN_*`
  variables from its environment after reading them. macOS: `launch_activate_socket("Agent")` through `bun:ffi`
  (libSystem); names are the plist's `Sockets` keys. An inherited fd that is not a listening socket of the expected family and address
  (the expected path, owner us, mode 0600, directory 0700) is not served; the agent exits 1 with the reason.
- Activated, the agent neither takes the listen lock nor unlinks the socket path on exit (the service manager owns them).
- The relay's HTTP/1.1 parser and its guards (C2) are removed (ADR 0008).
- Idle exit as today. `stop` exits; under activation the next connection starts it again. `logout` forgets and stops.

### C9. Login when the OS starts the agent (item F1)

- The device logs in once (`harness-hooks login`, G12 device flow). Whenever the agent starts with a stored login it begins the
  refresh at once (keyring, else the 0600 file, as G12).
- A hook that arrives while that refresh runs waits for that same refresh (ADR 0008). The start window is `START_WINDOW_MS` = 1000 ms from the agent's process
  start, measured on the monotonic clock (`performance.now()`, so a wall-clock step cannot move it). A fail-open hook that arrives in the window and finds the refresh running waits until the window ends, but at least `LATER_HOOK_BUDGET_MS` (a hook just before the end is no worse off than one just after), and never more than half of
  the hook timeout, so the post and the answer still fit: the wait is `min(window end, timeout / 2)` (with `HOOK_SHIM_TIMEOUT_MS=1200`, 600 ms); one that arrives after the window, while the refresh still runs, waits at most `LATER_HOOK_BUDGET_MS` = 110 ms.
  When the wait ends first the hook gets the fallback answer (`{}`, reason `warming`, no notice) and the refresh goes on; later hooks use the token. A fail-closed hook
  (`failClosed`) waits for the token up to the hook timeout and is denied only if it is still missing. The chain allows the wait: the binary's deadline is
  `HOOK_SHIM_TIMEOUT_MS` (5000 ms) from its start and its direct call keeps `DIRECT_BUDGET_MS` (1500 ms) only when no agent answers; Claude's rendered `timeout` is 10 s and
  Codex's command hooks set none. No access token is written to disk.
- The wait is reported: the agent's reply to op `hook` carries `waited_ms` (C1): the time from the hook's arrival at the agent until it stopped waiting for the
  start-up refresh, absent when no refresh was running. The binary prints it on stderr only as the test seam of C1.
- No stored login, the refresh token refused (`invalid_grant`, expired, rotated away), or the keyring unreadable with no file: the
  agent cannot run a device flow (no terminal). It answers `not_logged_in` with `definitive`, writes `$XDG_STATE_HOME/harness-hooks/login-needed`
  (0600, one line: the reason and the time; removed by a successful login), and fails open. The next `SessionStart` (AOT) shows the
  notice once per session: run `harness-hooks login`; the binary adds it as `systemMessage` once per session. `status` prints
  the state.
- The unit sets no environment of its own: the user manager's environment carries `DBUS_SESSION_BUS_ADDRESS`, so the keyring is read
  as from a terminal when a Secret Service runs and is unlocked. A locked or missing keyring -> the file if one exists, else the
  login-needed state with reason `keyring_unavailable`.

### C10. Units and `install.sh` (item F2)

- Linux, when `systemctl --user show-environment` works: `$XDG_CONFIG_HOME/systemd/user/` gets `harness-hooks-agent.socket`
  (`ListenStream=%t/harness-hooks/agent.sock`, `SocketMode=0600`, `DirectoryMode=0700`, `FileDescriptorName=agent`),
  `Service=harness-hooks-agent.service`, `WantedBy=sockets.target`; and `harness-hooks-agent.service`
  (`ExecStart=<STATE>/current/bin/harness-hooks agent`, no `Restart=`, files 0600). Then `daemon-reload` and `enable --now` the sockets,
  after stopping an agent that was started on demand. No root.
- macOS: `~/Library/LaunchAgents/dev.harness-hooks.agent.plist` (`ProgramArguments` = binary + `agent`; `Sockets`: `Agent` =
  `SockPathName` + `SockPathMode` 384; no `RunAtLoad`, no `KeepAlive`),
  `launchctl bootout` then `bootstrap gui/<uid>`.
- Only on the binary path (the shim path keeps the on-demand start). `--refresh`, `--rollback` and a swap re-render the units; a
  change reloads and restarts the sockets and stops the service. `--check` reports the units and whether the sockets listen.
- New `--uninstall` (dry run without `--apply`): `harness-hooks logout`, stops and removes the units, removes the harness wiring that
  is exactly what install.sh wrote (others are left and printed), then `$STATE` and `client.env`.
- `status` prints `activation: systemd|launchd|on demand` and, without linger on Linux, says the agent runs only while the user has
  a session.

### C11. Owner decisions on the addendum (2026-12-18)

- No Mac to test on: macOS keeps the on-demand start. The launchd code (the plist renderer, `launch_activate_socket`) ships disabled
  behind one constant and is marked untested; nothing calls it.
- The server chooses the activation, as it chooses transports: the manifest gains `"activation": "systemd" | "none"` (JSON) and one
  line `activation systemd|none` (text). `systemd` only for a `linux-*` platform with a binary; `none` otherwise (darwin, no binary).
  install.sh installs units only for `systemd`, and only when `systemctl --user` works; a missing line means `none`.
- One fail-open hook after a reboot or 8 h idle is accepted (C9). No access token on disk.
- The relay parser and its tests are removed (ADR 0008).
- As built (item F1): a refused refresh keeps the G12 reason `refresh_failed` with `definitive` (C9 named `not_logged_in`); the notice
  and the login-needed state are the same. The agent bundle run by node (the shim path on a Node runtime) keeps a `node:net` listener
  (`listen-node.ts`) because node cannot take an inherited fd; the compiled binary and Bun use `Bun.listen` only. An inherited op-socket
  fd that fails validation makes the agent exit 1 with the reason on stderr (the service manager logs it; hooks fail open).

### C12. Review fix F1: `http` hooks need a listener that is ours: removed 2026-12-20 (ADR 0008)

The proof that the relay port is ours, the `relay-untrusted` and `relay-seen-none` states, the SessionStart port check, the `HOOK_RELAY_HTTP` and `HOOK_RELAY_UNIT` keys
and the `fail=closed` manifest query are gone with the `http` hooks. What stays of that round:

- The manifest query keeps `manager=systemd|none`: `install.sh` sends what it detected (`systemctl --user show-environment` answers, Linux), never a typed value; a missing
  value is `none`. `chooseActivation(platform, manager)` is `systemd` only for a `linux-*` platform with a binary and `manager=systemd`. `choose()` takes the platform and the
  versions only; the binary is chosen for every Claude and Codex event whether the client fails closed or not.
- One fail-closed rule everywhere (installer, binary, agent, shim): the client is closed when the process environment OR a safe `client.env` says exactly `closed`; any other
  value (`open`, junk, empty) means not closed for that source. The install writes a closed value it sees into `client.env`. The only way back is `install.sh --fail-open`,
  which writes `HOOK_SHIM_FAIL=open` and says so. An unsafe `client.env` still closes the install (with a warning) and is rewritten safe; the clients ignore an unsafe file until
  it is fixed. The OpenCode plugin follows the same union (closed when `HOOK_PLUGIN_FAIL`, `HOOK_SHIM_FAIL` or `client.env` says `closed`). A `client.env` that is not safe is read
  only for `HOOK_SHIM_FAIL=closed`: it can close a client, never open or redirect one. The bundle's `run-shim.sh` prints the harness's refusal (not `{}`) when it finds no runtime
  and the client is closed. A failure before the hook payload is read still refuses a closed client, by the event name of the command line.

### C13. Review fixes, other findings (2026-12-19)

- C1 addendum: op `hook` may carry `"failClosed":true` (the client's `HOOK_SHIM_FAIL=closed`). While the start-up
  refresh runs, such a hook waits for the token up to the hook timeout and is denied only if it is still missing; others get `{}` when their wait (C9) ends.
- The `stop` reply is `{"ok":true,"pid":<n>}`. Stopping waits for that process to exit (an agent that sends no pid is waited for by connecting). `install.sh` stops
  the service with `systemctl --user stop` when the units exist, and leaves the sockets.
- `hook` always exits 0 (a bad harness name prints the usage line and answers `{}`); stdin is read inside the deadline; the locks the process holds are removed when the
  deadline wins. The direct call does not follow redirects (a 3xx fails open).
- `install.sh`: a same-serial update replaces the files one by one by rename; a refresh whose manifest equals the installed one downloads nothing; a rollback to a
  bundle that runs on the shim is refused before the swap when no node or bun is on PATH; `<out>.new.<pid>` and `<out>.old.<pid>` of a render whose pid is gone are removed at the next render. The issuer charset has no `@`; the loopback test accepts only
  `http://127.0.0.1` or `http://localhost` with an optional `:<digits>` and a path.
- Not changed, open: F8 (an unsigned manifest), m9 (a binary replaced on disk after load). F7 (the relay key in Claude Code's plugin cache) is gone with the key.
- C9 as built, warming budgets: replaced by ADR 0008; see C9 for the start window (1000 ms from the process start, then 110 ms) and the reported `waited_ms`.

### C14. Refresh ahead and the start-up unit (R1, R2; design choices, 2026-12-19)

- R1: while the agent runs, a background timer renews the access token `AHEAD_MARGIN_S` (300 s) before it ends, minus up to 30 s of jitter. A hook that finds under 120 s left is
  served with the token that is still valid; the renewal goes on in the background (`ensure` waits only when no valid token is left). A failed try is repeated after 5 s, doubling to
  60 s, while the token is valid; after it ended the on-demand path of `ensure` applies as before. The timer is unref'd and cleared at stop, so it never keeps the process past
  the 8 h idle exit. No access token is written to disk.
- R2: a fourth unit, `<prefix>-warm.service` (`Type=oneshot`, `WantedBy=default.target`), runs `harness-hooks warm` when the user manager starts (boot with linger, or login).
  It is separate from the agent service on purpose: the agent service is started by every first connection and must always refresh, so it cannot also be the place that decides
  "only after a recent hook". `warm` reads `$XDG_STATE_HOME/harness-hooks/last-hook` (epoch seconds, 0600, written by the agent when it forwards a hook, at most once a minute);
  when that is within 7 days it sends one `status` request to the agent socket, which makes systemd start the agent and the agent refresh the login; otherwise it does nothing,
  so an unused login expires at the provider (the Authentik refresh token slides 30 days on each use). With no login the agent records `login-needed` once and `warm` stops it again;
  the sockets stay. `install.sh` writes, enables (not starts), disables and removes it with the other units.

## Shim files kept for first-release sessions

A client that still has `shim/run-shim.sh` installed adds `shim=keep` to its manifest query; the negotiated manifest then lists `shim/run-shim.sh` and `shim/hook-shim.mjs` whatever the chosen transports, and the client keeps `HOOK_RUNTIME` in `client.env` while it is executable. Sessions that started under the first release hold its hook commands (Claude's cached plugin copy, Codex's `hooks.json` read at start); they keep getting real answers, and a closed client keeps denying. Both stay until `install.sh --uninstall` (which removes the state directory and `client.env`); there is no timer.

## client.env trust (supervisor decision)

A `client.env` that passes the safety check (a regular file, not a link, owned by the user, not writable by group or others, in a directory that group and others cannot write; the install writes it with mode 600) is the user's own configuration and is trusted as written: a person who can write it can already run code as that user. A finding that needs a line in a safe file is a minor, unless our own installer adds or promotes the line. Lines copied by the released installer from a file that was unsafe at the time are dropped if they are in a non-exact form; a line in the exact form cannot be told apart from the user's own and is trusted as written (reworded after security review 8, supervisor decision).

How the two readers treat a line: the install drops, when it rewrites the file, every line whose key (the text before the first `=`, reduced to `[A-Za-z0-9_]`) is one it owns, so over-matching is safe there. It reads values exactly as `parseClientEnv` does: `trim()` of the line, the key and the value, which removes the ASCII blanks and, at both ends only, the Unicode blanks U+00A0, U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF (their UTF-8 byte strings in the shell); no punctuation is removed, so `HOOK_URL.=x` is not `HOOK_URL`. A line that only the wide rule takes for `HOOK_SHIM_FAIL` can set closed, never open (installer and `run-shim.sh`); when `tr` fails in `run-shim.sh` the file counts as closed.

