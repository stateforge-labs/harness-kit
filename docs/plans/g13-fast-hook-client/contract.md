# G13 interface contract: fast hooks (agent relay, AOT binary, install negotiation)

Owner decisions (2026-12-18): build the plan (`plan.md`) as one MR; Codex uses the AOT command for every event; OpenCode keeps its
in-process plugin unchanged; the client binaries live in the hooks-server image and only the client's platform is served; no server
AOT (keep today's server, add `Server-Timing`). Acceptance: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms, measured on the built
artifacts as the harness runs the hook. Evidence: study `docs/research/studies/2026-12-18-hook-client-latency/`.

This file fixes the names more than one work item uses. Do not change one without telling the orchestrator.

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
| Relay key file | `$XDG_CONFIG_HOME/harness-hooks/relay.key` (default `~/.config/...`), mode 0600, 64 lowercase hex chars + `\n` |
| `client.env` new keys | `HOOK_RELAY_PORT` (1024-65535), `HOOK_BIN` (absolute path of the installed binary, binary path only) |
| Env (test seam, only with `HOOK_TEST_SEAMS=1`) | `HOOK_RELAY_KEY_FILE` (other key path), `HOOK_RELAY_PEER_CHECK=off` |
| Loopback header | `x-harness-hooks-key` |
| Claim headers | as today: `HOOK_SHIM_ENV_HEADERS` (`ENG_PROJECT=project,ENG_AGENT_ROLE=role`) -> `x-hook-project`, `x-hook-role` |
| Transports | `http` (Claude Code http hook -> agent loopback), `aot` (the binary as a command), `plugin` (OpenCode in-process), `shim` (today's chain) |

## C1. Agent socket op `hook` (item A implements, item B calls)

Request, one line of JSON on the 0600 socket:
`{"op":"hook","harness":"claude"|"codex","body":"<the hook payload, a JSON text>","headers":{"x-hook-project":"...","x-hook-role":"..."}}`

- `harness` matches `^[a-z0-9-]{1,32}$`; `body` is a string of at most 8 MiB; `headers` only names `^x-hook-[a-z0-9-]{1,40}$` with values
  that pass the shim's `SHIM_ENV_VALUE_PATTERN`; anything else in `headers` is dropped. The request line limit for op `hook` is 8 MiB
  (the other ops keep 64 KiB).
- Answers (one line): `{"ok":true,"status":<upstream status>,"body":"<upstream body text>"}`, or
  `{"ok":false,"reason":"not_logged_in"|"refresh_failed"|"insecure_url"|"upstream_unreachable"|"timeout"|"bad_request","definitive"?:true}`.
- The agent posts `POST <HOOK_URL>/hook/<harness>` on one kept-alive connection (Bun `fetch`, keepalive), with `content-type`,
  `authorization: Bearer <fresh token>`, `x-hook-client: harness-hooks/<version>` and the claim headers. On 401/403 it drops its access
  token (as op `forget`) and answers the status. It never sends the token to a URL that is not https or loopback (`insecure_url`).
- A hook resets the agent's idle timer.

## C2. Agent loopback listener (item A)

- Listens on `127.0.0.1:<HOOK_RELAY_PORT>` only when that key is set and the key file is a regular 0600 file of this user; otherwise
  it does not listen and `harness-hooks status` says why. A port in use: no listener, status says `relay port <n> in use`.
- `POST /hook/<harness>` only. Refused with 403 and no body unless all hold: header `x-harness-hooks-key` equals the key (constant-time);
  `Host` is exactly `127.0.0.1:<port>`; no `Origin` header. Any other method (`OPTIONS` included) or path: 405/404, no CORS headers.
- Linux: once per TCP connection, the peer's uid is read from `/proc/net/tcp` and `/proc/net/tcp6` (the row whose local address is the
  peer's address and port); a uid other than the agent's closes the connection. Other OSes rely on the key.
- Body limit 8 MiB. Claim headers `x-hook-*` from the request (Claude Code fills them from `$ENG_PROJECT`/`$ENG_AGENT_ROLE`); an empty
  value is dropped.
- Answer: the upstream body with 200 when the upstream answered 200; on any failure 200 with the same fallback the shim gives
  (`{}`, or fail-closed when configured), plus the once-per-session notice as `systemMessage` for Claude (G12 notice rules, the
  session from the payload's `session_id`). Never a non-2xx for an upstream problem (Claude Code would log a hook error).

## C3. The binary (item B)

One executable, `harness-hooks`, commands:

| Command | What |
| --- | --- |
| `hook <harness> [<Event>]` | stdin payload -> stdout answer, exit 0 always. Socket op `hook` with the claim headers from its environment and `client.env`. Agent down: start `<self> agent` detached under the G12 start lock and retry until the deadline minus the direct budget; no agent by then: one direct call in process (load the stored login, refresh, post) within the deadline; else the fallback. |
| `agent`, `login`, `logout`, `status` | the G12 commands, same flags and behaviour (`status` adds the relay line) |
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
export type Transport = "http" | "aot" | "plugin" | "shim";
export interface CapabilityRow {
  id: string; harness: "claude" | "codex" | "opencode"; events: readonly string[]; transport: Transport;
  minVersion: string; checkedVersion: string;
  source: { url: string; accessed: string }; token: string; failure: string;
  latency: { p50Ms: number; p95Ms: number; kind: "measured" | "derived"; study: string };
}
export const MATRIX: readonly CapabilityRow[];
export function choose(input: { platform: string | null; activation: "systemd" | "none"; versions: Partial<Record<"claude" | "codex" | "opencode", string>> }):
  Record<string, { version: string; events: Record<string, { transport: Transport; row: string; reason: string }> }>;
```

Rows are in order of preference; the first row whose harness, event and `minVersion` match and whose transport is possible wins
(`http` and `aot` need a platform binary; `shim` is always possible; `plugin` is OpenCode only). Rows for the eng event set (study
F10): Claude `SubagentStart|PreToolUse|PostToolUse|SubagentStop` -> `http` (only with activation `systemd`), then `claude-tools-aot` (the binary in exec form, as SessionStart; latency derived from the Codex aot numbers), Claude `SessionStart` -> `aot`, Codex all eng events ->
`aot`, OpenCode -> `plugin`, and `shim` rows for every harness and event as the last resort. `minVersion` = the checked version until
an older one is checked.

## C6. What install.sh renders (item D)

- Claude: a per-user marketplace at `$STATE/rendered/claude-marketplace/` (dir 0700, files 0600), rebuilt on install and refresh, not
  inside `versions/` (it holds the key, so it is not a bundle file). `hooks.json` per chosen transport:
  - `http`: `{"type":"http","url":"http://127.0.0.1:<port>/hook/claude","timeout":5,"headers":{"x-harness-hooks-key":"<key>",
    "x-hook-project":"$ENG_PROJECT","x-hook-role":"$ENG_AGENT_ROLE"},"allowedEnvVars":["ENG_PROJECT","ENG_AGENT_ROLE"]}` (the claim
    names come from `HOOK_SHIM_ENV_HEADERS`);
  - `aot`: `{"type":"command","command":"<STATE>/current/bin/harness-hooks hook claude <Event>","timeout":10}`;
  - `shim`: today's handler. The plugin version is `<bundle version>-<first 12 hex of the sha256 of hooks.json>` so Claude Code reloads
    it when it changes. Matchers as in `ENG_HOOKS`.
- Codex: `$CODEX_HOME/hooks.json` with `aot` -> `"<STATE>/current/bin/harness-hooks hook codex <Event>"`, `shim` -> today's command.
- OpenCode: unchanged.
- Key: made once with the binary's `install-helper relay-key` (or `/dev/urandom` + `od` when no binary) if missing; never printed.
- Port: `HOOK_RELAY_PORT` kept if set; else the first free port from `20000 + (uid % 1000) * 8` (at most 8 tries, every port below 28000, under the Linux ephemeral range), checked with
  `install-helper free-port` (binary path only).
- Records `$STATE/negotiated` (the query string sent). `--refresh` detects versions again; a changed query or a new serial applies.
- After a swap the agent is stopped (as today), so the next hook starts the new binary's agent. The shim and the OpenCode plugin start
  the agent by running `bin/harness-hooks agent` directly when that file is the compiled binary (ELF or Mach-O magic), else with `sh`.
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
| A | agent relay: op `hook`, kept-alive upstream, loopback listener and guards, `status` relay line | `g13/relay` |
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

- Both listeners use `Bun.listen`: the op socket `{ unix: <path> }` or `{ fd }`; the relay `{ hostname: "127.0.0.1", port }` or `{ fd }`.
  No `node:net`/`node:http` server remains in the agent.
- Inherited fds. Linux: only when `LISTEN_PID` equals the agent's pid; `LISTEN_FDS` = n, fds 3..3+n-1, named by `LISTEN_FDNAMES`
  (`agent` = the op socket, `relay` = the loopback relay; set by `FileDescriptorName=` in the units). The agent removes the `LISTEN_*`
  variables from its environment after reading them. macOS: `launch_activate_socket("Agent")` and `("Relay")` through `bun:ffi`
  (libSystem); names are the plist's `Sockets` keys. An inherited fd that is not a listening socket of the expected family and address
  (unix: the expected path, owner us, mode 0600, directory 0700; relay: `127.0.0.1:<HOOK_RELAY_PORT>`) is not served and `status` says why.
- Activated, the agent neither takes the listen lock nor unlinks the socket path on exit (the service manager owns them).
- Relay HTTP/1.1 parser (the only HTTP the agent speaks): request line `POST /hook/<harness> HTTP/1.1` (HTTP/1.0 and others: 505);
  header block <= 16 KiB (else 431); `content-length` required, <= 8 MiB (none: 411; larger: 413); `transfer-encoding`: 501. Any other
  method 405, other path 404, with no CORS headers. Keep-alive: answers carry `content-length`; `connection: close` from the client
  closes after the answer; one request at a time per connection; 60 s idle connection timeout; a malformed request gets 400 and close.
  The C2 guards stay: key (constant-time), exact `Host`, no `Origin`, Linux peer uid once per connection (from the socket's local and
  remote ports).
- Idle exit as today. `stop` exits; under activation the next connection starts it again. `logout` forgets and stops.

### C9. Login when the OS starts the agent (item F1)

- The device logs in once (`harness-hooks login`, G12 device flow). Whenever the agent starts with a stored login it begins the
  refresh at once (keyring, else the 0600 file, as G12).
- A hook that arrives while that refresh runs waits for that same refresh within its own budget (`FIRST_HOOK_BUDGET_MS` 110 from the agent process start for the hook that
  activated the agent, `LATER_HOOK_BUDGET_MS` 110 from its own arrival for the others; derivation in the C9 note under C13); when the budget ends first it gets the fallback
  answer (`{}`, reason `warming`, no notice) and the refresh goes on; later hooks use the token.
- No stored login, the refresh token refused (`invalid_grant`, expired, rotated away), or the keyring unreadable with no file: the
  agent cannot run a device flow (no terminal). It answers `not_logged_in` with `definitive`, writes `$XDG_STATE_HOME/harness-hooks/login-needed`
  (0600, one line: the reason and the time; removed by a successful login), and fails open. The next `SessionStart` (AOT) shows the
  notice once per session: run `harness-hooks login`; the relay adds it as `systemMessage` once per session (C2). `status` prints
  the state.
- The unit sets no environment of its own: the user manager's environment carries `DBUS_SESSION_BUS_ADDRESS`, so the keyring is read
  as from a terminal when a Secret Service runs and is unlocked. A locked or missing keyring -> the file if one exists, else the
  login-needed state with reason `keyring_unavailable`.

### C10. Units and `install.sh` (item F2)

- Linux, when `systemctl --user show-environment` works: `$XDG_CONFIG_HOME/systemd/user/` gets `harness-hooks-agent.socket`
  (`ListenStream=%t/harness-hooks/agent.sock`, `SocketMode=0600`, `DirectoryMode=0700`, `FileDescriptorName=agent`),
  `harness-hooks-relay.socket` (only with a relay port: `ListenStream=127.0.0.1:<port>`, `FileDescriptorName=relay`,
  `BindIPv6Only=` not used), both `Service=harness-hooks-agent.service`, `WantedBy=sockets.target`; and `harness-hooks-agent.service`
  (`ExecStart=<STATE>/current/bin/harness-hooks agent`, no `Restart=`, files 0600). Then `daemon-reload` and `enable --now` the sockets,
  after stopping an agent that was started on demand. No root.
- macOS: `~/Library/LaunchAgents/dev.harness-hooks.agent.plist` (`ProgramArguments` = binary + `agent`; `Sockets`: `Agent` =
  `SockPathName` + `SockPathMode` 384, `Relay` = `SockNodeName` 127.0.0.1 + `SockServiceName` <port>; no `RunAtLoad`, no `KeepAlive`),
  `launchctl bootout` then `bootstrap gui/<uid>`.
- Only on the binary path (the shim path keeps the on-demand start). `--refresh`, `--rollback` and a swap re-render the units; a
  change reloads and restarts the sockets and stops the service. `--check` reports the units and whether the sockets listen.
- New `--uninstall` (dry run without `--apply`): `harness-hooks logout`, stops and removes the units, removes the harness wiring that
  is exactly what install.sh wrote (others are left and printed), then `$STATE`, `client.env` and `relay.key`.
- `status` prints `activation: systemd|launchd|on demand` and, without linger on Linux, says the agent runs only while the user has
  a session.

### C11. Owner decisions on the addendum (2026-12-18)

- No Mac to test on: macOS keeps the on-demand start. The launchd code (the plist renderer, `launch_activate_socket`) ships disabled
  behind one constant and is marked untested; nothing calls it.
- The server chooses the activation, as it chooses transports: the manifest gains `"activation": "systemd" | "none"` (JSON) and one
  line `activation systemd|none` (text). `systemd` only for a `linux-*` platform with a binary; `none` otherwise (darwin, no binary).
  install.sh installs units only for `systemd`, and only when `systemctl --user` works; a missing line means `none`.
- One fail-open hook after a reboot or 8 h idle is accepted (C9). No access token on disk.
- The relay parser has a header deadline (10 s for the whole header block, then close) against slow clients, and the MR carries limit
  and fuzz tests: oversized header and body, `transfer-encoding`, pipelining and byte-by-byte splits, bad `content-length` (negative,
  non-numeric, two values, `+`, huge, whitespace), the slow-header timeout, and a seeded random fuzz run that must never crash or hang
  the agent and leaves valid requests working.
- As built (item F1): a refused refresh keeps the G12 reason `refresh_failed` with `definitive` (C9 named `not_logged_in`); the notice
  and the login-needed state are the same. The agent bundle run by node (the shim path on a Node runtime) keeps a `node:net` listener
  (`listen-node.ts`) because node cannot take an inherited fd; the compiled binary and Bun use `Bun.listen` only. An inherited op-socket
  fd that fails validation makes the agent exit 1 with the reason on stderr (the service manager logs it; hooks fail open).

### C12. Review fix F1: `http` hooks need a listener that is ours (2026-12-19)

- The text and JSON manifest query gain `manager=systemd|none`. `install.sh` sends what it detected (`systemctl --user show-environment` answers, Linux),
  never a typed value; a missing value is `none`. `chooseActivation(platform, manager)` is `systemd` only for a `linux-*` platform with a binary and
  `manager=systemd`. `choose()` takes the activation; the `claude-tools-http` row fits only then; `claude-tools-aot` follows it.
- `install.sh` decides `HTTP_OK` after the units are in place and BEFORE any hook file is rendered, wired or passed to `claude plugin update` (install, refresh and
  rollback alike). Proof means: the relay socket unit file is installed, `systemctl --user is-active` says active, and `install-helper port-owner` prints exactly
  `self` (the owner uid of the port in `/proc/net/tcp(6)` is this user). `none`, `other`, an empty answer or an unreadable table are no proof. Without proof
  the render turns every `http` choice into the binary, whatever the server answered (the query is the client's own word, so the server cannot enforce it), and
  prints why. A port that another process holds at `enable` time leaves out the relay socket only: the agent units stay (the cold start does not need the port).
- A client that fails closed (`HOOK_SHIM_FAIL=closed` in the environment or `client.env`, which now carries that key) sends `fail=closed`. One rule everywhere (installer, binary, agent, shim): the client is closed when the process environment OR a safe `client.env` says exactly `closed`; any other value (`open`, junk, empty) means not closed for that source, so a transient environment value never opens a client whose file says closed. The install writes a closed value it sees into `client.env`. The only way back is `install.sh --fail-open`, which writes `HOOK_SHIM_FAIL=open` and says so. An unsafe `client.env` (a link, open to others) still closes the install (with a warning) and is rewritten safe; the clients ignore an unsafe file until it is fixed. The OpenCode plugin follows the same union for its fail mode (supervisor decision): closed when `HOOK_PLUGIN_FAIL`, `HOOK_SHIM_FAIL` in the environment, or `client.env` says `closed`; its direct in-process transport and its open default are unchanged. A `client.env` that is not safe (a regular file of this user that others can write) is read only for `HOOK_SHIM_FAIL=closed`: it can close a client, never open or redirect one. The installer reads `client.env` as the clients do (blanks, CR and indent trimmed, the last line wins) and makes a file of ours that others can write private even when its content is right. The bundle's `run-shim.sh` prints the harness's refusal (not `{}`) when it finds no runtime and the client is closed. A failure before the hook payload is read (reading the agent settings) still refuses a closed client, by the event name of the command line; the server then chooses no
  `http` row (reason in the manifest), and the client demotes by itself too. Claude Code treats a refused connection or a 403 from an `http` hook as non-blocking, so
  enforcement would be lost; `onFailure: block` is not used (it needs Claude Code 2.1.295 or newer, G11 plan). A fail-closed install has the binary for every event.
  The relay key of an old session is not accepted after a rotation.
- `client.env` gains `HOOK_RELAY_HTTP=1` and `HOOK_RELAY_UNIT=<prefix>-relay.socket` when a Claude event uses `http`. At every Claude `SessionStart` the binary
  reads the TCP tables (started with the hook, awaited after it):
  - `self`: nothing; an earlier `nobody` sighting is forgotten.
  - `other` (a foreign uid): one notice per session, which says to restart the open Claude sessions (they still hold the old key); the relay key is replaced; the state
    `relay-untrusted` (0600, `other <epoch s>`) is written; the refresh is made due and renders the binary for the tool events.
  - `none` (no listener): the first sighting only writes `relay-seen-none` (the time) and starts `systemctl --user start <prefix>-relay.socket` once, detached, outside the hook's
    time: a unit that was only restarting heals itself. No key is replaced and no notice shows. A later sighting at least 10 minutes after the first, or the next
    refresh's proof, that still finds no listener writes the state `none-persistent` and shows a notice.
- The state is never a reason to drop the units: it stops only the `http` hooks (the proof at the refresh decides). A good proof removes it, `--uninstall` removes it and the
  sighting, and a state older than 24 h expires and is proved again.
- Open between a `none` sighting and the switch: the port has no listener while an `http` hook with the key is still registered, so another user can bind it and receive
  the key and the payloads of that session until the later sighting or the refresh switches to the binary (at least 10 minutes, or the next refresh).
- Open gap: while the socket unit is down and a Claude session of the same user still posts to the port, another user can bind it until the next `SessionStart`.
  A listener of the same uid is not detected. The relay key file is replaced by a rename, so the agent that reads it at start sees the new key at its next start.

### C13. Review fixes, other findings (2026-12-19)

- C1 addendum: op `hook` may carry `"failClosed":true` (the client's `HOOK_SHIM_FAIL=closed`; the relay sets it from the agent's own setting). While the start-up
  refresh runs, such a hook waits for the token up to the hook timeout and is denied only if it is still missing; others get `{}` when their own warming budget (C9) ends.
- The `stop` reply is `{"ok":true,"pid":<n>}`. Stopping waits for that process to exit (an agent that sends no pid is waited for by connecting). `install.sh` stops
  the service with `systemctl --user stop` when the units exist, and leaves the sockets.
- Relay: at most 32 open connections; one read of `/proc/net/tcp(6)` is shared for 5 ms (a miss in a shared read is read again once); the body has 30 s from the
  end of its head; the chunks of a body are joined once. Shutdown stops accepting, waits up to 2 s for requests in flight, then closes.
- `hook` always exits 0 (a bad harness name prints the usage line and answers `{}`); stdin is read inside the deadline; the locks the process holds are removed when the
  deadline wins. The direct call does not follow redirects (a 3xx fails open).
- `install.sh`: a same-serial update replaces the files one by one by rename; a refresh whose manifest equals the installed one downloads nothing; a rollback to a
  bundle that runs on the shim is refused before the swap when no node or bun is on PATH; the relay key is made by temp file and `link`, an empty key file is made again;
  `<out>.new.<pid>` and `<out>.old.<pid>` of a render whose pid is gone are removed at the next render. The issuer charset has no `@`; the loopback test accepts only
  `http://127.0.0.1` or `http://localhost` with an optional `:<digits>` and a path.
- Not changed, open: F7 (the relay key copied into Claude Code's plugin cache), F8 (an unsigned manifest), m9 (a binary replaced on disk after load).
- C9 as built, warming budgets (a design choice, not an owner decision; replaces the fixed 30 ms of the first W1 fix). Every hook that arrives while the start-up refresh
  runs waits for that same refresh, within its own budget; fail-open answers `{}` only when that budget ends first. Fail closed is unchanged (wait up to the hook timeout, then
  deny). The refresh starts first in an activated agent, before the sockets are checked. Derivation, with the 150 ms cold target as the end-to-end limit as the harness sees it:
  - `FIRST_HOOK_BUDGET_MS = 110`, counted from the agent process start (`performance.timeOrigin`), for the hook that activated the agent and any hook that arrives before that
    budget has run out (it was queued in the socket while the agent booted). It began before the agent existed. End to end: this budget 110 + the rest 16 (binary start 14, activation lead and
    answer; measured: 101 ms end to end for a budget of 85) = about 126 ms for a command hook; an `http` hook has about 5 ms instead of 14.
  - `LATER_HOOK_BUDGET_MS = 110`, counted from the hook's own arrival, for a hook that arrives later. End to end: binary start 14 + 110 + answer 4 = about 128 ms.
  Measured end-to-end numbers per token endpoint delay are in the report of the fix round (warming table), not here.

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

