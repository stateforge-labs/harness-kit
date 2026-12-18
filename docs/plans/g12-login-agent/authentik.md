# G12: Authentik changes for the device flow (record)

Done 2026-12-18 through the Authentik API (version 2026.11.0, `https://<authentik-host>`). The admin token was sent only
from a mode-600 curl header file, which was deleted afterwards. This record holds no secret.

## Objects

| Kind | Name / slug | pk | Change | Before | After |
| --- | --- | --- | --- | --- | --- |
| Flow (created) | `harness-hooks-device-code` ("harness-hooks device code", title "Authorize a device") | `5eacd7fd-bac9-4165-95cf-bc3ab2ab1d68` | new | none | designation `stage_configuration`, authentication `require_authenticated`, no stage bindings (the server adds its own device-code stage at run time) |
| Brand | `authentik-default` (title Homelab, the only brand, default) | `65d5ef26-e1d0-4ba6-8e22-e8edc5c99ae0` | `flow_device_code` | `null` | `5eacd7fd-bac9-4165-95cf-bc3ab2ab1d68` |
| OAuth2 provider | `mcp-gateway` (public, client id `mcp-gateway`) | `34` | `grant_types` | `authorization_code`, `refresh_token`, `client_credentials` | the same three plus `urn:ietf:params:oauth:grant-type:device_code` |

No other field changed (the brand keeps `flow_recovery`, `flow_authentication` and the others; the provider keeps
redirect URIs, validity times, signing key, scope mappings and authorization flow).

## Read before the change

- Brand: one brand, `flow_device_code = null`, `flow_authentication`, `flow_invalidation`, `flow_recovery`,
  `flow_user_settings`, `flow_request` set.
- Flows: 17 existed; none for the device grant.
- Provider 34: public, PKCE, access token 1 h, refresh token 30 d, refresh family revoked on reuse (grace 30 s),
  redirect URIs `^http://(localhost|127\.0\.0\.1):[0-9]+/callback$`, authorization flow
  `default-provider-authorization-implicit-consent`.

## Why existing logins do not change

- Browser and MCP logins use the authorization-code grant with the provider's authorization flow and the brand's
  authentication flow. Neither field changed. `flow_device_code` is read only by `/application/o/device/` and the
  `/device` page.
- A new flow with designation `stage_configuration` is not used by any provider, application or brand slot until it is
  named, and only the one brand slot names it.
- Adding a value to `grant_types` only permits one more grant on this client. Tokens, scopes, issuer, audience, signing
  key and redirect URIs are unchanged, so the gateway accepts tokens as before.
- Checked after the change: discovery answers 200 and `/application/o/authorize/` for `mcp-gateway` still redirects (302)
  into the login flow.

## Live check (no person)

- The provider grant is needed. With it removed, `POST /application/o/device/` (`client_id=mcp-gateway`, scope
  `openid profile email offline_access`) answered 400 `invalid_client`. It was set again, and the same request answered
  200 with `device_code` (not recorded), `user_code` (9 digits), `verification_uri` `https://<authentik-host>/device`,
  `verification_uri_complete`, `expires_in` **60**, `interval` **5**.
- One poll of `/application/o/token/` with `grant_type=urn:ietf:params:oauth:grant-type:device_code` answered 400
  `authorization_pending`.
- Note for the agent code: `expires_in` is only 60 s. The user must finish in a minute. The CLI must show the time
  left and may start a new code when it expires. Poll no faster than `interval` (5 s).
- The device code is a form value: send it without a trailing newline.

## Blueprint check (read only, `k3s-homelab/apps/authentik/blueprints.yaml`)

- The brand is managed: `authentik_brands.brand` `authentik-default` (line ~379) sets only `flow_recovery`. A blueprint
  apply writes only listed attributes, so `flow_device_code` stays. The flow is not in the blueprint, so an apply does
  not delete it (no pruning).
- The provider is managed: `authentik_providers_oauth2.oauth2provider` `mcp-gateway` (line ~427) lists
  `grant_types: [authorization_code, refresh_token]`. Live also has `client_credentials`, and the blueprint
  `homelab - gateway MCP (agentgateway)` was applied on 2026-12-17, so an apply did not remove that extra value. That
  suggests the device grant survives, but this is not proven. The owner should still add it to the blueprint, so the
  change is in git and a future apply cannot revert it.

## Blueprint snippet for the owner (do not apply from here)

In `mcp-gateway.yaml`, add `device_code` to the provider `grant_types`:

```yaml
          grant_types:
            - authorization_code
            - refresh_token
            - urn:ietf:params:oauth:grant-type:device_code
```

If the blueprint schema in 2026.11 wants the short name, use `device_code` (the API returns the URN form). Then manage
the flow and the brand slot (in the identity blueprint, next to `flow-recovery`):

```yaml
      - model: authentik_flows.flow
        id: flow-device-code
        identifiers:
          slug: harness-hooks-device-code
        attrs:
          name: harness-hooks device code
          title: Authorize a device
          designation: stage_configuration
          authentication: require_authenticated

      - model: authentik_brands.brand
        identifiers:
          domain: authentik-default
        attrs:
          flow_device_code: !KeyOf flow-device-code
```

The brand entry already exists with `flow_recovery`: add the `flow_device_code` line there, not a second entry. Before
the blueprint first applies, the flow already exists with this slug, so the blueprint adopts it by `slug`.

## Not done

- Refresh-token rotation on provider 34 is still unconfirmed (needs a person to log in). The agent stores whatever
  refresh token comes back.
- A full device login with a person was not run.

## Update 2026-12-18: access_code_validity

Changed through the API on provider `mcp-gateway` (pk 34), approved by the owner:

| Field | Before | After |
| --- | --- | --- |
| `access_code_validity` | `minutes=1` | `minutes=5` |

Read back: `minutes=5`; `grant_types`, token validities, redirect URIs and authorization flow unchanged.
`POST /application/o/device/` now answers `expires_in` **300** (was 60), `interval` 5. So the note above about a 60 s
limit no longer holds: the user has 5 min. The blueprint in k3s-homelab MR !1785 records this value and the device
grant, flow and brand slot (no apply triggered).
