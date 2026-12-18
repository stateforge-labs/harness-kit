# Plan G11: install the hook clients from the server

Status: proposed (2026-12-18). Research: `docs/research/studies/2026-12-18-g11-install-endpoint/README.md`
(R-2026-12-18-01, confidence: medium) and, for authentication on the server-to-server leg,
`docs/research/studies/2026-12-18-ohs-caller-auth/README.md` (R-2026-12-18-02, confidence: medium; concluded, and the owner
chose otherwise on 2026-12-18: see G11.10). Brief: `brief.md`
in this folder. F1 to F17 refer to the first study's findings, O1 to O6 to the second's.
**Amended 2026-12-18 (owner decision 6): the install bundle is not signed.** The signature, `allowed_signers`, `not_after`, the `sign:install`
job and the protected-tag-only bundle of the first draft are gone from this file; decision 6 records what was removed.
An independent review of the first draft is in the study's `evidence/review-sonnet.md`; this version takes its points
(see the study's deviation 4).

## Goal

- A machine with no harness-kit checkout gets the phase 21 hook set for Claude Code, Codex and OpenCode from one
  bootstrap command.
- The bootstrap uses the gateway login the machine already has for MCP.
- The clients come from the same image that answers the hooks.
- Every download of the bundle carries a valid Authentik JWT (the gateway checks it), and nothing is installed unless each file matches
  the manifest's sha256 and size. The bundle is not signed (owner decision 6).
- Every hook fails open.
- Authentik is the only authentication of a person: client to gateway. The hooks-server to OHS leg has no login of its
  own; it forwards the caller's identity (owner decision of 2026-12-18, "tenancy is the boundary"; G11.10 superseded).

## Shape (option E of the study)

- **The install bundle.** hooks-server serves it read-only under `/install/` (public path `/hooks/install/` behind
  the gateway).
  - CI builds it from the image's commit and bakes it into the image. Images from `main` and from tags carry the same bundle.
  - `manifest.json` lists every file with its sha256 and size, the package version, a `serial` that only goes up, the commit and the
    build time.
  - Nothing signs it: no `manifest.json.sig`, no `allowed_signers`, no `not_after`.
- **The bootstrap snippet**, about 10 lines kept in dotfiles and the README, does this in order:
  1. Runs the header helper.
  2. Fetches the manifest and `install.sh`.
  3. Checks the sha256 of `install.sh` against the manifest.
  4. Only then runs `install.sh`.
- **`install.sh`** is POSIX sh. It downloads and checks each file and installs into
  `~/.local/share/harness-hooks/versions/<serial>/`. It swaps the `current` link atomically, writes the per-machine
  `client.env`, and wires each harness it finds:
  - **Claude Code**: a `directory` marketplace at `current/claude-marketplace` plus `enabledPlugins` in
    `~/.claude/settings.json` (F16). No helper runs inside Claude, and Claude never fetches code from the server.
  - **Codex**: `$CODEX_HOME/hooks.json`, byte-stable across versions, approved once in `/hooks` (F15).
  - **OpenCode**: `plugins/harness-hooks.js`, a fail-open loader of `current/opencode/harness-hooks.js`.
- **One shim for the command-hook harnesses.** `hook-shim.mjs` is one bundled file of about 12 KB (F3).
  `run-shim.sh` starts it with the runtime whose absolute path the script recorded (`HOOK_RUNTIME`). With no runtime
  it prints `{}` and leaves a marker that `--check` reports.
- **A refresh** runs at most once a day, started at each harness's session start. It does the same checks. It
  refuses a lower serial. For Claude it ends with `claude plugin update`.
- **Per-machine values stay local** in `~/.config/harness-hooks/client.env`: the hooks URL, the helper command with
  its identity argument, the env-claim pairs and the runtime path. No artifact carries a token or an identity (F12).
- Only the **eng hook set** is served. `WorktreeCreate` and `WorktreeRemove` are never served (F11).

## Owner decisions (2026-12-18, after the plan)

1. No fixed token anywhere. `HOOKS_SERVER_OHS_TOKEN` is never created, and phase 21 deploys with no static token. The
   readers-first static-token option in Order is withdrawn. (Amended on 2026-12-18 by decision 5: the OHS leg no longer
   uses an Authentik machine token either.)
2. G11.1 to G11.9 ship now as one harness-kit MR (G11.10 is superseded by decision 5). Agents build it in parallel, each in
   its own worktree branch, merged
   into the integration branch `feat/g11-install-endpoint`. Two Sonnet reviews of the whole MR come before it is called
   ready. Tests are end to end only, through the real server.
3. Cross-repo parts of G11.10: superseded by decision 5. The eng-platform JWT check on `OhsRoutes`, the projected token
   volume, the issuer exposure and the Authentik source and provider are not built. What replaces them is in the item
   G11.10 below.
4. Settings: by default `install.sh` never writes `~/.claude/settings.json`; it prints the `extraKnownMarketplaces` and
   `enabledPlugins` lines. It writes settings only with an explicit `--claude-config-dir <dir>` that points at a test
   agent's config directory, which the acceptance checks use. This replaces the merge step in G11.6.
5. **G11.10 is superseded (2026-12-18). Reason: tenancy is the boundary.** The owner decided that clients log in with
   the person's Authentik JWT at the gateway, the gateway writes the identity headers, and hooks-server forwards that
   person's identity (`x-eng-uid`, `x-eng-user`, `x-eng-groups`, `x-eng-locale`, and the project in the request body)
   to the projects-mcp OHS as an internal call. hooks-server has no login of its own: no Authentik token source, no
   `client_credentials`, no scope, no static token. The earlier study R-2026-12-18-02 (concluded, immutable) found a
   machine token feasible; the owner chose otherwise. What replaces G11.10 is in the item of that name.

## Authentication: Authentik everywhere (owner rule, 2026-12-18)

1. **Every client call carries an Authentik JWT and the gateway checks it.**
   - This covers `POST /hooks/hook/<harness>` from the shim and the OpenCode plugin, and every
     `GET`/`HEAD /hooks/install/*` from the bootstrap, `install.sh` and the refresh.
   - The token comes from the header helper (`mcp-gateway-headers <identity>`, Authentik `client_credentials`), the
     same one the MCP entries use. The shim caches it until 30 s before `exp`.
   - The gateway checks issuer, audience, signature and expiry. It writes `x-eng-uid`, `x-eng-user`, `x-eng-groups` and
     `x-eng-locale`, and replaces any client copy (phase 04 template).
2. **hooks-server trusts only the gateway's identity headers.**
   - It runs with `HOOK_ADMISSION=trusted-proxy`, and a NetworkPolicy allows ingress from the gateway only.
   - It never reads `Authorization` and never verifies a token itself. The gateway removes the header before
     forwarding (agentgateway default; study R-2026-12-18-02, O5).
3. **No second scheme for clients.**
   - No static token, API key, basic auth or signed URL is used, on any route.
   - In `trusted-proxy` mode a set `HOOK_TOKEN` stops the server at start (exit 2).
   - `client.env` has no token key, and the bundled shim never sends `HOOK_TOKEN` when a header helper is configured.
   - `HOOK_TOKEN` remains only for the loopback developer install of `scripts/install.ts`, which never runs behind the
     gateway.
4. **There is no signature; the gateway login is the only gate on the bundle** (owner decision 6).
   - Every `/hooks/install/*` request needs a valid JWT, like every other call. With none, the gateway answers `401`.
   - The manifest's sha256 and size values guard against a corrupt download only; the manifest comes from the same server as the files.
5. **Server to server: no login.** The hooks-server to projects-mcp OHS call is an internal call that forwards the
   caller's identity (the gateway's `x-eng-uid`, `x-eng-user`, `x-eng-groups` and `x-eng-locale`, and the project) and
   names itself with the plain header `x-eng-internal-caller: hooks-server`.
   - hooks-server has no credential of its own for this leg: no Authentik token, no `client_credentials`, no scope, no
     static token, no `authorization` and no `x-eng-internal-token` header.
   - The boundary is the tenancy: the OHS is reachable only from inside it, and the person's identity comes from the
     gateway's login. The caller name identifies the service; it is not a credential.
   - A set `HOOK_POLICY_TOKEN` stops the server at start (exit 2).
   - This replaces the machine token of the first plan (G11.10), by the owner decision of 2026-12-18.
