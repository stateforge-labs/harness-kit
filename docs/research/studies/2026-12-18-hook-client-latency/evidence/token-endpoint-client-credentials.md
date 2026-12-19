# Token endpoint time, client_credentials (not refresh_token)

- What: the qa-agent identity's `client_credentials` grant at the Authentik token endpoint, called through the operator's
  headers helper, each sample with a fresh cache dir, so every call makes a new TLS connection and a new grant.
  It is the same endpoint and network path as the agent's `refresh_token` grant, but another grant. The real
  `refresh_token` number comes from the owner's device-login check.
- When: 2026-12-19 22:06Z to 22:08Z, n = 20, about 4 s apart, from the dev VM. Cluster note: one control-plane node was NotReady at the time.
- Discard rule (fixed before collecting): the helper exits non-zero, or the Authentik liveness check fails just before or just after the sample.
  Discarded: 0 of 20. Slow samples are never discarded.
- Derived endpoint time = helper wall time minus the same helper against a refused local port (bash, python3 and curl start, no network).
- Script: `../scripts/token-endpoint-timing.py <scratch dir> 20 3`. Samples: `token-endpoint-client-credentials.tsv`.

| Measure (ms) | n | p50 | p95 | min | max |
| --- | ---: | ---: | ---: | ---: | ---: |
| helper wall time | 20 | 460 | 704 | 430 | 752 |
| helper baseline (no network) | 20 | 121 | 149 | 106 | 153 |
| endpoint, derived | 20 | 341 | 570 | 306 | 634 |

Consequence for the cold hook (derived): with about 75 to 90 ms from the hook's start to a ready agent and a 150 ms end-to-end
target, a refresh that takes 306 ms or more cannot finish inside the activating hook's budget, so the hooks that arrive in
roughly the first 200 ms after activation answer `{}` (fail-open) whatever the wait; later hooks can wait for the same refresh.
