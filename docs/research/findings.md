# Findings

Reusable findings, each backed by its study's evidence. Add a row when a finding is worth citing beyond its study.

| Finding | Evidence | Study | Tags |
| --- | --- | --- | --- |
| Claude Code: a `headersHelper` on a URL marketplace's source, declared in user or managed settings, runs without a prompt (also on background refresh) and authenticates archive downloads on the same origin; on a plugin entry it prompts each install and auto-update skips it | evidence/recheck.md (host-marketplace.md, loading.md, 2026-12-18) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | claude-code, plugins, auth |
| Claude Code `http` hooks take headers only from env vars listed in `allowedEnvVars`; there is no helper, so a rotating JWT needs a command hook or a relay | evidence/recheck.md (hooks.md full text, 2026-12-18) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | claude-code, hooks, auth |
| Claude Code `mcp_tool` hooks are skipped on SessionStart at launch and refuse PreToolUse when the tool answer cannot be read | evidence/recheck.md (hooks.md, 2026-12-18) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | claude-code, hooks, fail-open |
| Codex runs a non-managed hook only after the user trusts its exact definition in `/hooks`; a changed definition is skipped until re-trusted | evidence/rollout-claude-codex.md (learn.chatgpt.com/docs/hooks, 2026-12-18, reported) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | codex, hooks, install |
| The harness-hooks shim bundles into one 12 KB ESM file with no node_modules; fail-open call 73-77 ms on Bun, 128-139 ms on Node; compiled executable 109 MB | evidence/shim-bundle.md (measured 2026-12-18, one machine) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | shim, packaging, performance |
| Claude Code loads installed plugins from its cache at session start without the network | evidence/recheck.md (loading.md, 2026-12-18) | [R-2026-12-18-01](studies/2026-12-18-g11-install-endpoint/README.md) | claude-code, plugins, fail-open |
