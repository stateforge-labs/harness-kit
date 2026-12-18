# One Authentik login per person; a local agent holds the token

Status: **accepted** (owner decision of 2026-12-18, option A, recorded in the [G12 interface contract](../plans/g12-login-agent/contract.md)).
Amends [ADR 0006](0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md) in one place: the client's
token comes from the local agent and not from the header helper (its "Authentication" rules 1 and 3). The rest of ADR 0006 stands.

Evidence: read-only verification of Authentik 2026.11.0 and of the gateway's JWT policy, accessed 2026-12-18 (summary below), and the
changes to the device flow made the same day ([the record](../plans/g12-login-agent/authentik.md)). Confidence: medium. One fact that the
design needs is still not confirmed on the live provider (refresh-token rotation); the other two are done. See Confirmation.

## Context and Problem Statement

The G11 install gave every client a header helper (`mcp-gateway-headers <identity>`, an Authentik `client_credentials` token) and wrote the
helper and the identity into `client.env`. The owner rejected that on 2026-12-18. The person should log in once, and then the hooks of
Claude Code, Codex and OpenCode should work. Nothing is set by hand: no helper, no identity in `client.env`, no token or secret written
by hand.

Two facts shape the answer. A hook runs for well under a second, but a session can run for hours. Authentik access tokens live 1 hour
(`access_token_validity = hours=1` on the `mcp-gateway` provider), so something has to refresh them, and a hook must not wait for a login.

## Considered Options

- **A. The header helper of G11** (`mcp-gateway-headers <identity>`, `client_credentials`). Rejected by the owner: the identity sits in
  `client.env`, a helper has to be set up by hand, and the token is a machine token, not the person's login.
- **B. The harness's own MCP route.** Claude's `mcp_tool` hooks go through the gateway's MCP route. Rejected, as in ADR 0006: Claude skips
  them at `SessionStart` and refuses an unreadable `PreToolUse` answer, and hooks-server would have to speak MCP.
- **C. Token exchange (RFC 8693) at the gateway.** Authentik 2026.11 supports it as a product feature. It is not enabled on `mcp-gateway`
  (the advertised grants have no `token-exchange`). It needs the provider bound to an application, a trusted subject-token source, and
  an unconfirmed public-client behaviour. It is not needed now: the gateway already accepts `mcp-gateway` tokens. Exchange is kept for a
  later service that needs a different audience.
- **D. Reuse the existing provider and run the device flow, with a local agent. Chosen.**

## Decision Outcome

**One person logs in once with Authentik. A local agent on the machine holds the access token in memory and refreshes it. The hooks ask the
agent for the token. No token, identity or helper is written to any installed file.**

1. **Reuse the `mcp-gateway` provider.** It is public, uses PKCE S256, and issues tokens that the gateway already accepts (issuer
   `<authentik>/application/o/mcp-gateway/`, audience `mcp-gateway`). No new provider and no gateway change.
2. **Login.** `harness-hooks login` runs the device authorization grant (RFC 8628) first: it prints a verification URL and a user code,
   then polls. `--browser` uses the authorization code grant with PKCE S256 and a one-shot listener on `127.0.0.1:<free port>/callback`
   (the redirect pattern the provider allows). The bootstrap runs the device flow itself on the first install.
3. **The agent.** `harness-hooks agent` keeps the access token in memory only. It listens on a unix socket, `agent.sock` (mode 0600), in a
   socket directory that is 0700 and owned by the user. It refreshes when the access token has under 120 s left, and exits after
   `HOOK_AGENT_IDLE_S` (default 28800 s) with no request. The shim starts it detached when the socket is absent.
4. **The refresh token is stored once.** In the OS keyring when the tool exists and a store and lookup round trip works (`secret-tool` on
   Linux, `security` on macOS). Otherwise in a 0600 file in a 0700 directory under the config dir, as `gh` does. Each refresh stores the
   refresh token that the server returns, because rotation is not confirmed.
5. **The tokens are not spread.** The access token goes to the gateway as `authorization: Bearer <token>` and nowhere else. It is never
   written to disk, never logged, never printed. The refresh token is never printed and never in `client.env`.