6. **The install bundle is not signed (2026-12-18).** The owner dropped the SSH signature.
   - Why: the download is protected by the same Authentik authentication as everything else, and the manifest's sha256 values guard
     against a corrupt download. The signature added key handling and protected against nothing that a compromised server could not
     also do (ADR 0006, "Why the bundle is not signed").
   - Removed: `sign-install.sh`, `manifest.json.sig`, `allowed_signers` and `--allowed-signers` (and the recorded path),
     `HOOK_INSTALL_SIGNING_KEY`, the `sign:install` CI job, the protected-tag-only rule for the bundle, `not_after` and its checks, and
     the `ssh-keygen` requirement on the machine.
   - Kept: sha256 and size per file; `serial`, which orders versions (a lower serial is refused unless `--allow-downgrade`; `--rollback`).

## Rules every item keeps

1. **Tests are end to end, through the real server** that `test/e2e/harness.ts` starts. They use real files in a temp
   `HOME`, a fake helper, stub `claude`/`codex`/`opencode` executables on `PATH` that record their arguments, and a small proxy in the harness that strips `/hooks` as the gateway does. No unit
   tests.
2. **No per-request templating.** Every served byte is in the manifest.
3. **No token is ever written.** The JWT exists only in the helper's output and the shim's existing cache
   (`0700`/`0600`).
