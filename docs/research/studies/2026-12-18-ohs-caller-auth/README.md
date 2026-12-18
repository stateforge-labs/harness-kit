---
id: R-2026-12-18-02
name: "Authentik for the hooks-server to OHS leg"
question: "Can hooks-server authenticate to the projects-mcp open host service with an Authentik service account (client credentials) instead of a static caller token, and what would it take in hooks-server and on the gateway?"
date: 2026-12-18
owner: "harness-kit architect agent (G11 review)"
method: design-research
status: concluded
superseded_by: null
confidence: medium   # why: the Authentik grant and the code facts are primary and re-checked; the token claims, the k3s issuer exposure and the agentgateway claim-to-header step are unconfirmed
informs: [harness-kit G11 plan item G11.10 (docs/plans/g11-install-endpoint/plan.md), eng-platform ADR-0038 (amendment proposed)]
tags: [auth, authentik, ohs, hooks-server]
time_box: planned 1h, actual about 1h
review_by: 2027-03-18
---

# Authentik for the hooks-server to OHS leg

## Question

Can hooks-server authenticate to the projects-mcp open host service (OHS) with an Authentik service account (client
credentials) instead of the static caller token `HOOKS_SERVER_OHS_TOKEN`, and what would it take in hooks-server and on
the gateway?

It matters because the owner set the rule on 2026-12-18 that authentication for the hooks server is Authentik
everywhere. The client legs already use Authentik (study R-2026-12-18-01 and its plan). This leg is the one static
token left.

## Method

Design research, time box 1 h.

- **Local reading** (primary): the hooks-server policy and usage clients; eng-platform `eng_infra/ohs.py`, ADR-0038,
  ADR-0041, and the phase 04 and 05 specs (read-only).
- **External reading:** the Authentik client-credentials, machine-to-machine and service-account pages, and the
  agentgateway JWT docs. A Haiku subagent read them (`evidence/authentik-agentgateway.md`, reported). The architect
  re-checked the Authentik grant shapes and the Kubernetes token support on the page itself (`evidence/recheck.md`).
- **Not done:** no probe against the cluster's Authentik, its service-account issuer, or the gateway.

**Protocol, fixed before reading.**
- Options:
  - V0: keep the per-caller static token (ADR-0038);
  - V1: an Authentik JWT that the OHS verifies itself;
  - V2: an Authentik JWT that the gateway verifies, on an internal route;
  - V3: Kubernetes TokenReview.
- Criteria, in order:
  1. no long-lived static secret;
  2. the end user's identity, forwarded by hooks-server, survives;
  3. hooks stay fail-open;
  4. the size of the change in hooks-server, eng-platform and k3s-homelab;
  5. fit with ADR-0038 (allow-list per caller, readers first).

## Findings