6. **Fail open.** A hook never blocks or fails because of the login. With no agent or no token, the hook answers its fallback (`{}` or the
   harness's fail-open answer) and shows one notice per session. The notice is `harness-hooks: not logged in; run 'harness-hooks login'` when a
   login helps (the person is not logged in, or the provider refused the stored login); for any other cause (the agent cannot be reached, the
   URL is not https, a timeout, an outage at the provider) it is `harness-hooks: login unavailable (<reason>)`, because "log in" would not help.
   On a 401 or 403 from the server, the shim sends `forget` to the agent, and the next call refreshes.
7. **Settings.** `client.env` keeps only the issuer and the client id (`HOOK_AUTH_ISSUER`, `HOOK_AUTH_CLIENT_ID`, `HOOK_AUTH_SCOPE`).
   `install.sh` writes the issuer. The process environment may still set `HOOK_HEADERS_HELPER`, for the developer install only.

### Evidence summary

Sources, all accessed 2026-12-18. Live checks were read-only (version, discovery document, provider 34, brand settings).

- Authentik documentation: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/ (public clients use authorization code with PKCE;
  `offline_access` must be requested and mapped; the refresh token can rotate, depending on the provider's configuration).
- Device grant: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/device_code/ (no default device flow ships; it is made with a
  `Stage Configuration` flow that requires authentication and is set as the brand's default code flow).
- Token exchange: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/token_exchange/ (supported; delegation needs 2026.8 or later).
- Live (Authentik 2026.11.0): the discovery document lists the `device_code`, `authorization_code` and `refresh_token` grants,
  `code_challenge_methods_supported` `[plain, S256]`, and the `offline_access` scope. `mcp-gateway` is public, with access tokens for 1 h and
  refresh tokens for 30 d. Token exchange is not enabled on `mcp-gateway`. The read-only check found no device flow on the brand; it was
  created the same day (see the record linked above).
- The gateway's JWT policy checks issuer, audience `mcp-gateway`, signature (JWKS) and expiry, and requires `exp` and `sub`.
- Keyring precedent: `gh` uses the OS keyring with a plain-text file fallback (https://cli.github.com/manual/gh_auth_login). `gcloud` keeps
  its credentials in files under its config directory (https://docs.cloud.google.com/sdk/docs/authorizing). Vault Agent keeps its cache in
  memory (https://developer.hashicorp.com/vault/docs/agent-and-proxy/agent/caching/persistent-caches).
- Headless Linux: `secret-tool` needs a Secret Service on the session bus. On the verification host none was installed, so the file
  fallback is the expected path there. Search snippets only, not tested: https://wiki.archlinux.org/title/GNOME/Keyring.

### Threat boundary

The 0600 refresh-token file is as strong as the user's own account. Anyone who can read it, while the refresh token is valid (30 days on provider 34),
can get tokens for the gateway. `harness-hooks logout` stops the agent (it finishes a refresh in flight first) and then deletes the stored
token, so a rotation that was in flight cannot write it back. The gateway's JWT check is the only authentication, as in ADR 0006.

What the clients check, and why:

- **Where the token goes.** The shim and the OpenCode plugin ask the agent for a token only when `HOOK_URL` is `https`, or `http` on
  `127.0.0.1`, `localhost` or `[::1]`. Any other URL is treated as "no token": no call to the agent, nothing sent, and one notice
  (`harness-hooks: login unavailable (insecure_url)`). The process environment wins over `client.env`, so a mistyped or injected `HOOK_URL`
  would otherwise have sent the person's own login in the clear.
- **The issuer.** The agent's `set` request takes an issuer only when it is `https` (or loopback); the CLI and the agent apply the same
  rule to `HOOK_AUTH_ISSUER`. The discovery document must name an `issuer`, and it must match.
- **Redirects.** Every request to the identity provider (discovery, device authorization, token) uses `redirect: "error"`. A 307 or 308 would
  send the refresh token or the device code to the redirect target again, including one on `http`.
- **The macOS keychain.** `security add-generic-password -w <secret>` would put the refresh token in argv, where any process of the same user
  can read it with `ps`. The agent runs `security -i` and writes the command on stdin, with the secret hex-encoded (`-X`), so it is never in
  argv (as `secret-tool` on Linux already takes it on stdin).
- **One agent per socket.** A relative `XDG_RUNTIME_DIR` is ignored everywhere (the agent, the shim, the plugin and `install.sh`), so all of them
  name the same directory. A stale start lock is taken over with one `rename` (one process wins), and an agent holds `listen.lock` while it
  removes a stale socket and listens, so a second agent can never unlink the live socket of a first. Before each refresh the agent reads the
  store and uses a refresh token that another process put there, so two agents (different socket directories, one store) do not present an
  old token after the other rotated it.
- **After a swap.** `install.sh` stops a running agent after it swaps `current` (and after a rollback), so the next hook starts the agent of the
  new bundle. The agent finishes a refresh in flight before it exits.

### Environment: what the clients read, and the test seams

The clients read the process environment, and `client.env` only for the keys it may carry (`HOOK_URL`, `HOOK_AUTH_ISSUER`,
`HOOK_AUTH_CLIENT_ID`, `HOOK_AUTH_SCOPE`, `HOOK_RUNTIME`, `HOOK_SHIM_ENV_HEADERS`, `HOOK_SHIM_TIMEOUT_MS`, `HOOK_PLUGIN_TIMEOUT_MS`). The
process environment wins. That makes the process environment a trust boundary: anything that can set it for a client (a project-level
`env` block in the harness settings, for instance) is as strong as the user.

- `HOOK_AGENT_ENTRY` (a program the shim runs instead of the installed agent) and `HOOK_AUTH_POLL_SCALE` (scales the device flow's waits) are
  **test seams**. They are ignored unless `HOOK_TEST_SEAMS=1` is also set, and `HOOK_KEYRING_TOOL=security` (runs the macOS keychain code
  on Linux) the same. None of the three can be set from `client.env`. A project-level `env` block must not set any of them, nor
  `HOOK_HEADERS_HELPER` (a command the shim runs, for the developer install only, as in ADR 0006).
- `HOOK_TOKEN_STORE=file|keyring` is a setting, not a seam: it picks one of the two safe stores (it cannot make the agent less safe than the
  file store) and works without `HOOK_TEST_SEAMS`.
- `HOOK_AGENT_IDLE_S`, `XDG_RUNTIME_DIR`, `TMPDIR` and the `XDG_*` directories are read as usual; a relative `XDG_RUNTIME_DIR` is ignored.

The bundle still contains the seams, because the same files run in the tests. The gate is the second variable, not a build flag; it is the
same level of trust as `HOOK_HEADERS_HELPER`, and it is documented here so nobody sets them in a shared settings file.

### Consequences

- Good: one login per person. Later the hooks use the agent, and the person does not handle a token.
- Good: no change to the gateway and no new provider. The tokens are the ones the gateway already accepts.
- Good: no identity and no helper in `client.env`, and no token in any installed file.
- Cost: the device grant depends on a flow that is set as the brand's default code flow and on a grant on the `mcp-gateway` provider. Both
  were made on 2026-12-18 (device flow enabled 2026-12-18; a device request answers 200 with `expires_in` 300 and `interval` 5, so the
  person has 5 minutes). They are not in the blueprint yet (k3s-homelab MR !1785 records them); until they are, a blueprint apply could
  remove them and `login --browser` is the way in.
- Cost: on a headless Linux machine the refresh token is in the 0600 file, not in a keyring, unless a Secret Service is set up.
- Cost: a logged-out person's hooks do nothing except print one notice. Under fail-open, policy is not enforced for them until they log in.
- Cost: each machine runs one agent process per user, with a socket and a bundle file.
- Cost: refresh-token rotation is unconfirmed. The agent stores whatever comes back, so either behaviour works, but it is not verified.

### Rules the clients keep

- Fail open everywhere, as in ADR 0006. The agent, the login and the shim never block a hook and print nothing but the hook's answer.
- The log is an allowlist (ADR 0004). A login or an agent request logs an event label and a result, never a token or a header.
- The access token and the refresh token never appear in a file except the refresh-token file, and never in an installed file, `client.env`
  or the settings.

### Confirmation

The decision holds if these pass:

- the G12 end-to-end tests, through the real server and the fake Authentik (device flow, PKCE fallback, refresh and rotation, the agent socket
  and its modes, the notice, and no token in any file or log);
- on the live provider, done on 2026-12-18: (1) a device flow is created and set as the brand's default code flow; (2) a device request with
  `client_id=mcp-gateway` is accepted (the grant is added to provider 34; the answer is 200 with `expires_in` 300);
- on the live provider, **not yet confirmed**: (3) the refresh-token rotation on provider 34 (it needs a person to log in). The agent stores
  whatever comes back, so either behaviour works. A full device login with a person has not been run either;
- on the gateway: a route for the hooks exists. No `/hooks` route exists today (see the G11 install acceptance checks).

## Documentation

- [ADR 0006](0006-the-server-distributes-its-own-clients-and-authentik-authenticates-every-caller.md): the install bundle and the
  rest of the Authentik rules.
- [Architecture, Clients](../architecture.md#clients): the agent and the login, and the client config keys.
