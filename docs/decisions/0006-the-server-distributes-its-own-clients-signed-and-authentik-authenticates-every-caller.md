# The server distributes its own clients, signed, and Authentik authenticates every caller

Status: **accepted** (owner decisions recorded 2026-12-18 in [plan G11](../plans/g11-install-endpoint/plan.md), "Owner decisions" and
"Authentication"). Amends nothing; it adds to [ADR 0003](0003-the-server-observes-and-never-blocks-on-its-own.md), whose clients stay
passive.
Amended on 2026-12-18 by [ADR 0007](0007-one-authentik-login-per-person-a-local-agent-holds-the-token.md): the client's token comes from
the local agent after one login, and not from the header helper (rules 1 and 3 under "Authentication"). The helper is kept only for the
developer install.
Amended on 2026-12-18 by the owner: the hooks-server to OHS leg forwards the caller's identity and hooks-server has no login of its own
(rule 5 below). That supersedes the machine-token decision this ADR first recorded (G11.10) because tenancy is the boundary.
Evidence: [install endpoint study](../research/studies/2026-12-18-g11-install-endpoint/README.md) (R-2026-12-18-01, confidence: medium), and
[Authentik for the hooks-server to OHS leg](../research/studies/2026-12-18-ohs-caller-auth/README.md) (R-2026-12-18-02, confidence: medium;
concluded and unchanged: it found a machine token feasible, and the owner chose otherwise).

## Context and Problem Statement

Hook clients reach a machine only through a checkout and a hand-run installer (`scripts/install.ts`). A machine with no checkout, and
Codex or OpenCode behind the gateway, get nothing. The owner wants one bootstrap command per machine that installs the phase 21 hook set
for Claude Code, Codex and OpenCode, using the gateway login the machine already has for MCP, and with the clients coming from the same
image that answers the hooks.

Serving code to every agent machine makes the server a code-distribution point. Whatever the route serves runs on each machine at the next
install or update. The question is how the bytes are trusted, and how each caller proves who it is.

## Considered Options

The study scored eight options with the same criteria. Option E was the only one that reaches every harness with the credential each machine
already has, and keeps the clients in step with the server.

- **A. Claude through a URL marketplace.** Rejected for now. The catalogue and the zips would sit on the server, and the helper would run
  inside Claude on every background refresh. No signature covers that code (F4, F9). Kept for a later managed fleet, where managed settings
  declare the marketplace and its helper.
- **B. Native channels only** (Codex, Gemini and pi from git, OpenCode from npm). Rejected: each machine would need a GitLab credential besides
  the gateway login, and the built artifacts would live apart from the image.
- **C. One package** (`bunx` or a compiled binary, 109 MB per platform). Rejected: nothing tells a client that a new version exists, versions
  drift from the server, and registry access is a second credential.
- **D. Dotfiles only** (today's path). Rejected as the install route: it needs a checkout on each machine. Dotfiles keep their role: the
  public `allowed_signers` line and the bootstrap snippet.
- **`http` hooks instead of the shim.** Rejected: no harness refreshes a rotating JWT for a hook, so the token expires inside a session.
- **`mcp_tool` hooks through the MCP route.** Rejected for now: Claude skips them at `SessionStart` and refuses an unreadable `PreToolUse`
  answer, and hooks-server would have to speak MCP.
- **A local relay daemon** on each machine. Kept as a follow-up, if the phase 21 stop rule (median hook time over 500 ms) fires.
- **E. Chosen.** The server serves a read-only, signed install bundle under `/install/`. A bootstrap verifies the signature, then runs
  `install.sh`, which wires each harness it finds.

## Decision Outcome

**The server serves its own clients as a signed, read-only bundle, and every client call on every route authenticates with an Authentik JWT
that the gateway checks. No other scheme exists for clients. On the server-to-server leg, hooks-server forwards the caller's identity to the
OHS and has no login of its own.**

### Distribution (option E)

1. **The bundle is built from the image's commit and signed before the image is built.** `build-install` writes `manifest.json` (every file
   with its sha256, the package version, a `serial` that only goes up, the commit, and a `not_after` date 90 days after the build). CI
   signs it with `ssh-keygen -Y sign` (namespace `harness-hooks-install`) on protected tags only. Images from `main` carry an unsigned
   bundle, which `install.sh` refuses. Phase 21 deploys tag images only.