**O1. Authentik issues a machine token without any static secret on the machine (high, re-checked).** The
`client_credentials` grant accepts a JWT as `client_assertion`
(`client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`). "Projected Kubernetes service account
tokens work with this flow." The cluster must expose the service-account issuer "through OpenID Connect discovery or a
JWKS endpoint". The Authentik setup is a generic OAuth source on that issuer, added to the OAuth2 provider under
Federated OIDC Sources. Authentik then "creates or updates a generated service account" and issues its own access token
(https://docs.goauthentik.io/add-secure-apps/providers/oauth2/client_credentials/, accessed 2026-12-18). The kubelet
writes and rotates the projected token in the pod, so nothing static is stored.

**O2. A static fallback exists inside Authentik (high, re-checked; reported for expiry).** A service account can
authenticate with `client_id` and `client_secret` = base64(`username:app password`). App passwords default to a 360-day
expiry and are revoked by deleting them
(https://docs.goauthentik.io/users-sources/user/account-types/service-accounts/, accessed 2026-12-18, reported). This is
still a static secret, but it travels only between hooks-server and Authentik, never to the OHS.

**O3. The OHS checks a static token itself, and the gateway is not on this leg (high, primary code).** `serve_ohs`
compares `x-eng-internal-token` with `hmac.compare_digest` (eng-platform `eng_infra/ohs.py`). Phase 05 moves this into
`OhsRoutes`, with one token and one allow-list per caller. hooks-server reaches the OHS directly (phase 21:
"egress only to the OHS of projects-mcp").

**O4. Routing this leg through the gateway's standard template would overwrite the user's identity (high, primary
documents).** hooks-server forwards the end user's `x-eng-uid`, `x-eng-user`, `x-eng-groups` and `x-eng-locale` to the
OHS (`packages/hooks-server/src/policy/provider.ts:97-105`). The phase 04 template "replaces any client copy" of those
headers with the caller's own JWT claims (`specs/phase-04-deploy-template-and-routes.md:50`). A gateway route for this
leg would therefore need a separate transformation that writes only `x-eng-internal-caller` from a token claim. Whether
agentgateway does that is reported from search snippets only, so UNCONFIRMED (`evidence/authentik-agentgateway.md`,
Q6). The Principal is also in the request body (`provider.ts:109-111`), which ADR-0038 keeps as the source the OHS uses.

**O5. agentgateway validates a JWT per route and drops `Authorization` before the backend (medium, reported).** Issuer,
audiences and JWKS are set per route. The header is removed unless `preserveToken: true`
(https://agentgateway.dev/docs/standalone/latest/documentation/configuration/security/authentication/jwt-authn/,
accessed 2026-12-18, reported).

**O6. The token lifetime is known for client tokens only.** ADR-0041 says the Authentik access token lives 1 hour. The
lifetime and the claims of a token issued to a generated service account are UNCONFIRMED. A scope mapping can add
claims (the Authentik Kubernetes example maps `kubernetes_subject` and `kubernetes_namespace`; reported).

## Options

| Option | Static secret | User identity survives | Fail-open | Change | Fit with ADR-0038 |
| --- | --- | --- | --- | --- | --- |
| V0 per-caller static token (today's plan) | yes, one per caller | yes | yes | none | is ADR-0038 |
| **V1 Authentik JWT, verified by the OHS (`OhsRoutes`)** | **none** (projected token, O1) | **yes**: headers untouched, the Principal in the body | yes: no token means a policy error, so last good policy or no rules | hooks-server M; eng-platform M (JWKS check in `OhsRoutes`); k3s and Authentik S | caller id from a verified claim; allow-list unchanged; readers first |
| V2 Authentik JWT, verified by the gateway on an internal route | none | only with a special transformation that writes the caller header and leaves the user's identity headers alone (O4, UNCONFIRMED) | yes | hooks-server M; a new internal route; every OHS caller moves behind the gateway, or the OHS trusts two paths | the OHS trusts a header again; the network is the boundary |
| V3 Kubernetes TokenReview | none | yes | yes | every OHS gets kube API access and RBAC | rejected by ADR-0038 |

## Options rejected and drawbacks

- **V0.** It is the static token the owner wants gone. It stays only for one release, as ADR-0038's readers-first step.
- **V2.** It conflicts with the identity transformation every route uses (O4). It depends on an unconfirmed
  claim-to-header feature. It puts the gateway on the policy hot path. It also makes the OHS trust a header from the
  network, so every other OHS caller would have to move behind the gateway too.
- **V3.** ADR-0038 already rejected it (kube API access for each OHS). V1 gets the same secretless result through
  Authentik, which the owner named.
- **V1, the app-password variant (O2).** It is kept only as a fallback if the cluster's service-account issuer cannot be
  exposed to Authentik.
- **Drawbacks of V1:**
  - hooks-server gains egress to the Authentik token endpoint, and the OHS fetches Authentik's JWKS.
  - Authentik becomes a dependency of policy lookups. The cached token (1 h, O6) and the last-good policy cover a short
    outage.
  - Clock skew and key rotation must be handled: refresh 60 s before `exp`, cache JWKS by `kid`, and refetch once on an
    unknown `kid`.

## Limits and threats to validity

- The Authentik grant is re-checked on the vendor page. Three things are not confirmed: the k3s issuer exposure, the
  claims of the issued token, and the version of Authentik in the cluster.
- The agentgateway findings are reported, and the claim-to-header step rests on snippets. This weakens only the
  rejected V2.
- The eng-platform side (ADR-0038, phase 05) is read as written on 2026-12-18. Its `OhsRoutes` is not built yet, which
  makes V1 cheaper now than later.

## Recommendation

**Feasible: proceed with V1 (an Authentik JWT from a projected Kubernetes token, verified by the OHS). Confidence:
medium.** It removes the last static token on the hooks-server path and leaves the forwarded user identity untouched.
It needs no gateway change.

1. **hooks-server (harness-kit item G11.10):**
   - an Authentik client-credentials token source for the policy and usage clients: it reads the projected token file,
     caches the access token until 60 s before `exp`, and refreshes once on a `401`;
   - it sends `Authorization: Bearer` and `x-eng-internal-caller`, and never the static token once switched;
   - every failure stays fail-open.
2. **eng-platform (amend ADR-0038; phase 05 `OhsRoutes`):**
   - accept an Authentik JWT (issuer, audience, signature through cached JWKS, `exp`);
   - take the caller id from a verified claim, and keep the allow-list per caller;
   - accept static tokens for one release, then remove them.
3. **k3s-homelab and Authentik:**
   - a projected service-account token in the hooks-server Deployment, with Authentik as its audience;
   - expose the cluster's service-account issuer (OIDC discovery or JWKS) to Authentik;
   - in Authentik: an OAuth source, an OAuth2 provider for the OHS audience with that source as a Federated OIDC
     Source, and a scope mapping that puts the service-account subject in a claim;
   - NetworkPolicy egress from hooks-server to Authentik;
   - after the switch, delete `HOOKS_SERVER_OHS_TOKEN`.
4. **The gateway:** no change.

## Open questions and follow-ups

1. Does the k3s cluster serve its service-account issuer discovery or JWKS to Authentik? It may need an anonymous
   binding to `system:service-account-issuer-discovery`, or a published JWKS. Settles: a probe from Authentik's pod.
2. Which claims does Authentik put in a token for a generated service account (`sub`, `preferred_username`,
   `kubernetes_subject`), and with what lifetime? Settles: one token request and a decode.
3. Does the gateway, or anything else, need to call the OHS with a user JWT later? Not needed for hooks-server.
