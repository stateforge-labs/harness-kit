# Research index

| Study | Date | Question | Status | Informs |
| --- | --- | --- | --- | --- |
| [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | 2026-12-18 | What design and build order should harness-kit use so that any coding-agent harness installs the hook clients self-contained from the server side, and is the proposed server-hosted install route the right shape? | concluded | docs/plans/g11-install-endpoint/plan.md; eng-platform phase 21 local step |
| [R-2026-12-18-02](studies/2026-12-18-ohs-caller-auth/README.md) | 2026-12-18 | Can hooks-server authenticate to the projects-mcp open host service with an Authentik service account (client credentials) instead of a static caller token, and what would it take in hooks-server and on the gateway? | concluded | docs/plans/g11-install-endpoint/plan.md (G11.10); eng-platform ADR-0038 (amendment proposed) |
| [R-2026-12-18-03](studies/2026-12-18-hook-client-latency/README.md) | 2026-12-18 | Where do the ~200 ms warm / ~1 s cold of one hook go on the client, and how much do an AOT binary, an agent-held keep-alive connection and Claude Code http hooks remove? | open | G13 fast hook client (plan docs/plans/g13-fast-hook-client/) |
