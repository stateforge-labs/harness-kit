# Harness: Cursor (editor and cursor-agent CLI). Access date 2026-12-18

Status: PARTIAL. Every cursor.com/docs page I fetched answered with a 308 redirect to docs.grok.com (a different vendor domain). The tool does not follow cross-host redirects, and I did not follow them by hand, so no primary Cursor page body was read. Most answers below come from search-result excerpts (tool summaries of cursor.com pages, not full page reads) and from SECONDARY community forum posts. Anything not supported by those is UNCONFIRMED.

## Sources read

Read (search-result excerpts only, not full page fetches):
- https://cursor.com/docs/hooks (listed by search; the page itself was not fetched)
- https://cursor.com/docs/agent/third-party-hooks (listed by search; fetch redirected)
- https://cursor.com/docs/reference/third-party-hooks (fetch redirected)
- https://prod.cursor.com/docs/reference/plugins (listed by search; fetch redirected)

Failed to open (308 redirect to https://docs.grok.com/... , not followed):
- https://cursor.com/docs/agent/hooks
- https://cursor.com/docs/cli/overview
- https://cursor.com/docs/hooks.md
- https://prod.cursor.com/docs/hooks
- https://cursor.com/docs/reference/third-party-hooks
- https://prod.cursor.com/docs/reference/plugins
- https://cursor.com/docs (not attempted; budget)

SECONDARY (community forum, bug reports, not official):
- https://forum.cursor.com/t/cursor-cli-omits-beforesubmitprompt-afteragentresponse-and-stop-hooks-loses-token-usage-and-emits-inconsistent-generation-id-values/169059
- https://forum.cursor.com/t/cursor-cli-ignores-hooks-from-marketplace-plugin/163890
- https://forum.cursor.com/t/failclosed-beforeshellexecution-spawn-bin-zsh-enoent-blocks-shell-though-hook-is-bash-and-bin-zsh-exists/176905

## Answers

Q1 Hooks: lifecycle hooks exist.
- Events named in the search excerpt: preToolUse (generic, all tools, matcher supported), beforeSubmitPrompt (matched as `UserPromptSubmit` for Claude Code compatibility), beforeMCPExecution, beforeShellExecution, beforeReadFile, afterAgentResponse, stop, postToolUse. Source: https://cursor.com/docs/hooks (search excerpt; page not fetched).
- Config: `hooks.json` files at project and user level. Exact paths are in Q8.
- Hook kind: spawned processes that exchange JSON over stdio (shell command). HTTP hook kind: UNCONFIRMED. In-process plugin code as a hook kind: UNCONFIRMED.
- Session start hook: UNCONFIRMED (not named in any excerpt I read).

Q2 HTTP hooks: UNCONFIRMED for all parts (direct HTTP call, custom headers, env-var headers, helper command for a rotating JWT). Nothing I read states support. Needs the primary hooks page.

Q3 Plugins: yes, a plugin mechanism exists and can carry hooks.
- Plugin hooks are discovered at `hooks/hooks.json` inside the plugin. Source: https://prod.cursor.com/docs/reference/plugins (search excerpt, fetch redirected).
- Plugins are installed from the "Customize" UI or from a marketplace (search excerpt of https://cursor.com/docs/hooks).
- Accepted install sources (local path, git URL, npm, HTTPS URL, zip): UNCONFIRMED.

Q4 Install auth (token, header helper, git credentials): UNCONFIRMED.

Q5 Managed/org config:
- Enterprise-managed hooks exist and sit at the top of the priority order, above team, project and user hooks. Source: search excerpt of https://cursor.com/docs/reference/third-party-hooks.
- Team hooks are configured in the web dashboard and synced to all team members. Source: same excerpt.
- Enterprise cloud agents run team and enterprise-managed hooks. Plugin-packaged hooks do not run in cloud agents (same excerpt set).
- File path of the enterprise/system config: UNCONFIRMED.
- Whether a managed config can push plugins (not only hooks): UNCONFIRMED.

Q6 Updates and pinning: UNCONFIRMED for update mechanism, version/commit/checksum pinning and signing. SECONDARY: a forum report says a plugin update can remove the folder a hook points to (https://forum.cursor.com/t/failclosed-beforeshellexecution-spawn-bin-zsh-enoent-blocks-shell-though-hook-is-bash-and-bin-zsh-exists/176905).

Q7 Failure behavior:
- Default is fail open. Setting `failClosed: true` on a hook definition makes a crash, timeout or invalid JSON block the action. Source: search excerpt of https://cursor.com/docs/hooks (and the failClosed mention in the Cursor docs search results).
- The docs recommend failClosed for security-critical `beforeMCPExecution` hooks (same excerpt).
- Team hooks in the dashboard do not accept per-hook options, so failClosed cannot be set there. Source: https://cursor.com/docs/reference/third-party-hooks (search excerpt).
- preToolUse: invalid JSON or exit code 2 blocks the action. Source: search excerpt of https://cursor.com/docs/hooks.
- Timeout value and default: UNCONFIRMED.

Q8 hooks.json locations, precedence, CLI, plugins, contract:
- User: `~/.cursor/hooks.json`. Project: `.cursor/hooks.json`. Source: search excerpt of https://cursor.com/docs/hooks ("hooks.json files at the project or user level").
- Enterprise/system path: UNCONFIRMED. Team: web dashboard (see Q5).
- Precedence: enterprise is highest (confirmed). Order of team, project and user below enterprise: UNCONFIRMED.
- Does cursor-agent run the same hooks: UNCONFIRMED from primary docs. SECONDARY forum reports say the CLI omitted `beforeSubmitPrompt`, `afterAgentResponse` and `stop` hooks (https://forum.cursor.com/t/cursor-cli-omits-beforesubmitprompt-afteragentresponse-and-stop-hooks-loses-token-usage-and-emits-inconsistent-generation-id-values/169059) and that the CLI does not run hooks from an installed plugin (https://forum.cursor.com/t/cursor-cli-ignores-hooks-from-marketplace-plugin/163890). Treat both as unverified bug reports.
- Plugins/marketplace carrying hooks: yes (Q3).
- stdin/stdout JSON contract: stdin is JSON and stdout is JSON over stdio (search excerpt). Field names and the response schema: UNCONFIRMED.

## Version

UNCONFIRMED. The docs pages were not read in full, so no release or docs version is stated. The search excerpt for the "Agents Window hooks" page refers to Grok Build and `.grok/` paths, which does not match Cursor's own layout. Treat that page as unreliable until the primary text is read.

## Notes for the study

- The cursor.com docs URLs all redirect (308) to docs.grok.com. A primary Cursor read needs either a fetch path that does not redirect, or a direct check of the docs from a browser. The answers above should be re-checked before they are used as design evidence.
