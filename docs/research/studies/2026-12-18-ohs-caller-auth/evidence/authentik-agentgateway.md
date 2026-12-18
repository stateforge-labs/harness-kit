# Authentik and agentgateway: primary-doc evidence (access date 2026-12-18)

## Sources read

- https://docs.goauthentik.io/add-secure-apps/providers/oauth2/client_credentials/ (read)
- https://docs.goauthentik.io/add-secure-apps/providers/oauth2/ (read; no relevant content)
- https://docs.goauthentik.io/add-secure-apps/providers/oauth2/machine_to_machine/ (read)
- https://docs.goauthentik.io/users-sources/user/account-types/service-accounts/ (read)
- https://docs.goauthentik.io/add-secure-apps/providers/oauth2/create-oauth2-provider/ (read; no relevant content)
- https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/authentication/jwt-authn/ (read)
- Search results only (snippets, not fetched): https://agentgateway.dev/docs/kubernetes/latest/documentation/security/jwt/setup/ , https://agentgateway.dev/docs/kubernetes/latest/documentation/traffic-management/transformations/templating-language/ , https://agentgateway.dev/docs/standalone/latest/reference/cel/variables/

Failed or unusable:
- https://agentgateway.dev/docs/kubernetes/latest/documentation/security/jwt/setup/ : the fetch returned an unrelated path and no page text. Answers relying on it are marked as search-snippet evidence only.
- Authentik search for access-token validity default: no primary source found.

## Answers

### Authentik