4. **A harness config that differs is never overwritten.** If a harness config file exists with different content, the
   script prints the block and stops, as today's installer does. Its own files (the versioned bundle, `current`, the
   OpenCode loader, `client.env`) are the exception. Every write is a temp file plus a rename.
5. **The log stays an allowlist** (ADR 0004). An install request logs the file label and the version, never a header.
6. **Fail open everywhere.** A hook, the loader and the refresh never block, never print anything other than the
   hook's answer, and never hold the hook's output pipe open.
7. **Authentik is the only authentication** (the section above). A test that needs a caller identity sends the
   gateway's identity headers through the e2e proxy, which plays the gateway's part. No test adds a token path to the
   server.

## Items

Sizes: S is at most 1 day, M is 2 to 3 days, L is more than 3 days.

### G11.1 Decision record (S)

- ADR 0006, "The server distributes its own clients, and Authentik authenticates every caller" (first titled "...signed..."; the
  signature was dropped, owner decision 6). It cites both
  studies (R-2026-12-18-01, R-2026-12-18-02) and records:
  - option E and the rejected options;
  - the threat boundary: a compromised server, repository or CI is outside it (F9);
  - the authentication rules 1 to 5 above as decisions: Authentik JWT on every client call, checked by the gateway;
    the server trusts only the gateway's identity headers; no static token, API key or second scheme for clients; the
    bundle is not signed (owner decision 6); the OHS leg forwards the caller's identity and
    hooks-server has no login of its own (this replaced an earlier machine-token decision; see G11.10).
  - Its confirmation is acceptance checks A1 to A8.
- `docs/architecture.md`: a new "Install bundle" part under Clients, and a note on `run-shim.sh` in the timeout
  table.
- Tests: none (documentation).

### G11.2 Client config file, runtime path and client version (M)

- **`client.env`.** `packages/hooks/src/env.ts`: the shim and the OpenCode plugin read
  `~/.config/harness-hooks/client.env` (`XDG_CONFIG_HOME` aware; override with `HOOK_CLIENT_ENV`) as defaults under
  the process environment.
  - Keys: `HOOK_URL`, `HOOK_HEADERS_HELPER`, `HOOK_SHIM_ENV_HEADERS`, `HOOK_SHIM_TIMEOUT_MS`,
    `HOOK_PLUGIN_TIMEOUT_MS`, `HOOK_RUNTIME`.
  - Lines are `KEY=value`; a shell never evaluates them, and any other key is ignored. There is no token key:
    `HOOK_TOKEN` in the file is ignored.
  - When a header helper is configured, the shim and the plugin ignore `HOOK_TOKEN` from any source. Only the
    helper's headers authenticate the call.
  - The file is ignored when it is a symlink, is not owned by the user, or can be written by others, or when its
    directory can be written by others.
- **The version header.** The clients send `x-hook-client: harness-hooks/<version>+<serial>`. The server logs
  `client_version` and `client_skew` (major or minor differs from the server) as allowlisted labels.
