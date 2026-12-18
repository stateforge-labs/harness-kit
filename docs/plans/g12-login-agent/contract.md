# G12 interface contract: one Authentik login, a local token agent

Owner decision (2026-12-18, option A). The person logs in with Authentik once; then the hooks of Claude Code, Codex and
OpenCode work. No header helper, no identity in `client.env`, no token or secret written by hand. This file fixes the
names more than one G12 item uses. Do not change one without telling the orchestrator.

Evidence: read-only verification of Authentik 2026.11.0 and the gateway (see the MR description). Facts used here:

- The existing provider `mcp-gateway` (public, PKCE S256) issues tokens the gateway accepts (issuer
  `https://<authentik>/application/o/mcp-gateway/`, audience `mcp-gateway`). G12 reuses it: no new provider, no gateway
  change.
- Discovery (`<issuer>.well-known/openid-configuration`) lists `device_authorization_endpoint`, `token_endpoint` and the
  `device_code`, `authorization_code` and `refresh_token` grants. Access tokens live 1 h, refresh tokens 30 d; the
  refresh token may rotate, so every refresh stores the refresh token it gets back.
- Redirect URIs allowed for `mcp-gateway`: `^http://(localhost|127\.0\.0\.1):[0-9]+/callback$`.

## Rules

- Authentik is the only authentication. The access token goes to the gateway as `authorization: Bearer <token>`, never
  anywhere else, never to disk, never to a log, never printed. The refresh token is never printed, never in `client.env`.