**Q1. client_credentials methods** (all POST to `/application/o/token/`, form-encoded; source: client_credentials page)
- Service account username + app password as secret: `grant_type=client_credentials`, `client_id`, `username`, `password` (app password), optional `scope`. The page says `grant_type=password` is treated the same.
- Base64 `username:token` as `client_secret`: `grant_type=client_credentials`, `client_id`, `client_secret` = base64(`username:token`).
- Provider secret: `grant_type=client_credentials`, `client_id`, `client_secret`. Authentik auto-creates service account `ak-<provider_name>-client_credentials`, whose settings cannot be changed.
- External JWT (client_assertion): `grant_type=client_credentials`, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`, `client_assertion=<JWT>`, `client_id`. Alternative: put the JWT in `client_secret` for clients that can only set a password.
- authentik-issued JWT (federated OAuth2/OIDC provider): same as the previous method, with `client_assertion` = an access token from a configured federated provider; it must be unrevoked and unexpired.
- Policy: Expression policies can read `request.context["oauth_jwt"]`, `oauth_scopes`, `oauth_grant_type`, `oauth_code_verifier`.
- URL: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/client_credentials/
- Also: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/machine_to_machine/ says all account types (internal, external, service accounts) can authenticate.

**Q2. Kubernetes ServiceAccount token as the JWT**
- Supported: the client_credentials page says "Kubernetes projected service account tokens work with this flow," using the `client_assertion` method.
- Requirement: the JWT must be signed by a selected **Federated OIDC Source** and must not be expired. The page does not document the exact source fields (issuer, JWKS URL) in the content read; that configuration is UNCONFIRMED from this page.
- Audience binding: UNCONFIRMED (not stated on the read pages).
- URL: https://docs.goauthentik.io/add-secure-apps/providers/oauth2/client_credentials/

**Q3. Token lifetime and claims**
- Default access token lifetime and where it is set: UNCONFIRMED. The client_credentials, machine_to_machine, OAuth2 provider overview and create-provider pages do not state it. A search snippet mentions "configurable token expiration times" on the overview page without values. The SharePoint integration guide sets an access token validity of 15 minutes, which is an integration setting, not a default (source: search snippet, https://docs.goauthentik.io/integrations/services/sharepoint-se/ , not fetched).
- Machine-identifying claims (sub, azp, client_id, preferred_username, groups): UNCONFIRMED. The pages say the output is a signed JWT and custom claims come from scope mappings on the provider (`scope=profile custom-scope`). The Kubernetes example maps `kubernetes_subject` and `kubernetes_namespace` via scope mappings. The overview page says the profile scope includes "username, name, and group membership." The issuer (`iss`) is per-provider (slug-based URL) or global (instance root URL), per the OAuth2 provider overview.

**Q4. Service accounts**
- Creation: Directory > Users > New User > Service Account, then copy the generated app password from the confirmation screen. Tokens and app passwords are created under Directory > Tokens and App passwords. API or blueprint creation: UNCONFIRMED.
- Expiry: app passwords have an optional "Expiring" setting. If "Expires on" is not set, the default is 360 days. Expired app passwords become invalid. API tokens default to 360 days and can be set to never expire; authentik rotates expiring API tokens automatically.
- Expiry for JWT-created service accounts: "These service accounts expire and are deleted based on the expiry claim, if one is set on the token."
- Expiry for auto-generated service accounts (client_secret path): UNCONFIRMED.
- Revocation: delete the token under Tokens and App passwords. Rotation: create a replacement, update the external system, delete the old one. OAuth2 access tokens can be introspected or revoked via provider endpoints (revocation endpoint `/application/o/revoke/` per a search snippet, not fetched).
- Deleting the service account itself: the page recommends deleting its tokens, then deactivating or removing the account.
- URL: https://docs.goauthentik.io/users-sources/user/account-types/service-accounts/

### agentgateway

**Q5. JWT authentication policy**
- Fields: `issuer` ("verifies that tokens come from the specified issuer (`iss`)"), `audiences` ("The token's `aud` claim must contain at least one of these values"), `jwks` (`jwks.file` for a local file or `jwks.url` for remote keys). Source: standalone JWT page.
- Scope: the standalone page says the policy attaches to a Listener and a Route. Gateway-level (`gateways.default.jwtAuth`) and MCP-level (`mcp.policies.jwtAuth`) placements also appear in examples. Per-backend attachment: UNCONFIRMED.
- Kubernetes (search snippet only): `AgentgatewayPolicy` targets the Gateway. Validation modes Strict/Optional/Permissive are from snippets. Field names differ between standalone (`jwtAuth`) and Kubernetes (`jwtAuthentication`, `providers`) docs.
- URL: https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/authentication/jwt-authn/

**Q6. Claim to header and removal of client-sent headers**
- Copying a claim to a header: the Kubernetes JWT setup snippet shows transformation `set` entries with CEL such as `jwt.sub`, `jwt.iss`, `default(jwt.role, 'user')` to fill headers. Source is a search snippet, not a fetched page (https://agentgateway.dev/docs/kubernetes/latest/documentation/security/jwt/setup/). Verified in the fetch: UNCONFIRMED.
- Header operations: `set` creates or overwrites, `add` appends, `remove` strips (templating language page, search snippet; https://agentgateway.dev/docs/kubernetes/latest/documentation/traffic-management/transformations/templating-language/ ).
- Whether a client-sent header of the same name is overwritten or removed before backend forwarding when using JWT-claim `set`: UNCONFIRMED. `set` overwrites per its definition, but this is not stated for the JWT path.
- CEL: `has(jwt.sub)` to test for a claim; `jwt` is populated only after a JWT is validated (https://agentgateway.dev/docs/standalone/latest/reference/cel/variables/ , search snippet).

**Q7. Forwarding the Authorization header**
- By default the Authorization header is removed after validation: "removes the whole `Authorization` header before forwarding the request."
- To keep it: `preserveToken: true` ("leave the validated token where it was found").
- A `passthrough` backend auth method can forward the token to one backend.
- Source: https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/authentication/jwt-authn/

**Q8. Plain HTTP route vs MCP**
- Supported on routes: the standalone JWT page says the policy attaches to a Route and Listener, and lists `jwtAuth` under gateway configuration. Nothing on that page limits it to MCP.
- Not confirmed: that the same policy applies unchanged to a non-MCP HTTP route with no MCP-specific behavior. The MCP-specific page (https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/authentication/mcp-authn/ ) was not read. Treat as likely yes, UNCONFIRMED for behavior.

## Version

- Authentik: docs describe a version with `ak-<provider>-client_credentials` auto service accounts and "authentik 2025.10" changes (email_verified default). Exact product version: not stated on the pages read.
- agentgateway: pages are "latest" (standalone and kubernetes), plus "main" and older versions (kubernetes 2.2.x, 1.0.x). Field names differ between them; the version in use must be checked. Exact version: not stated.