- **E2e tests (real server):**
  - a shim with an empty environment and only `client.env` reaches the server, and the log line has `client_version`;
  - an older version gives `client_skew: true`;
  - a `client.env` that is a symlink, that others can write, or that is in a directory others can write is ignored,
    and the shim answers `{}`;
  - a value containing `$(...)` stays a literal and is never run (its marker file stays absent);
  - with `HOOK_TOKEN` and a helper both set, the capturing upstream sees only the helper's `authorization`, never the
    static token, including when the helper prints no `authorization` header.

### G11.3 OpenCode plugin: header helper, refresh trigger, loader (S)

- **Helper.** `clients/opencode/forward.ts` uses the shim's `helperHeaders`, `forgetHelperHeaders` (on 401 or 403)
  and `envClaimHeaders`, with the same deadline rules.
- **Refresh trigger.** On `setup`, the plugin starts the refresh of G11.8 fully detached and does not wait for it.
- **Loader.** `opencode/loader.js` exports a plugin whose `setup` does `await import(<current>/opencode/harness-hooks.js)`
  inside `try`. On any error it registers nothing. It never throws into OpenCode.
- **E2e tests (real server, `trusted-proxy` admission, capturing upstream):**
  - the helper's headers and the `x-hook-project`/`x-hook-role` claims reach the server;
  - a 401 empties the cache, and the next call runs the helper again;
  - a helper that hangs gives a fail-open answer within `HOOK_PLUGIN_TIMEOUT_MS`;
  - the loader with `current` missing, or pointing at an empty directory, sets up without an error and forwards
    nothing.
- **Acceptance.** A real OpenCode loads the loader (study open question 3; check A1).

### G11.4 Build the install bundle (M)

- **`packages/hooks-server/scripts/build-install.ts`** writes `install/`:
  - `manifest.json`: `version`, `serial` (`CI_PIPELINE_IID`), `commit`, `built_at`, and `files` (path, sha256 and size of each).
  - `shim/hook-shim.mjs` and `shim/run-shim.sh`.
  - `opencode/harness-hooks.js` (the bundle) and `opencode/loader.js`.
  - `codex/hooks.json.tmpl`: the five eng events, each running `sh <state>/current/shim/run-shim.sh codex <Event>`.
  - `claude-marketplace/.claude-plugin/marketplace.json` (one entry, relative source `./harness-hooks`) and
    `claude-marketplace/harness-hooks/`:
    - `.claude-plugin/plugin.json`, with `version` = `<package version>+<serial>` so Claude sees every build as new
      (F16);
    - `hooks/hooks.json`: the eng set in exec form, `"command": "sh"`,
      `"args": ["${CLAUDE_PLUGIN_ROOT}/shim/run-shim.sh", "claude", "<Event>"]`, 10 s timeout;
    - a copy of the shim.
  - `install.sh`.
- **No zip.** The script installs plain files, so nothing depends on the execute bit or on Claude's archive handling
  (F5).
- **CI order** (F17):
  1. `build:install` runs in every pipeline.
  2. The image build copies `install/` into the image.
  3. Images from `main` and from tags carry the same bundle. Phase 21 deploys tag images only (its own rule).
- **E2e tests:**
  - two builds of one commit with the same serial give byte-equal files;
  - two serials give different plugin versions;
  - every command in the plugin's `hooks.json`, run in exec form with `${CLAUDE_PLUGIN_ROOT}` set to the built
    directory (including a path with a space), posts a fixture through the real server and prints its answer;
  - the Codex template has no `WorktreeCreate`/`WorktreeRemove` and is identical for two serials.

### G11.5 Serve `/install/` (M)

- **Route.** `packages/hooks/src/endpoint` serves `GET` and `HEAD` on `/install/<path>` from `HOOK_INSTALL_DIR` (in
  the image: the baked `install/`). It serves only the paths in the manifest, plus the manifest.
- **Admission** (F17).
  - The identity check of `trusted-proxy` applies to `/install` as to `/hook`. The JSON content-type check applies to
    `POST` only.
  - The server reads no credential on either route.
  - `packages/hooks-server/src/config.ts`: `HOOK_ADMISSION=trusted-proxy` together with a set `HOOK_TOKEN` is a
    configuration error (exit 2), so no second scheme can be switched on beside the gateway (Authentication, rule 3).
