# G13: fast hooks: plan

Status: proposed, waiting for the owner's answer before any build.
Evidence: study R-2026-12-18-03, `docs/research/studies/2026-12-18-hook-client-latency/README.md` (step timing, the capability matrix F10,
captures from Claude Code 2.1.353 and Codex 0.177.4).

## Acceptance (owner)

A hook, end to end as the harness runs it: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms. Phase 21 is not done until met.

Today (measured, loopback server, no TLS): Claude Code 61 / 70 ms, Codex 64 / 86 ms, plus 11-24 ms of TLS per hook to the gateway.
Target design (derived from measured parts, F10): Claude Code http ~5 / ~12 ms; AOT command ~16-21 / ~22 ms; cold ~65-80 ms.

## Owner constraints, as rules of this plan

1. The server serves each client what it needs: harness, harness version, OS and arch are detected by `install.sh` / the bootstrap
   (never typed) and sent to the install endpoint, which picks a transport per event from one capability matrix in harness-kit.
2. Harness facts live only in that matrix; each row carries its doc source, the version it was checked against, how the fresh token
   gets in, its failure behaviour and its measured latency (study reference).
3. Clients never compile, build or install a toolchain. harness-kit CI builds every binary for every platform and publishes them; the
   install endpoint serves the prebuilt one for the client's platform with its sha256 and size; the client downloads, verifies and runs.
   No Bun, Node or compiler on the client for the binary path.
4. Same security rules: the token goes only to an https or loopback URL, is held by the agent (memory, keyring or the 0600 file as in
   G12), never in argv or the environment of a hook, never on disk elsewhere. Fail-open: `{}` on any error within a hard timeout.
5. The old shim stays as the fallback for unknown platforms and for harness versions not in the matrix.

## Design

### D1. The agent is the hook relay

`harness-hooks agent` (G12) gains:

- one kept-alive connection to `HOOK_URL` (https, or http on loopback), reused for every hook; it adds `Authorization` with its fresh
  token and the client headers, and retries once on a dropped idle connection;
- op `hook` on the unix socket: `{op:"hook", harness, body, claims}` -> `{status, body}`; `claims` are the env claim headers the AOT
  client read from its own environment (`ENG_PROJECT`, `ENG_AGENT_ROLE` -> `x-hook-project`, `x-hook-role`);
- a loopback HTTP listener for Claude Code http hooks: `POST /hook/<harness>` on `127.0.0.1:<port>`.

Loopback listener guards (any local user can open a loopback port; the unix socket is 0600 in a 0700 dir):

- a per-user key, 32 random bytes made by `install.sh`, stored 0600 in the state dir, required in `x-harness-hooks-key` (constant-time
  compare); Claude Code sends it from the hook's `headers` (verified live: Claude Code fills `$VAR` from the settings `env` block and
  from its environment; the installer renders the literal value into the plugin's hooks file, 0600, the way it already renders
  `@STATE@`);
- `Host` must be `127.0.0.1:<port>`; any `Origin` header or `OPTIONS` request is refused (no CORS, so a web page cannot call it);
- on Linux, the peer's uid is checked once per connection from `/proc/net/tcp{,6}` (Claude Code keeps one connection per session,
  verified); macOS relies on the key;
- the port is picked by `install.sh` from a per-user range, written to `client.env` and into the hooks file; if it is taken, the agent
  reports it in `harness-hooks status` and the `SessionStart` command shows one notice.

Claude Code sends the env claims itself: the http hook's `headers` map `x-hook-project: $ENG_PROJECT` and `x-hook-role: $ENG_AGENT_ROLE`
with `allowedEnvVars`; an empty value is treated as absent.

### D2. The AOT client: `harness-hooks` as one binary per platform

- One multi-call executable: `harness-hooks hook <harness>` (the hook path), plus the G12 commands (`agent`, `login`, `logout`,
  `status`). One download covers the agent too (agent start 21 ms compiled vs 53 ms with bun, F6).
- Hook path imports only Bun-native I/O (`Bun.stdin.text()`, `Bun.write(Bun.stdout)`, `Bun.connect({unix})`); the rest of the program
  is loaded with `import()` only when another command runs. Measured 9.5 ms warm / 33 ms cold for this shape (F3).
