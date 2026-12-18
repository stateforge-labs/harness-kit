# One Authentik login per person; a local agent holds the token

Status: **accepted** (owner decision of 2026-12-18, option A, recorded in the [G12 interface contract](../plans/g12-login-agent/contract.md)).
Amends [ADR 0006](0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md) in one place: the client's
token comes from the local agent and not from the header helper (its "Authentication" rules 1 and 3). The rest of ADR 0006 stands.

Evidence: read-only verification of Authentik 2026.11.0 and of the gateway's JWT policy, accessed 2026-12-18 (summary below). Confidence:
medium. Three facts that the design needs are not yet confirmed on the live provider; they are listed under Confirmation.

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
   harness's fail-open answer) and shows one notice per session: `harness-hooks: not logged in; run 'harness-hooks login'`. On a 401 or
   403 from the server, the shim sends `forget` to the agent, and the next call refreshes.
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
  refresh tokens for 30 d. The brand's device flow is not set, and token exchange is not enabled on `mcp-gateway`.
- The gateway's JWT policy checks issuer, audience `mcp-gateway`, signature (JWKS) and expiry, and requires `exp` and `sub`.
- Keyring precedent: `gh` uses the OS keyring with a plain-text file fallback (https://cli.github.com/manual/gh_auth_login). `gcloud` keeps
  its credentials in files under its config directory (https://docs.cloud.google.com/sdk/docs/authorizing). Vault Agent keeps its cache in
  memory (https://developer.hashicorp.com/vault/docs/agent-and-proxy/agent/caching/persistent-caches).
- Headless Linux: `secret-tool` needs a Secret Service on the session bus. On the verification host none was installed, so the file
  fallback is the expected path there. Search snippets only, not tested: https://wiki.archlinux.org/title/GNOME/Keyring.

### Threat boundary

The 0600 refresh-token file is as strong as the user's own account. Anyone who can read it, while the refresh token is valid (30 days on provider 34),
can get tokens for the gateway. `harness-hooks logout` deletes it and stops the agent. The gateway's JWT check is the
only authentication, as in ADR 0006.

### Consequences

- Good: one login per person. Later the hooks use the agent, and the person does not handle a token.
- Good: no change to the gateway and no new provider. The tokens are the ones the gateway already accepts.
- Good: no identity and no helper in `client.env`, and no token in any installed file.
- Cost: the device grant is not enabled yet. A flow has to be created and set as the brand's default code flow, and it is not known whether
  the public `mcp-gateway` client may use it. Until then `login --browser` is the way in.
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
- before rollout, on the live provider: (1) a device flow is created and set as the brand's default code flow; (2) a device request with
  `client_id=mcp-gateway` is accepted, or the grant is added to provider 34; (3) the refresh-token rotation is checked on provider 34;
- on the gateway: a route for the hooks exists. No `/hooks` route exists today (see the G11 install acceptance checks).

## Documentation

- [ADR 0006](0006-the-server-distributes-its-own-clients-signed-and-authentik-authenticates-every-caller.md): the install bundle and the
  rest of the Authentik rules.
- [Architecture, Clients](../architecture.md#clients): the agent and the login, and the client config keys.