- **Bundle check at start.** The server checks every file against the manifest. On a mismatch, or with no bundle, it
  logs one error and answers 404 on `/install`. `/hook` and `/healthz` keep working. CI verifies the bundle before the
  image build.
- **Headers.** `ETag` is the sha256, and `If-None-Match` gets 304. `private, no-cache` on every file after the review (ETag and 304 keep it cheap).
- **E2e tests (real server, through the prefix-stripping proxy):**
  - each listed file is served byte-equal, and a `HEAD` gives the same headers with no body;
  - a bodyless `GET` with the gateway identity headers gets 200;
  - without the identity it is refused like `/hook`;
  - unknown paths, `..`, encoded traversal and absolute paths give 404, and `POST` gives 405;
  - a changed bundle file gives 404 on `/install` while `/hook` still answers;
  - one log line per request, with no header values;
  - a `GET` that carries only an `authorization: Bearer <anything>` header and no identity headers is refused, so the
    server does not read tokens itself;
  - the server started with `HOOK_ADMISSION=trusted-proxy` and `HOOK_TOKEN` set exits with code 2 and names both
    settings.

### G11.6 `install.sh` and the bootstrap snippet (L)

- **Needs** `curl`, a sha256 tool (`sha256sum`, `shasum` or `openssl`), and `node` 22 or later or `bun`. If one is missing, it stops before it writes
  anything and says which. It records the runtime's absolute path as `HOOK_RUNTIME`.
- **Flags:**
  - `--url <https base>`, required. `https://` is mandatory except on loopback, and curl never follows redirects.
  - `--identity <id>` and `--helper <cmd>` (default `mcp-gateway-headers`). Both are refused if they contain a
    newline.
  - `--harness claude,codex,opencode` (default: those found on `PATH`).
  - `--apply` (without it, the script prints what it would do), `--check`, `--rollback`, `--refresh`,
    `--allow-downgrade`.
- **Steps:**
  1. Take a lock (a `mkdir` lock in the state directory).
  2. Run the helper and turn its JSON into a `0600` curl header file in a private temp directory, removed on exit.
  3. Refuse a serial lower than the installed one unless `--allow-downgrade`.
  4. Download each file and check its sha256 and size.
  5. Write `versions/<serial>/`, swap `current`, and keep the previous version.
  6. Write `client.env`.
  7. Wire each harness (see Shape). The Claude merge uses the recorded runtime to edit JSON: it writes a temp file and
     renames it, and only when `~/.claude/settings.json` is a regular file and the keys are absent. Otherwise it
     prints the block, for dotfiles or for `/etc/claude-code/managed-settings.d/harness-hooks.json`.
  8. For Codex, print the `/hooks` approval step.
- **`--check`** compares the installed files with the manifest, reports a no-runtime marker, and compares
  Claude's enabled plugin version. It exits non-zero on any difference.
- **E2e tests** (real server through the proxy, temp `HOME`, stub harnesses, fake helper):
  - The bootstrap snippet runs end to end. A tampered `install.sh` is refused before it runs.
  - A fresh install wires all three harnesses. The installed Codex command posts a fixture through the real server
    and prints its decision.
  - A second run writes nothing ("unchanged").
  - These are refused with nothing written: a tampered file (sha256 mismatch); a lower serial.
  - Neither the installer nor the bootstrap asks for a signature file, and `--allowed-signers` is an unknown option.
  - A higher serial updates `current`, and `hooks.json` stays byte-identical. `--rollback` restores the previous
    version.
  - Stopping the server during a download leaves the previous install intact. So does an unwritable `HOME`.
  - Two concurrent runs: one waits or exits; nothing is half-written.
  - A symlinked `settings.json` is not touched, and the block is printed.
  - After an install with a helper that prints a JWT, no file under the temp `HOME` matches a JWT pattern.
  - With `HOOK_RUNTIME` removed and a `PATH` without a runtime, a hook answers `{}`, and `--check` reports the
    marker.

### G11.7 Claude Code directory-marketplace path (S)

