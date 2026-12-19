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
bundle without a binary for the asked platform answers `platform none`. The old `GET /install/manifest.json` stays as it is (G11
clients).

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
export function choose(input: { platform: string | null; versions: Partial<Record<"claude" | "codex" | "opencode", string>> }):
  Record<string, { version: string; events: Record<string, { transport: Transport; row: string; reason: string }> }>;
```

Rows are in order of preference; the first row whose harness, event and `minVersion` match and whose transport is possible wins
(`http` and `aot` need a platform binary; `shim` is always possible; `plugin` is OpenCode only). Rows for the eng event set (study
F10): Claude `SubagentStart|PreToolUse|PostToolUse|SubagentStop` -> `http`, Claude `SessionStart` -> `aot`, Codex all eng events ->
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
- Port: `HOOK_RELAY_PORT` kept if set; else the first free port from `41000 + (uid % 2000) * 8` upward, checked with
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