2. **hooks-server serves the bundle read-only.** `GET` and `HEAD` on `/install/<path>` answer only the paths in the manifest, plus the
   manifest and its signature. There is no upload path and no per-request templating: every served byte is in the signed manifest.
3. **`install.sh` verifies before it writes.** It verifies the signature against a pinned `allowed_signers` (principal
   `harness-hooks-release`), refuses an expired manifest and a lower serial, checks each file's sha256, and only then installs into
   `~/.local/share/harness-hooks/versions/<serial>/`. Every write is a temp file plus a rename.
4. **The Claude Code install is a directory marketplace, not a URL marketplace.** It points at `current/claude-marketplace`. No helper runs
   inside Claude, and Claude never fetches code from the server.
5. **A signed refresh runs at most once a day** (a stamp file), started at each harness's session start, fully detached. It does the same
   checks and leaves `current` unchanged on any failure.

### Owner decisions (2026-12-18)

- **No fixed token anywhere.** No static token, API key, basic auth or signed URL on any route. `HOOK_POLICY_TOKEN` and the
  `x-eng-internal-token` header do not exist in hooks-server. A set `HOOK_POLICY_TOKEN` stops the server at start with exit 2 that names the
  setting. There is no static-token release first, and phase 21 deploys with no static token.
- **Tenancy is the boundary on the OHS leg (2026-12-18, supersedes G11.10).** hooks-server has no Authentik token source, no
  `client_credentials`, no scope and no token of any kind for the OHS. It forwards the person's identity (rule 5).
- **Settings are printed, not written, by default.** `install.sh` never writes `~/.claude/settings.json` by default. It prints the
  `extraKnownMarketplaces` and `enabledPlugins` JSON. It writes Claude settings only with an explicit `--claude-config-dir <dir>`, and then
  only when that file is absent or a regular file without those keys.
- **One merged MR.** G11.1 to G11.9 ship as one harness-kit MR, built in parallel and merged into the integration branch
  `feat/g11-install-endpoint`. Tests are end to end, through the real server, and nothing else.

### Authentication: Authentik everywhere

1. **Every client call carries an Authentik JWT, and the gateway checks it.**
   - This covers `POST /hooks/hook/<harness>` from the shim and the OpenCode plugin, and every `GET`/`HEAD /hooks/install/*` from the
     bootstrap, `install.sh` and the refresh.
   - The token comes from the header helper (`mcp-gateway-headers <identity>`, Authentik `client_credentials`), the same helper the MCP
     entries use. The shim caches it until 30 s before `exp`.
   - The gateway checks issuer, audience, signature and expiry. It writes `x-eng-uid`, `x-eng-user`, `x-eng-groups` and `x-eng-locale`,
     and replaces any copy the client sent.
2. **hooks-server trusts only the gateway's identity headers.** It runs with `HOOK_ADMISSION=trusted-proxy`, and a NetworkPolicy allows
   ingress from the gateway only. It never reads `Authorization` and never verifies a token itself. The gateway drops the header before
   it forwards the request (agentgateway default; study R-2026-12-18-02, O5). In `trusted-proxy` mode a set `HOOK_TOKEN` is a
   configuration error (exit 2).
3. **No second scheme for clients.** `client.env` has no token key, and the shim never sends `HOOK_TOKEN` when a header helper is
   configured. `HOOK_TOKEN` remains only for the loopback developer install of `scripts/install.ts`, which never runs behind the gateway.
4. **The SSH signature is for integrity only.** It proves that a bundle came from the release pipeline unchanged. It never grants access.
   The server never checks it, and the gateway does not know it. `allowed_signers` is a public key, not a credential. A valid signature
   with no valid JWT still gets `401` at the gateway.