- Document the settings block (directory source, `enabledPlugins`) and the update command the refresh runs.
- E2e tests: the stub `claude` records that the refresh calls `claude plugin update harness-hooks@harness-hooks`
  after a swap; the rest is covered by G11.4 and G11.6.
- Acceptance on a real Claude Code (CI has no Claude login): checks A1, A2, A3 and A6. They also settle study open
  question 1.

### G11.8 Refresh (M; needed before phase 21)

- **Triggers.** `run-shim.sh`, on `SessionStart` for Claude and Codex, and the OpenCode plugin on `setup`, start
  `current/install.sh --refresh --apply --quiet`. Each does this at most once in 24 h (a stamp file).
- **Fully detached.** The refresh runs under `setsid` if present, else `nohup`, with stdin, stdout and stderr on
  `/dev/null`. It takes the install lock and gives up if the lock is held.
- **Checks.** It uses the same sha256, size and serial checks as G11.6. On any failure `current` stays as it is.
  This follows TUF and the cadence of Chrome and OpenCode (F13, F14).
- **Claude.** After a swap, it runs `claude plugin update harness-hooks@harness-hooks` if `claude` is on `PATH`.
- **E2e tests:**
  - With the server on serial 2, a SessionStart through the installed shim leads to `current` = v2 within the test
    timeout.
  - The SessionStart answer is read through a pipe to EOF in under the shim's own timeout, so the child does not hold
    the pipe.
  - Each of these leaves `current` on v2: a later run against serial 1; a tampered bundle.
  - Two sessions starting together start one refresh.

### G11.9 Docs and dotfiles hand-off (S)

- **README:**
  - the bootstrap snippet;
  - rollback: release the old code as a new tag, which gives a higher serial, or run `install.sh --rollback` on one
    machine;
  - the trust boundary (F9): the bundle is not signed.
- The old `scripts/install.ts claude|codex|opencode` stays, documented as the developer install (loopback or socket,
  from a checkout).
- Tests: none (documentation).

### G11.10 The OHS leg forwards the caller's identity (superseded 2026-12-18)

**Status: superseded by the owner decision of 2026-12-18. Reason: tenancy is the boundary.** The first plan of this item
was an Authentik machine token for hooks-server (study R-2026-12-18-02: `client_credentials` with a projected
Kubernetes service-account token as `client_assertion`). The owner chose a smaller design. The study stays as it is; it
is concluded and immutable.

What replaces it, built in branch `g11/no-ohs-login`:

- **hooks-server has no login of its own.** The token source (`src/auth`), the settings `HOOK_POLICY_TOKEN_URL`,
  `HOOK_POLICY_CLIENT_ID`, `HOOK_POLICY_ASSERTION_FILE` and `HOOK_POLICY_TOKEN_SCOPE`, and the bearer and 401-retry logic
  in `src/policy/provider.ts` and `src/usage/sink.ts` are removed. `HOOK_POLICY_URL` alone turns the policy client and
  the usage report on.
- **The OHS call is an internal call with the forwarded identity.**
  - Policy (`POST /internal/v1/agent-policy/resolve`): `x-eng-uid`, and `x-eng-user`, `x-eng-groups`, `x-eng-locale`
    when the gateway set them; `x-eng-internal-caller: hooks-server`; the body holds the principal and the project,
    domain, role and agent type.
  - Usage (`POST /internal/v1/agent-usage`): `x-eng-internal-caller: hooks-server` and an `idempotency-key`. A batch can
    hold records of several people, so the person is in each record (`uid`), not in a header.
  - Neither call carries `authorization` or `x-eng-internal-token`.
- **Kept:** a set `HOOK_POLICY_TOKEN` stops the server at start (exit 2) and names itself, so that no static token
  creeps back; `HOOK_ADMISSION=trusted-proxy` with `HOOK_TOKEN` stops the server at start (exit 2).
- **E2e tests (real server, the fake policy service, the gateway proxy that writes the identity headers):**
  - the policy call carries the person's identity headers and the caller name, the project in the body, and no
    `authorization` or `x-eng-internal-token` header, even when the client's own JWT reached hooks-server;
  - the usage report carries the caller name and neither header, and its records name the person;
  - a second person's call carries their own identity;
  - `HOOK_POLICY_TOKEN` is refused (exit 2) and its value is not echoed;
  - `HOOK_POLICY_URL` alone starts the server.
