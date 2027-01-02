# AGENTS.md

Shared instructions for coding agents working in this repository across Claude Code, Codex, OpenCode, and Antigravity.

## Reference docs

- Repository layout, checks, and style: [CONTRIBUTING.md](CONTRIBUTING.md)
- Agent runtime contract, options, and capability notes: [packages/adapters/docs/agent.md](packages/adapters/docs/agent.md)
- Packages: [harness-hooks](packages/hooks/README.md), [harness-adapters](packages/adapters/README.md), and [harness-hooks-server](packages/hooks-server/README.md)

## Runtime switches and guards

- **Single environment reader per package.** Read environment variables through `packages/hooks/src/env.ts` or `packages/adapters/src/env.ts` (and `packages/hooks-server/src/config.ts` for server startup validation). Do not scatter ad-hoc `process.env` toggle reads across library or server code.
- **Keep safety, auth, and policy guards static and fail-closed.** Authentication and admission modes (`HOOK_ADMISSION`), policy/service wiring (`HOOK_POLICY_URL`), privacy/log allowlists (`HOOK_LOG_PAYLOAD`), client fail-closed posture (`HOOK_SHIM_FAIL`, `HOOK_PLUGIN_FAIL` where `closed` always wins), removed-credential startup refusals (`HOOK_POLICY_TOKEN`), and test-seam isolation (`HOOK_TEST_SEAMS`, excluded from `client.env`) are static security and deployment controls. Never turn them into remotely bypassable or dynamically flippable toggles.
- **Distinguish configuration from temporary toggles.** Installation paths, diagnostics (`HOOK_SHIM_DEBUG`), and version/protocol capability negotiation (`MATRIX`) are ordinary configuration or compatibility data, not temporary feature switches.
- **Require explicit ownership and removal for temporary toggles.** Any temporary rollout or experiment toggle must document its owner, default state, review date, and removal condition, and must be removed once settled rather than replaced by a new switch or left dormant indefinitely.
- **No external feature-flag service dependencies in published packages.** `@stateforge-labs/harness-hooks` and `@stateforge-labs/harness-adapters` must remain self-contained, Node-compatible, and free of external feature-flag SDKs or deployment-specific infrastructure.