- Fail open: a hook never blocks or fails because of the login. No agent or no token: the hook answers as its fallback
  (`{}` or the harness's fail-open answer) and shows one notice per session: `harness-hooks: not logged in; run
  'harness-hooks login'`.
- Tests are end to end through the real server (`packages/hooks-server/test/e2e/harness.ts`) and a fake Authentik
  (`packages/hooks-server/test/e2e/fake-authentik.ts`: discovery, device authorization, token endpoint with the
  device_code, authorization_code + PKCE and refresh_token grants, an authorize endpoint that redirects at once, JWTs
  signed with a test key). No unit tests.

## Settings (`client.env` keys, environment wins)

| Key | Meaning | Default |
| --- | --- | --- |
| `HOOK_URL` | gateway hooks base, as in G11 | none |
| `HOOK_AUTH_ISSUER` | OIDC issuer, ends with `/` | none (install.sh writes it) |
| `HOOK_AUTH_CLIENT_ID` | OAuth client id | `mcp-gateway` |
| `HOOK_AUTH_SCOPE` | scopes asked | `openid profile email offline_access` |
| `HOOK_RUNTIME`, `HOOK_SHIM_ENV_HEADERS`, `HOOK_SHIM_TIMEOUT_MS`, `HOOK_PLUGIN_TIMEOUT_MS` | as in G11 | |

`HOOK_HEADERS_HELPER` is no longer written by install.sh and is ignored in `client.env`. The process environment may
still set it (developer install `scripts/install.ts`); when it is set, the shim uses the helper and not the agent.

## Environment (process env only, no `client.env`)

`HOOK_AGENT_ENTRY`, `HOOK_AUTH_POLL_SCALE` and `HOOK_KEYRING_TOOL` are test seams: they are ignored unless `HOOK_TEST_SEAMS=1`. See ADR 0007,
"Environment: what the clients read, and the test seams".

## Files and paths

| Name | Path |
| --- | --- |
| socket dir | `$XDG_RUNTIME_DIR/harness-hooks/` when `XDG_RUNTIME_DIR` is set and absolute (a relative value is ignored everywhere), else `${TMPDIR:-/tmp}/harness-hooks-<uid>/` (mode 0700, owned by the user, checked before use) |
| socket | `<socket dir>/agent.sock` (mode 0600) |
| agent start lock | `<socket dir>/start.lock` (mkdir lock; a stale one is taken over with one `rename`) |
| agent listen lock | `<socket dir>/listen.lock` (mkdir lock, held by an agent while it removes a stale socket and listens) |
| notice stamps | `<socket dir>/notice-<harness>-<session id>` |
| refresh token, keyring | Linux: `secret-tool` with attributes `service harness-hooks` `issuer <issuer>`; macOS: `security` generic password, service `harness-hooks`, account `<issuer>`. Used only when the tool exists and a store/lookup round trip works |
| refresh token, file | `$CONF/refresh-token` (`$CONF` = `${XDG_CONFIG_HOME:-$HOME/.config}/harness-hooks`), mode 0600, dir 0700, JSON `{"issuer","client_id","refresh_token"}`; used when no keyring works. `HOOK_TOKEN_STORE=file|keyring` forces one (tests) |

## CLI: `harness-hooks` (bundle file `agent/harness-hooks.mjs`, wrapper `bin/harness-hooks`)

- `harness-hooks login [--no-browser] [--browser]`: device flow first (prints the verification URL and the user code,
  polls with the server's `interval`, honours `slow_down`); `--browser` uses authorization code + PKCE S256 with a
  one-shot listener on `127.0.0.1:<free port>/callback`. On success: stores the refresh token, starts the agent if it is
  not running, hands it the tokens, prints `logged in` and the token's `preferred_username` (no token text).
- `harness-hooks logout`: deletes the stored refresh token and stops the agent.
- `harness-hooks status`: `logged in as <user>, token valid for <n> min` or `not logged in`; exit 0 / 1.
- `harness-hooks agent`: runs the agent in the foreground (the shim starts it detached: `setsid`/`nohup`, stdio to
  `/dev/null`).
- `harness-hooks login --import <file>`: reads `{"access_token","refresh_token","expires_in"}` from a 0600 file (the
  bootstrap's), stores it like a login, deletes the file.

## Agent socket protocol (newline-delimited JSON over the unix socket, one request per connection)

- Request `{"op":"token"}` -> `{"ok":true,"authorization":"Bearer <jwt>","exp":<epoch s>}` or
  `{"ok":false,"reason":"not_logged_in"|"refresh_failed"}`. `refresh_failed` carries `"definitive":true` when the provider refused the
  refresh token (only a new login helps); without it the cause may be an outage. A request waits for the stored login to load, so a
  stored login is never answered as `not_logged_in` just after the agent started.
- `{"op":"status"}` -> `{"ok":true,"user":"<preferred_username>","exp":<epoch s>}` or `{"ok":false,"reason":...}`.
- `{"op":"set","access_token":..,"refresh_token":..,"expires_in":..,"issuer"?:..,"client_id"?:..}` -> `{"ok":true}` (login hands over tokens;
  an `issuer` that is not https or loopback answers `bad_request`).
- `{"op":"forget"}` -> `{"ok":true}` (drops the access token; the next `token` refreshes; the shim sends it after a 401).
- `{"op":"stop"}` -> `{"ok":true}`, then exits once a refresh in flight has finished (and its rotated refresh token is stored).
- The agent refreshes when the access token has under 120 s left (and at start from the stored refresh token), stores a
  rotated refresh token, keeps the access token only in memory, and exits after `HOOK_AGENT_IDLE_S` (default 28800) with
  no request. It refuses to start if the socket dir is not 0700 and ours, and removes a stale socket.

## Shim and OpenCode plugin

- Order: `HOOK_HEADERS_HELPER` from the process environment if set (developer); else the agent; else static
  `HOOK_TOKEN` only in loopback developer setups as today.
- Agent call: connect, `token`, read one line, all within the hook deadline. Connect fails: start the agent detached
  (start lock), retry connect until the deadline. On 401/403 from the server: send `forget`, no retry in this call.
- The agent token goes only to an https `HOOK_URL` (or http on a loopback host); otherwise it is "no token" with the notice
  `harness-hooks: login unavailable (insecure_url)`.
- No token: fallback answer plus the notice once per harness session (Claude: `systemMessage` in the JSON answer;
  Codex: stderr line on a SessionStart answer if allowed, else nothing; OpenCode: `client.app.log`/toast if available,
  else stderr once).

## Bundle and install (changes to G11)

- New bundle files: `agent/harness-hooks.mjs` (bun build, node target), `bin/harness-hooks` (sh wrapper that runs it
  with `HOOK_RUNTIME`).
- `install.sh`: drops `--identity` and `--helper`; takes `--issuer <url>` (default derived: none, required) and
  `--client-id` (default `mcp-gateway`); writes `HOOK_AUTH_ISSUER`/`HOOK_AUTH_CLIENT_ID` to `client.env`; links
  `~/.local/bin/harness-hooks` to `$STATE/current/bin/harness-hooks` (never overwrites a different file; prints instead);
  with `--login-file <f>` runs `harness-hooks login --import <f>` after the swap. It uses the agent for its own
  requests when no `--login-file` is given (refresh mode).
- Bootstrap (`docs/install-bootstrap.sh`): runs the device flow itself with curl and the runtime (no helper), fetches the
  manifest, signature and install.sh with the access token, verifies them, writes the token response to a 0600 file in
  its private temp dir, runs install.sh with `--login-file`, and removes the temp dir (no `exec`).

## Branches

Integration: `feat/g12-login-agent` (from main after !20). Each agent: its own worktree and branch `g12/<slug>`;
commit there; the orchestrator merges. Run `bun run typecheck` and `bun run test` before reporting.