- **Outside harness-kit** (for the owner and the integration lead; nothing here is built in this MR):
  - eng-platform: `OhsRoutes` accepts the internal call from hooks-server by the tenancy boundary (a NetworkPolicy from
    the hooks-server pod only) and takes the person from the forwarded identity headers. The per-caller allow-list
    keeps the caller name as a label. The ADR-0038 amendment records this and drops the static-token release.
  - k3s-homelab: the NetworkPolicy that lets only hooks-server reach the OHS. No projected token volume, issuer
    exposure or Authentik egress is needed. `HOOKS_SERVER_OHS_TOKEN` is never created.
  - Authentik and the gateway: no change.
- **Acceptance (operator):** a policy lookup through the gateway reaches the OHS with the person's `x-eng-uid`; a call
  to the OHS from any other pod is refused by the network policy; `grep HOOKS_SERVER_OHS_TOKEN` in k3s-homelab finds
  nothing.

### Later, on request (not sized)

- **Gemini CLI or Antigravity, Cursor, pi:** one config writer each in `install.sh`. Cursor first needs a primary read
  of its hooks contract.
- **A URL marketplace for a managed Claude fleet** (F4), with the helper declared in managed settings.
- **Codex managed hooks through its configuration server**, if the gateway can do its OAuth flow.
- **An offline maintainer signing key** (study open question 6), if the lab grows. The owner dropped the signature on 2026-12-18; this would bring it back.
- **A local relay for `http` hooks**, if the phase 21 stop rule (median hook time over 500 ms) fires.

## Order

```text
G11.1 ─┬─ G11.2 ─┐
       └─ G11.3 ─┴─ G11.4 ── G11.5 ── G11.6 ─┬─ G11.7 ─┬─ G11.9 ── (phase 21 local step)
                                             └─ G11.8 ─┘
G11.10 superseded (2026-12-18): the OHS leg forwards the caller's identity; no login, no token, nothing to switch
```

G11.2 and G11.3 can run in parallel, and so can G11.7 and G11.8. G11.4 needs G11.2, because the bundled shim must
read `client.env`. G11.10 is superseded and is not a step any more. The readers-first static-token release that
ADR-0038 planned is withdrawn: phase 21 needs `OhsRoutes` to accept the internal call with the forwarded identity
(tenancy boundary) and nothing else. Total: about 4 weeks for one person (estimate, made before G11.10 was
superseded; the item was one M).

## Acceptance checks (operator, on real harnesses, before phase 21's go)

- **A1 Fresh machine.** In a fresh `HOME` with no checkout, the bootstrap and one Codex `/hooks` approval wire Claude
  Code, Codex and OpenCode, and `install.sh --check` exits 0. Each harness logs a SessionStart on the server.
- **A2 Policy through the gateway.** Phase 21's own check, once through each harness's installed client: a recorded
  `PreToolUse` with the QA identity gets the deny with its fix text.
- **A3 Fail-open.** With hooks-server at 0 replicas:
  - sessions of all three harnesses start (Claude from its plugin cache, F15), and each hook answers `{}` within 5 s;
  - the refresh fails quietly, and `current` is unchanged.
- **A4 No secret.** No `eyJ` JWT is found in any installed file, `client.env`, the plugin cache or the settings.
- **A5 Tamper.** These are refused, and the installed version keeps working:
  - a test bundle with one changed byte (sha256 mismatch);
  - a manifest whose serial is lower than the installed one.
- **A6 Update.** A new tag reaches all three harnesses through the refresh within one day, or at once with
  `install.sh --refresh --apply`. Claude Code reports the new plugin version. The server log shows the new
  `client_version`, and `client_skew` goes back to false.