- Agent down: the hook starts it (detached, under the G12 start lock) and waits within the hook's deadline; if it cannot start, the
  same binary runs a one-shot direct call (reads the stored login, refreshes, posts once) so a hook never waits on a dead agent; any
  error gives `{}` (fail-open) and the G12 once-per-session notice.
- Build: `bun build --compile --bytecode --format esm --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig` with the pinned
  Bun (CI image `oven/bun:1.4.4`), targets `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-arm64`, `bun-darwin-x64`. Source: the pinned
  version's `bun build --help` (study `evidence/bun-compile-flags.md`).
- macOS: the darwin binaries are ad-hoc signed in CI if the cross-compiled file is unsigned (to check on a Mac before release).

### D3. Transport per harness and event (from the matrix, F10)

| Harness | Events | Transport |
| --- | --- | --- |
| Claude Code (version in the matrix) | SubagentStart, PreToolUse, PostToolUse, SubagentStop | http -> agent loopback, `timeout: 5`, fail-open |
| Claude Code | SessionStart | AOT command (starts the agent) |
| Codex (version in the matrix) | every eng event | AOT command |
| OpenCode | its plugin hooks | in-process plugin, unchanged (0.9 ms in process) |
| unknown platform, or a version older than the matrix row | every event | today's shim |

### D4. Install negotiation

- `install.sh` and the bootstrap detect `uname -s`/`uname -m` and the installed harnesses' versions (`claude --version`,
  `codex --version`, `opencode --version`) and send them to `GET /install/manifest?os=&arch=&claude=&codex=&opencode=`.
- The server answers a manifest: per harness, per event the chosen transport and the reason (matrix row id, source, checked version),
  and the files for that platform only, each with sha256 and size. The binary is served gzip-compressed and checked after unpacking.
- `install.sh --refresh` sends the current versions; a changed harness version or a new matrix gives a new manifest and only the
  changed files are fetched.
- The matrix is a typed module in `packages/hooks` (one row per harness x event x transport, with source URL, access date, checked
  version, token path, failure behaviour, study reference); docs render from it.

### D5. Server AOT

- Build a compiled hooks-server and a glibc distroless image beside today's image (cold start 123 -> 38 ms; per request ~0.2 ms either
  way, F7).
- External `HOOK_MIDDLEWARE` modules that import `@stateforge-labs/harness-hooks` do not load in the compiled server: document it;
  phase 21 does not use it.
- Add `Server-Timing` (`total`, `policy;desc=hit|miss`) to hook answers, so the gateway path can be measured per request.
- Do not switch phase 21 to the compiled image until the memory growth (217-308 MB after load vs 60 MB) is explained.

## Tests (e2e only, through the real server)

- Matrix: every harness x version x platform combination gets the expected manifest (transport per event, files, sha256).
- AOT binary (linux x64 in CI): hook through the agent; agent down -> started; agent cannot start -> direct call; server down -> `{}`;
  timeout -> `{}`; claims headers sent; no token in argv/env of the hook process.
- Loopback listener: no key, wrong key, `Origin` present, wrong `Host`, `OPTIONS` -> refused; right key -> forwarded; on Linux a
  connection from another uid is refused (test with a second user where the CI image allows it, else a seam).
- Claude Code http hook shape: the rendered hooks file (`type: "http"`, timeout, headers, allowedEnvVars, key) is checked against the
  matrix; a real Claude Code capture runs on demand (study script), not in CI.
- Latency guard in CI with wide ceilings (catches a regression such as a `process.stdout` import on the hook path), and the study's
  capture scripts for the before/after numbers in the MR.

## Delivery

One harness-kit MR (parallel agents by area: agent relay + loopback; AOT binary + CI matrix build; manifest negotiation + install.sh;
server AOT + Server-Timing), two Sonnet reviews, before/after numbers in the MR. A k3s MR only to pin the new image.

## Decisions for the owner

1. Codex: the AOT command for every event (recommended; meets the target with margin), or `mcp_tool` through the agent later for ~10 ms
   less per hook (costs: `SessionStart` stays a command, no env claims, a field list per event and version, the hook tool visible to
   the model).
2. OpenCode: keep the in-process plugin with its own connection (recommended, measured 0.9 ms), not through the agent.
3. Where the four client binaries live (~42-53 MB gzip each): inside the hooks-server image (simple, +~190 MB compressed) or in a
   registry the server streams from.
4. Server AOT: build now, deploy after the memory question (recommended), or deploy now.
