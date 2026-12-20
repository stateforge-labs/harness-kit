# G13: fast hooks: plan

Status: approved by the owner 2026-12-18; amended by the owner 2026-12-20 (no `http` hooks; the cold first hook may wait up to 1 s;
[ADR 0008](../../decisions/0008-every-claude-and-codex-hook-runs-the-prebuilt-program.md)). Decisions below; interfaces in `contract.md`.
Evidence: study R-2026-12-18-03, `docs/research/studies/2026-12-18-hook-client-latency/README.md` (step timing, the capability matrix F10,
captures from Claude Code 2.1.353 and Codex 0.177.4).

## Acceptance (owner)

A hook, end to end as the harness runs it: warm p50 <= 30 ms, warm p95 <= 50 ms, cold <= 150 ms. Phase 21 is not done until met.
Since 2026-12-20 the cold target is measured without the login wait (supervisor, within the owner's approval of the 1 s wait; ADR 0008).

Today (measured, loopback server, no TLS): Claude Code 61 / 70 ms, Codex 64 / 86 ms, plus 11-24 ms of TLS per hook to the gateway.
Target design (derived from measured parts, F10): AOT command ~16-21 / ~22 ms; cold ~65-80 ms before the login wait.

Cold start (owner, 2026-12-20): the first hook after a reboot or a long idle may wait up to 1 s for the agent's first refresh; after that
it stays fail-open (`{}`).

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
- no loopback HTTP listener (owner, 2026-12-20, ADR 0008): every Claude and Codex event reaches the agent through the AOT command and
  the 0600 unix socket.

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
| Claude Code (version in the matrix) | every eng event | AOT command (owner, 2026-12-20) |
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

### D5. Server

- No compiled server (owner decision 2026-12-18): the server's share is ~0.2 ms per request (study F7). Today's image stays; it gains
  the four client binaries (`bin/<platform>/harness-hooks.gz`).
- Add `Server-Timing` (`total`, `policy;desc=hit|miss`) to hook answers, so the gateway path can be measured per request.

## Tests (e2e only, through the real server)

- Matrix: every harness x version x platform combination gets the expected manifest (transport per event, files, sha256).
- AOT binary (linux x64 in CI): hook through the agent; agent down -> started; agent cannot start -> direct call; server down -> `{}`;
  timeout -> `{}`; claims headers sent; no token in argv/env of the hook process.
- No listener on a TCP port; the rendered Claude hooks file has only `command` hooks.
- The latency targets as tests (supervisor, 2026-12-20): warm p50 <= 30 ms and p95 <= 50 ms per hook for Claude and Codex; the cold
  first hook takes <= 150 ms outside the login wait, waits for the login no longer than 1 s and then answers `{}`; the output gives
  the cold time with and without the wait. The study's capture scripts give the before/after numbers in
  the MR.

## Delivery

One harness-kit MR (parallel agents by area: login agent and its `hook` op; AOT binary + CI matrix build; manifest negotiation +
install.sh; Server-Timing), two Sonnet reviews, before/after numbers in the MR. A k3s MR only to pin the new image.

### Rollout notes

- Each device needs one run of the G13 `install.sh` (supervisor, 2026-12-20). The released client's own daily refresh
  (G12 code) lands the new bundle but keeps the shim hooks at `$STATE/current/claude-marketplace`, and it does not switch
  Claude or Codex to the prebuilt command. The G13 script does that, and it also writes the rendered hooks to the old
  registered path that Claude Code still loads for one more session start. Until that run, hooks work on the shim path
  (about 70-85 ms p50, a deny when the client is closed). The next daily refresh runs the G13 script by itself; to switch at once, run
  `sh "${XDG_DATA_HOME:-$HOME/.local/share}/harness-hooks/current/install.sh" --refresh --apply` once after the first refresh.
- Open Claude and Codex sessions keep their cached commands until they restart.

## Owner decisions (2026-12-18)

1. Codex: the AOT command for every event.
2. OpenCode: the in-process plugin, unchanged.
3. The client binaries live in the hooks-server image; the install endpoint serves only the client's platform, with sha256 and size.
4. Server AOT: skipped; keep today's server; keep the `Server-Timing` header.

## Owner decisions (2026-12-20, relayed by the supervisor; ADR 0008)

5. Claude's hooks drop HTTP: the prebuilt program handles every Claude event, as for Codex.
6. The first hook after a long idle may wait up to 1 second for the login; after that it stays fail-open as agreed.
