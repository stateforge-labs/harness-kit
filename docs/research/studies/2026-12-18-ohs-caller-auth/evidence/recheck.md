# Re-check by the architect (2026-12-18)

## Authentik client_credentials page

https://docs.goauthentik.io/add-secure-apps/providers/oauth2/client_credentials/ , downloaded with curl on 2026-12-18, tags stripped. Verbatim excerpts (© Authentik Security, quoted for review):

```text
Input JWTs are checked to verify that they are signed by any of the selected Federated OIDC Sources , and that their exp attribute is not set to the current time or a past time. 
 Kubernetes service account tokens ​ 
 Projected Kubernetes service account tokens work with this flow. The cluster or an auxiliary service must expose the service account issuer through OpenID Connect discovery or a JWKS endpoint. In practice, this means you can: 
 
 Create a generic OAuth Source in authentik. 
 Configure the source with
```

```text
Projected Kubernetes service account tokens work with this flow. The cluster or an auxiliary service must expose the service account issuer through OpenID Connect discovery or a JWKS endpoint. In practice, this means you can: 
 
 Create a generic OAuth Source in authentik. 
 Configure the source with either the issuer's .well-known/openid-configuration URL or the issuer's JWKS URL. 
 Add that source to the OAuth2 provider under Federated OIDC Sources . 
 Send the projected service account token as the client_assert
```

```text
grant_type=client_credentials& client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer& client_assertion=<inputJWT>& client_id=<client_id> 
 Alternatively, you can set the client_secret parameter to <inputJWT> , for applications that can set the password from a file but not other parameters. 
 Input JWTs are checked to verify that they are signed by any of the selected Federated OIDC Sources , and that their exp attribute is not set to the current time or a past time. 
 Kubernetes service accou
```

```text
Static authentication ​ 
 All user account types, including internal users, external users, and service accounts, can be used for authentication. These can be created manually beforehand or automatically during authentication . 
 authentik treats a grant type of password the same as client_credentials to support applications that rely on a password grant. Scopes, if required, must be defined in the request and follow the same behavior as other OAuth requests. 
 To include custom claims from scope mappings in the is
```

## Local code and documents (primary, read 2026-12-18)

- harness-kit `packages/hooks-server/src/policy/provider.ts:97-105`: the policy client sends `x-eng-internal-caller`,
  the static `x-eng-internal-token` when `HOOK_POLICY_TOKEN` is set, and the user's `x-eng-uid`, `x-eng-user`,
  `x-eng-groups`, `x-eng-locale`; the Principal is also in the JSON body (`:109-111`).
- harness-kit `packages/hooks-server/src/usage/sink.ts:103-104`: the usage sink sends the same caller and token headers.
- harness-kit `packages/hooks/src/env.ts:41-46`: `HOOK_POLICY_URL`, `HOOK_POLICY_CALLER` (default `hooks-server`),
  `HOOK_POLICY_TOKEN`.
- eng-platform `packages/infra/src/eng_infra/ohs.py` (`serve_ohs`): the server compares `x-eng-internal-token` with one
  shared token using `hmac.compare_digest`; on a mismatch it answers `AUTH_REQUIRED`.
- eng-platform `docs/adr/0038-per-caller-ohs-credentials.md` (proposed 2026-12-17): one static token per caller
  (`x-eng-internal-caller`), SHA-256 table and per-caller allow-list; "The Principal stays in the body. The gateway is
  still the only source of identity." Rejected: Kubernetes TokenReview ("each OHS server then needs kube API access"),
  mTLS, and forwarding the user's JWT.
- eng-platform `specs/phase-05-entry-and-ohs-base.md`: `eng_infra.entry.OhsRoutes` checks the caller token and the
  allow-list for every OHS route; the client reads `ENG_OHS_CALLER` and `ENG_OHS_TOKEN`.
- eng-platform `specs/phase-04-deploy-template-and-routes.md:50`: "The header transformation replaces any client copy
  of `x-eng-uid`, `x-eng-user`, `x-eng-groups` and `x-eng-domain`."
- eng-platform `docs/adr/0041-agent-policy-and-hooks-server.md:22`: "The access token lives 1 hour."
- eng-platform `docs/plans/foundation-migration/integration.md:64`: the Infisical key `HOOKS_SERVER_OHS_TOKEN` is the
  caller token for phase 21.
