# Plan G11: install the hook clients from the server

Status: proposed (2026-12-18). Research: `docs/research/studies/2026-12-18-g11-install-endpoint/README.md`
(R-2026-12-18-01, confidence: medium) and, for authentication on the server-to-server leg,
`docs/research/studies/2026-12-18-ohs-caller-auth/README.md` (R-2026-12-18-02, confidence: medium). Brief: `brief.md`
in this folder. F1 to F17 refer to the first study's findings, O1 to O6 to the second's.
An independent review of the first draft is in the study's `evidence/review-sonnet.md`; this version takes its points
(see the study's deviation 4).

## Goal

- A machine with no harness-kit checkout gets the phase 21 hook set for Claude Code, Codex and OpenCode from one
  bootstrap command.
- The bootstrap uses the gateway login the machine already has for MCP.
- The clients come from the same image that answers the hooks.
- Nothing is installed or run unless it carries a valid signature made with a key the server never holds.
- Every hook fails open.
- Authentik is the only authentication, on every leg: client to gateway, and hooks-server to the OHS (G11.10).

## Shape (option E of the study)

- **The install bundle.** hooks-server serves it read-only under `/install/` (public path `/hooks/install/` behind
  the gateway).
  - CI builds it from the image's commit, signs it on protected tags before the image build, and bakes it into the
    image.
  - `manifest.json` lists every file with its sha256, the package version, a `serial` that only goes up, and a
    `not_after` date.
  - `manifest.json.sig` is an SSH signature (`ssh-keygen -Y sign`, namespace `harness-hooks-install`).
- **The bootstrap snippet**, about 10 lines kept in dotfiles and the README, does this in order:
  1. Runs the header helper.
  2. Fetches the manifest and its signature.
  3. Verifies the signature against the pinned `allowed_signers`.
  4. Fetches `install.sh` and checks its sha256 against the manifest.
  5. Only then runs `install.sh`.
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
- **A signed refresh** runs at most once a day, started at each harness's session start. It does the same checks. It
  refuses a lower serial or an expired manifest. For Claude it ends with `claude plugin update`.
- **Per-machine values stay local** in `~/.config/harness-hooks/client.env`: the hooks URL, the helper command with
  its identity argument, the env-claim pairs and the runtime path. No artifact carries a token or an identity (F12).
- Only the **eng hook set** is served. `WorktreeCreate` and `WorktreeRemove` are never served (F11).

## Owner decisions (2026-12-18, after the plan)

1. No fixed token anywhere. The OHS leg uses Authentik from the start (G11.10). `HOOKS_SERVER_OHS_TOKEN` is never
   created, and phase 21 deploys with Authentik only. The readers-first static-token option in Order is withdrawn.
2. G11.1 to G11.10 ship now as one harness-kit MR. Agents build it in parallel, each in its own worktree branch, merged
   into the integration branch `feat/g11-install-endpoint`. Two Sonnet reviews of the whole MR come before it is called
   ready. Tests are end to end only, through the real server.
3. Cross-repo parts of G11.10:
   - The eng-platform `OhsRoutes` JWT check and the ADR-0038 amendment go through the integration lead.
   - The k3s-homelab parts are one MR: the projected token volume, the issuer exposure, the egress, and the Authentik
     source and provider if k3s-homelab manages Authentik. Otherwise exact manual steps are written for the owner.
4. Settings: by default `install.sh` never writes `~/.claude/settings.json`; it prints the `extraKnownMarketplaces` and
   `enabledPlugins` lines. It writes settings only with an explicit `--claude-config-dir <dir>` that points at a test
   agent's config directory, which the acceptance checks use. This replaces the merge step in G11.6.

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
4. **The SSH signature is for integrity only.** It proves that the bundle came from the release pipeline unchanged.
   - It never grants access to anything.
   - The server never checks it, and the gateway does not know it.
   - `allowed_signers` is a public key, not a credential.
   - A valid signature with no valid JWT still gets `401` at the gateway.
5. **Server to server:** hooks-server to the projects-mcp OHS moves from the static caller token
   `HOOKS_SERVER_OHS_TOKEN` to an Authentik machine token. See G11.10 and study R-2026-12-18-02.

## Rules every item keeps

1. **Tests are end to end, through the real server** that `test/e2e/harness.ts` starts. They use real files in a temp
   `HOME`, a fake helper, stub `claude`/`codex`/`opencode` executables on `PATH` that record their arguments, a test
   signing key that the test makes, and a small proxy in the harness that strips `/hooks` as the gateway does. No unit
   tests.
2. **No per-request templating.** Every served byte is in the signed manifest.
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

- ADR 0006, "The server distributes its own clients, signed, and Authentik authenticates every caller". It cites both
  studies (R-2026-12-18-01, R-2026-12-18-02) and records:
  - option E and the rejected options;
  - the threat boundary: a compromised CI is outside it (F9);
  - the authentication rules 1 to 5 above as decisions: Authentik JWT on every client call, checked by the gateway;
    the server trusts only the gateway's identity headers; no static token, API key or second scheme for clients; the
    SSH signature is for integrity only and never for authentication; the OHS leg uses an Authentik machine token.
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

### G11.4 Build and sign the install bundle (M)

- **`packages/hooks-server/scripts/build-install.ts`** writes `install/`:
  - `manifest.json`: `version`, `serial` (`CI_PIPELINE_IID`), `commit`, `not_after` (build time plus 90 days), and
    `files` (path and sha256 of each).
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
  2. On protected tags only, `sign:install` adds `manifest.json.sig`, using a protected CI file variable.
  3. The image build copies `install/` into the image after that.
  4. Images from `main` carry an unsigned bundle, which `install.sh` refuses. Phase 21 deploys tag images only.
- **E2e tests:**
  - two builds of one commit with the same serial give byte-equal files;
  - two serials give different plugin versions;
  - every command in the plugin's `hooks.json`, run in exec form with `${CLAUDE_PLUGIN_ROOT}` set to the built
    directory (including a path with a space), posts a fixture through the real server and prints its answer;
  - the Codex template has no `WorktreeCreate`/`WorktreeRemove` and is identical for two serials.

### G11.5 Serve `/install/` (M)

- **Route.** `packages/hooks/src/endpoint` serves `GET` and `HEAD` on `/install/<path>` from `HOOK_INSTALL_DIR` (in
  the image: the baked `install/`). It serves only the paths in the manifest, plus the manifest and its signature.
- **Admission** (F17).
  - The identity check of `trusted-proxy` applies to `/install` as to `/hook`. The JSON content-type check applies to
    `POST` only.
  - The server reads no credential on either route.
  - `packages/hooks-server/src/config.ts`: `HOOK_ADMISSION=trusted-proxy` together with a set `HOOK_TOKEN` is a
    configuration error (exit 2), so no second scheme can be switched on beside the gateway (Authentication, rule 3).
- **Bundle check at start.** The server checks every file against the manifest. On a mismatch, or with no bundle, it
  logs one error and answers 404 on `/install`. `/hook` and `/healthz` keep working. CI verifies the bundle before the
  image build.
- **Headers.** `ETag` is the sha256, and `If-None-Match` gets 304. `cache-control: no-cache` on the manifest and its
  signature; `private, no-cache` on every file after the review (ETag and 304 keep it cheap).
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

- **Needs** `curl`, `ssh-keygen`, and `node` 22 or later or `bun`. If one is missing, it stops before it writes
  anything and says which. It records the runtime's absolute path as `HOOK_RUNTIME`.
- **Flags:**
  - `--url <https base>`, required. `https://` is mandatory except on loopback, and curl never follows redirects.
  - `--identity <id>` and `--helper <cmd>` (default `mcp-gateway-headers`). Both are refused if they contain a
    newline.
  - `--harness claude,codex,opencode` (default: those found on `PATH`).
  - `--allowed-signers <file>` (default `~/.config/harness-hooks/allowed_signers`).
  - `--apply` (without it, the script prints what it would do), `--check`, `--rollback`, `--refresh`,
    `--allow-downgrade`.
- **Steps:**
  1. Take a lock (a `mkdir` lock in the state directory).
  2. Run the helper and turn its JSON into a `0600` curl header file in a private temp directory, removed on exit.
  3. Verify the manifest signature (namespace `harness-hooks-install`).
  4. Refuse an expired manifest, and a serial lower than the installed one unless `--allow-downgrade`.
  5. Download each file and check its sha256.
  6. Write `versions/<serial>/`, swap `current`, and keep the previous version.
  7. Write `client.env`.
  8. Wire each harness (see Shape). The Claude merge uses the recorded runtime to edit JSON: it writes a temp file and
     renames it, and only when `~/.claude/settings.json` is a regular file and the keys are absent. Otherwise it
     prints the block, for dotfiles or for `/etc/claude-code/managed-settings.d/harness-hooks.json`.
  9. For Codex, print the `/hooks` approval step.
- **`--check`** compares the installed files with the signed manifest, reports a no-runtime marker, and compares
  Claude's enabled plugin version. It exits non-zero on any difference.
- **E2e tests** (real server through the proxy, temp `HOME`, stub harnesses, fake helper, test key):
  - The bootstrap snippet runs end to end. A tampered `install.sh` is refused before it runs.
  - A fresh install wires all three harnesses. The installed Codex command posts a fixture through the real server
    and prints its decision.
  - A second run writes nothing ("unchanged").
  - These are refused with nothing written: a tampered file; a wrong signature; a wrong namespace; a missing
    `allowed_signers`; an unsigned bundle; an expired manifest; a lower serial.
  - An `allowed_signers` with two keys accepts a bundle signed by either.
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

### G11.8 Signed refresh (M; needed before phase 21)

- **Triggers.** `run-shim.sh`, on `SessionStart` for Claude and Codex, and the OpenCode plugin on `setup`, start
  `current/install.sh --refresh --apply --quiet`. Each does this at most once in 24 h (a stamp file).
- **Fully detached.** The refresh runs under `setsid` if present, else `nohup`, with stdin, stdout and stderr on
  `/dev/null`. It takes the install lock and gives up if the lock is held.
- **Checks.** It uses the same signature, expiry and serial checks as G11.6. On any failure `current` stays as it is.
  This follows TUF and the cadence of Chrome and OpenCode (F13, F14).
- **Claude.** After a swap, it runs `claude plugin update harness-hooks@harness-hooks` if `claude` is on `PATH`.
- **E2e tests:**
  - With the server on serial 2, a SessionStart through the installed shim leads to `current` = v2 within the test
    timeout.
  - The SessionStart answer is read through a pipe to EOF in under the shim's own timeout, so the child does not hold
    the pipe.
  - Each of these leaves `current` on v2: a later run against serial 1; a tampered bundle; an expired manifest.
  - Two sessions starting together start one refresh.

### G11.9 Docs and dotfiles hand-off (S)

- **README:**
  - the bootstrap snippet;
  - `allowed_signers`;
  - key rotation: dotfiles carry the old and the new key, with `valid-after`/`valid-before`, because a refresh cannot
    change `allowed_signers`;
  - rollback: release the old code as a new tag, which gives a higher serial, or run `install.sh --rollback` on one
    machine;
  - the trust boundary (F9).
- The old `scripts/install.ts claude|codex|opencode` stays, documented as the developer install (loopback or socket,
  from a checkout).
- Tests: none (documentation).

### G11.10 Authentik machine token for the OHS leg (M; needs eng-platform's ADR-0038 amendment)

Study R-2026-12-18-02 found this feasible with no static secret: Authentik's `client_credentials` grant accepts a
projected Kubernetes service-account token as `client_assertion`.

- **hooks-server**, a token source shared by the policy client (`src/policy/provider.ts`) and the usage sink
  (`src/usage/sink.ts`):
  - Settings: `HOOK_POLICY_AUTH=authentik|static` (`static` only for the one readers-first release),
    `HOOK_POLICY_TOKEN_URL` (Authentik's `/application/o/token/`), `HOOK_POLICY_CLIENT_ID`, and
    `HOOK_POLICY_ASSERTION_FILE` (the projected token path).
  - It reads the assertion file on every token request, because the kubelet rotates it.
  - It posts `grant_type=client_credentials` with `client_assertion_type` and `client_assertion`.
  - It caches the access token until 60 s before `exp`, and lets one request at a time fetch a new token.
  - On a `401` from the OHS it drops the cache and retries once.
  - It sends `Authorization: Bearer <token>` and `x-eng-internal-caller`, and never `x-eng-internal-token` in
    `authentik` mode.
  - A token failure is a policy failure: the last good policy, or no rules, and the hook answers as today (fail-open).
  - The token and the assertion are never logged.
- **E2e tests (real server, a fake Authentik token endpoint that signs JWTs with a test key, the existing fake policy
  service):**
  - the OHS sees a bearer JWT and the caller header, and no static token;
  - 20 hook calls cause one token request;
  - a token near `exp` is refreshed before use;
  - a rewritten assertion file is used for the next token request;
  - a `401` from the OHS gives exactly one new token request and one retry;
  - with the token endpoint down, hooks answer within the shim's budget with the last good policy;
  - the assertion never reaches the OHS, and no log line holds a token;
  - `HOOK_POLICY_AUTH=authentik` with a missing setting stops the server at start (exit 2).
- **Outside harness-kit**, listed so that the owner can schedule it:
  - eng-platform: amend ADR-0038 and teach phase 05 `OhsRoutes` to accept an Authentik JWT (issuer, audience, JWKS
    cached by `kid`, `exp`). The caller id comes from a verified claim, and the allow-list per caller stays. Static
    tokens are accepted for one release, then removed.
  - k3s-homelab:
    - a projected service-account token volume in the hooks-server Deployment;
    - the cluster's service-account issuer exposed to Authentik (OIDC discovery or JWKS);
    - NetworkPolicy egress from hooks-server to Authentik;
    - after the switch, delete `HOOKS_SERVER_OHS_TOKEN` from Infisical and the template.
  - Authentik: a generic OAuth source on the cluster issuer, and an OAuth2 provider for the OHS audience with that
    source as a Federated OIDC Source and a scope mapping that puts the service-account subject in a claim.
  - The gateway: no change. This leg does not pass through it (R-2026-12-18-02, O3 and O4).
- **Acceptance (operator):** the OHS rejects the old static token after the switch. A policy lookup works with only the
  projected token. `grep HOOKS_SERVER_OHS_TOKEN` in k3s-homelab finds nothing.

### Later, on request (not sized)

- **Gemini CLI or Antigravity, Cursor, pi:** one config writer each in `install.sh`. Cursor first needs a primary read
  of its hooks contract.
- **A URL marketplace for a managed Claude fleet** (F4), with the helper declared in managed settings.
- **Codex managed hooks through its configuration server**, if the gateway can do its OAuth flow.
- **An offline maintainer signing key** (study open question 6).
- **A local relay for `http` hooks**, if the phase 21 stop rule (median hook time over 500 ms) fires.

## Order

```text
G11.1 ─┬─ G11.2 ─┐
       └─ G11.3 ─┴─ G11.4 ── G11.5 ── G11.6 ─┬─ G11.7 ─┬─ G11.9 ── (phase 21 local step)
                                             └─ G11.8 ─┘
G11.10 (independent; with eng-platform's ADR-0038 amendment and phase 05) ── switch the OHS leg ── delete HOOKS_SERVER_OHS_TOKEN
```

G11.2 and G11.3 can run in parallel, and so can G11.7 and G11.8. G11.4 needs G11.2, because the bundled shim must
read `client.env`. G11.10 runs beside the others. Phase 21 may go with the per-caller static token for the one
readers-first release that ADR-0038 already plans, and switch as soon as `OhsRoutes` accepts Authentik JWTs. Whether
phase 21 waits for the switch instead is the owner's call. Total: 4 S, 5 M and 1 L, about 4 weeks for one person
(estimate).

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
  - a test bundle with one changed byte;
  - an unsigned `main` image's bundle;
  - an expired manifest.
- **A6 Update.** A new tag reaches all three harnesses through the refresh within one day, or at once with
  `install.sh --refresh --apply`. Claude Code reports the new plugin version. The server log shows the new
  `client_version`, and `client_skew` goes back to false.
- **A7 Speed.** The median hook time from the usage rows is under 500 ms (phase 21's stop rule).
- **A8 Authentik only.** Through the gateway:
  - `POST /hooks/hook/claude` and `GET /hooks/install/manifest.json` with no token, with an expired token, and with a
    static string as bearer all get `401` from the gateway;
  - the same with a valid signature file but no JWT also gets `401`;
  - a request that skips the gateway (from a pod that the NetworkPolicy does not allow) cannot connect;
  - the hooks-server Deployment has no `HOOK_TOKEN`.

## What phase 21's local step becomes

The current text says: "Local: the harness-kit installer writes `command` hooks for SessionStart, SubagentStart,
PreToolUse on `Agent|Bash`, PostToolUse on `Agent` and SubagentStop. Each runs the shim with the header helper (G1)."
That step needs a checkout and Bun on each machine (F1). It does not cover Codex or OpenCode behind the gateway (F2).

Proposed replacement, for the eng-platform owner to apply in `plan.md` section 21 and the phase 21 spec:

- **Local:**
  - Put the harness-kit `allowed_signers` line and the bootstrap snippet in dotfiles.
  - Run the bootstrap once per machine with `--url https://<gateway>/hooks --identity <identity> --apply`.
  - It installs the eng hook set, verified, for every harness it finds: Claude Code as a local plugin, Codex through
    `hooks.json` (approve once in `/hooks`), and OpenCode through its plugin loader.
  - Each client uses the MCP header helper. The launcher still sets `ENG_PROJECT` and `ENG_AGENT_ROLE`.
  - The clients refresh themselves, signed, at most daily. No harness-kit checkout and no hand merge.
- **Authentication:** Authentik everywhere, as in this plan's Authentication section. Every client call carries the
  helper's JWT and the gateway checks it. hooks-server trusts only the gateway's identity headers. No static token or
  second scheme exists for clients, and the SSH signature is for integrity only.
- **Depends on:** harness-kit G1 to G9 and G11.1 to G11.9. G11.10 is for the OHS leg (see Order).
- **k3s-homelab additions:**
  - deploy only semver tag images (already the spec's rule), because only they carry a signed bundle;
  - the `/hooks` route passes `GET` and `HEAD` for `/hooks/install/*` under the same JWT policy, and maps them to the
    server's `/install/`. Check this against the phase 04 template; it is not verified here.
  - the hooks-server Deployment sets `HOOK_ADMISSION=trusted-proxy` and no `HOOK_TOKEN`;
  - for G11.10: the projected token volume, the issuer exposure and the egress to Authentik. `HOOKS_SERVER_OHS_TOKEN`
    is removed after the switch.
- **Operator checks:** add A1, A3, A4, A5 and A8 to the two existing checks, and the G11.10 acceptance after the
  switch.
- **Unchanged:**
  - no hook sets `onFailure: "block"`;
  - the shim times out at 5 s and prints `{}`;
  - the stop rules stay.

## Risks

- **R-G11-1: a compromised repository or CI pipeline signs malicious clients** (F9). The signature does not cover this.
  - Mitigation: protected tags and a protected file variable for the key.
  - Accepted for a one-operator lab. An offline maintainer key is the upgrade.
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
  - The expiry limits what a fresh machine accepts, but it does not force an update on an installed one.
- **R-G11-6: Authentik is on the policy path** once G11.10 lands.
  - Mitigation: the cached machine token (up to its lifetime), the last good policy, and fail-open hooks.
  - If Authentik is down for longer than the token lifetime, policy lookups fail open. That shows as usage rows with no
    rule ids (phase 21 R11).
