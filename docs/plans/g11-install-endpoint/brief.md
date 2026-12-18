# G11 brief: a harness-agnostic install endpoint for the hook clients

Owner request (2026-12-18): installing the hook clients must be self-contained, the way MCP tools and skills reach a
user from a server, and it must work for any harness, not only Claude Code.

## Your job

You are the architect. Review the proposal below independently, compare it with real alternatives, and recommend a
design and a build order. Do not build it. You may disagree with the proposal.

Write a study with the research skill (`~/.claude/skills/research/SKILL.md`, method `design-research`) in this repo at
`docs/research/studies/<date>-g11-install-endpoint/`. Every claim about a harness carries a doc URL and access date, or
the word UNCONFIRMED. Fix your criteria before scoring the options.

## What exists (read it; do not trust this summary)

- `packages/hooks-server` (README, `scripts/install.ts`, `src/`): the server and today's installer. For Claude Code it
  prints a `hooks` block and never writes it (settings live in dotfiles); for Codex it writes `hooks.json` with command
  hooks that run the shim; for OpenCode it bundles `plugins/harness-hooks.js`; `service` writes a systemd user unit.
- `packages/hooks/clients/shim` and `clients/opencode`: the clients. They fail open on timeout (`HOOK_SHIM_TIMEOUT_MS`).
- `docs/architecture.md`, `docs/decisions/` (ADR 0001 to 0005).
- Deployment target (eng-platform foundation plan, phase 21): hooks-server runs in k3s behind agentgateway at
  `https://<gateway-host>/hooks`, JWT from Authentik. The local token comes from the same header helper
  the MCP entries use (`~/.local/bin/mcp-gateway-headers <identity>`, prints a JSON header object). Spec:
  `~/Projects/3d-designs/eng-platform.worktrees/integration/docs/plans/foundation-migration/specs/phase-21-hooks-server-connection.md`
  and `plan.md` sections 20 and 21 (read-only).

## Facts already checked in the Claude Code docs (2026-12-18; re-verify what you rely on)

- A marketplace can be added from an HTTPS URL to `marketplace.json`; in a URL marketplace, plugin sources must be
  `github`, `url` (git), `git-subdir`, `npm` or `archive` (zip over HTTPS, optional sha256). Relative paths fail.
- `headers` and `headersHelper` exist on the marketplace URL source and plugin entries; they also apply to archives
  on the same origin. https://code.claude.com/docs/en/plugins/host-marketplace.md and
  https://code.claude.com/docs/en/plugins/marketplace-reference.md
- Managed `extraKnownMarketplaces` plus `enabledPlugins` install and enable at session start.
  https://code.claude.com/docs/en/plugins/org.md
- Hook types: `command`, `http`, `mcp_tool`, `prompt`, `agent`. `http` takes `url`, `headers` with env-var
  interpolation, `allowedEnvVars`, `onFailure`. A headers helper for `http` hooks is UNCONFIRMED.
  https://code.claude.com/docs/en/hooks.md
- An MCP server cannot deliver hooks, plugins or settings to the client. https://code.claude.com/docs/en/mcp.md

## The proposal to review

G11 in harness-kit: hooks-server gets an install route (for example `/hooks/install/<harness>`) behind the same
gateway login. It serves, per harness: Claude Code a `marketplace.json` plus a plugin zip with the hooks and the shim;
OpenCode its bundled plugin file; Codex its `hooks.json` pointing at the shim; and one install script that detects the
harness, fetches its files with the header helper and writes them. Artifacts are built in CI from the same commit as
the image. The token stays local. The `command` shim stays because the JWT rotates.

## Questions the study must answer

1. Is a server-hosted install route the right shape, against alternatives: harness-native distribution only (Claude
   marketplace in git, npm package for OpenCode, ...), a package (npm/bunx, a single binary), dotfiles, or a mix?
2. How do Codex, OpenCode and other likely harnesses (at least: Codex CLI, OpenCode, Gemini CLI, Cursor, pi) install
   hooks or plugins, and can they do it from a URL with auth? Which ones have hooks at all?
3. Trust and security: a server that serves code that runs on every agent machine. Signing or pinning, who can
   publish, what an attacker with the route gets, and fail-open behaviour when the route is down.
4. Updates and versioning: how a client learns of a new version; skew between client and server.
5. The `http` hook type versus the shim: can a rotating JWT work without the shim on any harness?
6. What stays per-machine (identity, helper path, harness detection) and how no secret ships.
7. The build order: G11 items with sizes, and what phase 21's local step becomes.

## Rules

- Work only in this worktree (`~/Projects/homelab/harness-kit.worktrees/g11-review`, branch
  `research/g11-install-endpoint`). Commit the study and push the branch; do not open an MR and do not change code.
- Delegate web and doc reading to Haiku subagents with tight briefs; keep the synthesis yourself.
- No secrets, tokens, user names or e-mails in the study.
- Report: `hc send <supervisor> "<study path>, commit, 5-line summary"` when done or stuck.