5. **Server to server: the OHS leg forwards the caller's identity, and hooks-server has no login.**
   - The gateway has logged the person in and written `x-eng-uid`, `x-eng-user`, `x-eng-groups` and `x-eng-locale`. hooks-server forwards
     those to the projects-mcp OHS, with the project in the body, as an internal call named by the plain header
     `x-eng-internal-caller: hooks-server`. The usage report carries the caller name, and each record names its person.
   - The call never carries `authorization` or `x-eng-internal-token`. There is no token source, no `client_credentials`, no scope and
     no static token (`HOOK_POLICY_TOKEN`, `HOOK_POLICY_TOKEN_URL`, `HOOK_POLICY_CLIENT_ID`, `HOOK_POLICY_ASSERTION_FILE` and
     `HOOK_POLICY_TOKEN_SCOPE` do not exist; the first is refused with exit 2).
   - The boundary is the tenancy: the OHS is reachable only from hooks-server (a NetworkPolicy), and hooks-server takes the identity only
     from the gateway (`trusted-proxy`, ingress from the gateway only). The caller name identifies the service and is not a credential.
   - This replaces the machine-token decision first recorded here (G11.10, study R-2026-12-18-02). The eng-platform `OhsRoutes` change and
     the k3s-homelab NetworkPolicy are outside this repository; `HOOKS_SERVER_OHS_TOKEN` is never created.

### Threat boundary

The signature defends against a compromised **server, cluster or registry**: the route is read-only, the bundle is baked in at build time,
and the install refuses anything that does not verify against a key pinned outside the server (F9).

It does **not** defend against a compromised **repository or CI pipeline**. Whoever can make a protected tag can sign any client, and the
signing key is a protected CI file variable. This is accepted for a one-operator lab. An offline maintainer signing key is the upgrade
(study open question 6, not scheduled).

### Consequences

- Good: a machine with no checkout gets the three harnesses from one command. The clients stay in step with the server image. No secret
  is written to any installed file, and the only credential a machine holds is the one it already has for MCP.
- Good: a valid signature without a JWT is refused at the gateway, so the signature never acts as a credential.
- Cost: hooks-server now serves files, in addition to answering hooks.
- Cost: every client changes only when the refresh runs, at most daily, or by hand. A blocked refresh leaves a machine on an old version;
  `client_skew` in the server log shows it.
- Cost: a fresh machine accepts any signed bundle that has not expired, so the manifest needs an expiry.
- Cost: Codex needs one `/hooks` approval per machine, and the Codex `hooks.json` must stay byte-stable across versions.
- Good: hooks-server holds no credential for the OHS. No token source, no rotation, no Authentik egress from the server.
- Cost: the OHS trusts the forwarded identity and the network. Any pod that can reach the OHS can name any person, so the NetworkPolicy
  (OHS ingress from hooks-server only, hooks-server ingress from the gateway only) is the control, and the operator checks it.
- Not covered: a compromised repository or CI (above); the Claude plugin cache when Claude runs without the network (it loads installed
  plugins from its cache).

### Rules the clients keep

- Fail open everywhere. A hook, the loader and the refresh never block and never print anything but the hook's answer.
- The install log is an allowlist (ADR 0004): an install request logs the file label and the version, never a header.
- A harness config that differs from what the installer would write is printed, and never overwritten.

### Confirmation

The decision holds if the acceptance checks in [plan G11](../plans/g11-install-endpoint/plan.md) pass on real harnesses before phase 21's go:

- **A1** a fresh `HOME` with no checkout is wired for Claude Code, Codex and OpenCode, and `install.sh --check` exits 0;
- **A2** policy works through the gateway with the installed client;
- **A3** with hooks-server at 0 replicas, every session starts and each hook answers `{}` within 5 s;
- **A4** no `eyJ` JWT is found in any installed file, `client.env`, the plugin cache or the settings;
- **A5** a tampered bundle, an unsigned `main` bundle and an expired manifest are refused, and the installed version keeps working;
- **A6** a new tag reaches all three harnesses, and `client_skew` goes back to false;
- **A7** the median hook time is under 500 ms;
- **A8** through the gateway, `POST /hooks/hook/claude` and `GET /hooks/install/manifest.json` with no token, an expired token, a static
  string as bearer, or a valid signature file with no JWT all get `401`; a request from outside the NetworkPolicy cannot connect; and the
  hooks-server Deployment has no `HOOK_TOKEN`.

The e2e tests in `packages/hooks-server/test/e2e/` cover the server and the install path with the real server, a test signing key and a
prefix-stripping proxy that plays the gateway's part.