- **A7 Speed.** The median hook time from the usage rows is under 500 ms (phase 21's stop rule).
- **A8 Authentik only.** Through the gateway:
  - `POST /hooks/hook/claude` and `GET /hooks/install/manifest.json` with no token, with an expired token, and with a
    static string as bearer all get `401` from the gateway;
  - a request that skips the gateway (from a pod that the NetworkPolicy does not allow) cannot connect;
  - the hooks-server Deployment has no `HOOK_TOKEN`.

## What phase 21's local step becomes

The current text says: "Local: the harness-kit installer writes `command` hooks for SessionStart, SubagentStart,
PreToolUse on `Agent|Bash`, PostToolUse on `Agent` and SubagentStop. Each runs the shim with the header helper (G1)."
That step needs a checkout and Bun on each machine (F1). It does not cover Codex or OpenCode behind the gateway (F2).

Proposed replacement, for the eng-platform owner to apply in `plan.md` section 21 and the phase 21 spec:

- **Local:**
  - Put the bootstrap snippet in dotfiles.
  - Run the bootstrap once per machine with `--url https://<gateway>/hooks --identity <identity> --apply`.
  - It installs the eng hook set, checked against the manifest, for every harness it finds: Claude Code as a local plugin, Codex through
    `hooks.json` (approve once in `/hooks`), and OpenCode through its plugin loader.
  - Each client uses the MCP header helper. The launcher still sets `ENG_PROJECT` and `ENG_AGENT_ROLE`.
  - The clients refresh themselves at most daily. No harness-kit checkout and no hand merge.
- **Authentication:** Authentik everywhere, as in this plan's Authentication section. Every client call carries the
  helper's JWT and the gateway checks it. hooks-server trusts only the gateway's identity headers. No static token or
  second scheme exists for clients, and the bundle is not signed.
- **Depends on:** harness-kit G1 to G9 and G11.1 to G11.9. For the OHS leg, eng-platform accepts the internal call with
  the forwarded identity (G11.10, superseded).
- **k3s-homelab additions:**
  - deploy only semver tag images (already the spec's rule);
  - the `/hooks` route passes `GET` and `HEAD` for `/hooks/install/*` under the same JWT policy, and maps them to the
    server's `/install/`. Check this against the phase 04 template; it is not verified here.
  - the hooks-server Deployment sets `HOOK_ADMISSION=trusted-proxy` and no `HOOK_TOKEN`;
  - for the OHS leg: a NetworkPolicy that lets only the hooks-server pod reach the OHS. `HOOKS_SERVER_OHS_TOKEN` is
    never created; no token volume or Authentik egress is needed.
- **Operator checks:** add A1, A3, A4, A5 and A8 to the two existing checks, and the G11.10
  acceptance (identity forwarded, network policy).
- **Unchanged:**
  - no hook sets `onFailure: "block"`;
  - the shim times out at 5 s and prints `{}`;
  - the stop rules stay.

## Risks

- **R-G11-1: a compromised server, repository or CI pipeline serves malicious clients** (F9). With no signature, nothing on the machine
  can tell.
  - Mitigation: the gateway's Authentik check on every download.
  - Accepted by the owner for a one-operator lab (2026-12-18, decision 6). An offline maintainer signing key is the upgrade.
- **R-G11-2: a machine's harness cannot find the runtime.**
  - Mitigation: the recorded `HOOK_RUNTIME`, the no-runtime marker, `--check`, and acceptance check A1.
  - A compiled shim (109 MB per platform) is the fallback if this happens often.
- **R-G11-3: harness behaviour changes** (review the study by 2027-03-18).
  - The load-bearing ones: Claude's directory marketplace and `claude plugin update`, Codex's hook trust, and
    OpenCode's plugin loading. Checks A1, A3 and A6 test them.
- **R-G11-4: Codex asks for a new approval if a release changes the hook definition.**
  - The G11.4 test keeps the template byte-stable. A deliberate change is announced in the CHANGELOG.
- **R-G11-5: a freeze.** A blocked refresh leaves machines on an old version.
  - Mitigation: `client_skew` in the server log shows it.
- **R-G11-6: the OHS trusts the forwarded identity and the network.** With no machine token, the boundary is the
  tenancy: any pod that can reach the OHS can name any person.
  - Mitigation: a NetworkPolicy that allows the OHS ingress from the hooks-server pod only; hooks-server takes the
    identity from the gateway's headers only (`trusted-proxy`, ingress from the gateway only); both are operator checks.
  - Accepted by the owner (2026-12-18). Authentik is no longer on the policy path, so an Authentik outage does not
    change policy lookups (the clients' own login still needs it).
