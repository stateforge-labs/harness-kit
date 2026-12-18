# Harness evidence: Claude Code (Anthropic)

Access date for every source: 2026-12-18. Primary sources only (vendor docs at code.claude.com). No SECONDARY sources used.

## Sources read

- https://code.claude.com/docs/en/hooks.md (read; page truncated at 100000 of 306233 characters, so the reference tail was not read)
- https://code.claude.com/docs/en/settings.md (read)
- https://code.claude.com/docs/en/plugins/marketplace-reference.md (read; WebFetch output was persisted, full text re-read locally)
- https://code.claude.com/docs/en/plugins-reference.md (fetched; the page returned the plugin manifest reference, so the manifest content below is cited to https://code.claude.com/docs/en/plugins/manifest-reference.md)
- https://code.claude.com/docs/en/plugins/manifest-reference.md (read)
- https://code.claude.com/docs/en/plugins/host-marketplace.md (read)
- https://code.claude.com/docs/en/plugins/loading.md (read)
- https://code.claude.com/docs/en/plugins/org.md (read)

Not fetched (budget): https://code.claude.com/docs/en/settings-reference.md, https://code.claude.com/docs/en/managed-settings.md, https://code.claude.com/docs/en/plugins/security.md, the rest of hooks.md.

Failed to open: none.

## Answers

### Q1 Hooks

- Lifecycle events include SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest, Notification, SubagentStart, SubagentStop, Stop, StopFailure, PreCompact, PostCompact, SessionEnd, and others (about 35 in total). Source: https://code.claude.com/docs/en/hooks.md
- Configured in `~/.claude/settings.json` (all projects), `.claude/settings.json` (project, shareable), `.claude/settings.local.json` (project, not shared), managed policy settings (organization-wide), plugin `hooks/hooks.json`, and skill or subagent frontmatter. Format is JSON with three levels: event, matcher group, handler. Source: https://code.claude.com/docs/en/hooks.md and https://code.claude.com/docs/en/settings.md
- Hook kinds: `command`, `http`, `mcp_tool`, `prompt`, `agent`. The page says plugins can also register hooks as JavaScript functions, but that is documented on another page, which was not read (UNCONFIRMED in detail). Source: https://code.claude.com/docs/en/hooks.md

### Q2 HTTP hooks

- Yes, an `http` hook POSTs to a `url` directly. Source: https://code.claude.com/docs/en/hooks.md
- Headers: yes, a `headers` object. Values support `$VAR_NAME` or `${VAR_NAME}` interpolation. Source: https://code.claude.com/docs/en/hooks.md
- Env vars: allowed only if listed in `allowedEnvVars`. Quote: "References to unlisted variables are replaced with empty strings. Required for any env var interpolation to work." Source: https://code.claude.com/docs/en/hooks.md
- Helper command for http hooks (rotating JWT): NO. The hooks page describes no `headersHelper` or other helper command for http hooks. Its only headersHelper mention concerns marketplace and plugin sources. Source: https://code.claude.com/docs/en/hooks.md (absence on the read portion; the unread tail is UNCONFIRMED)
- Example of a rotating token would need an external process to refresh the env var; the docs give no mechanism for that inside the hook.

### Q3 Plugins and extensions

- Yes, plugins carry hooks (`hooks/hooks.json` or inline `hooks` in plugin.json or a marketplace entry). Source: https://code.claude.com/docs/en/plugins/manifest-reference.md
- Plugin sources (marketplace entry `source`): relative path (inside the marketplace), `github`, `url` (any git URL), `git-subdir`, `npm`, `archive` (zip over HTTPS), `command` (directory printed by a local command). Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md
- Marketplace sources: `url` (a marketplace.json URL), `github`, `git`, `npm` (not implemented, fails to load), `file`, `directory`, `settings` (inline). Local `--plugin-dir` also loads a plugin for one session. Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md and https://code.claude.com/docs/en/plugins/manifest-reference.md
- Marketplace (catalog) is the install mechanism; there is no bare "install from zip" outside a marketplace, except `--plugin-dir` `.zip` for a session. Source: https://code.claude.com/docs/en/plugins/loading.md

### Q4 Auth on install

- Archive downloads: `headers` (static) or `headersHelper` (command printing a JSON object) may be set on a marketplace `url` source or on a plugin entry. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Git-based sources: no token field in marketplace.json. Claude Code runs `git` non-interactively and uses the user's existing SSH key or git credential helper; "marketplace.json has no field for one." Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Org-synced marketplaces from claude.ai use the connection, not user git credentials. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Credential-like env vars are stripped from a `headersHelper` run when the command comes from a marketplace entry or project settings. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md

### Q5 Managed / org config

- Yes. Managed settings (managed-settings.json at the platform system path, MDM, or server-managed from the claude.ai console) can carry hooks, marketplaces, and plugins. Source: https://code.claude.com/docs/en/hooks.md (managed policy row) and https://code.claude.com/docs/en/plugins/org.md
- Keys: `extraKnownMarketplaces` (register), `enabledPlugins` (force-enable `true` or block `false`), `strictKnownMarketplaces` and `blockedMarketplaces` (source allow/block lists), `disableCommandPluginSources`, `allowManagedHooksOnly`, `disableSideloadFlags`. Source: https://code.claude.com/docs/en/plugins/org.md and https://code.claude.com/docs/en/plugins/host-marketplace.md
- Exact per-OS file paths: UNCONFIRMED (managed-settings page not read). Org docs say managed file lives "at the platform's system path." Source: https://code.claude.com/docs/en/plugins/org.md
- Managed settings cannot be overridden by user files or `--settings`. Source: https://code.claude.com/docs/en/settings.md
- Pushing a hook (not plugin) via managed settings: the hooks page lists "Managed policy settings" as a hook location. Source: https://code.claude.com/docs/en/hooks.md
- Signing / checksum enforcement by admin: only the archive `sha256` pin (see Q9). No signature scheme found (UNCONFIRMED beyond the pin).

### Q6 Updates and pinning

- Auto-update: on by default only for Anthropic official marketplaces (e.g. claude-plugins-official) and claude.ai-added marketplaces; off for most others. Users or admins can set it; `autoUpdate: true` on a managed `extraKnownMarketplaces` entry. Source: https://code.claude.com/docs/en/plugins/loading.md and https://code.claude.com/docs/en/plugins/org.md
- Manual: `claude plugin update <plugin>@<name>` in the shell, or `/plugin marketplace update <name>` in a session. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- A plugin copy updates only when its computed version changes. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Pinning: `version` in plugin.json (wins over entry `version`); git sources take `ref` and `sha` (40-char commit SHA, checkout uses sha). Marketplace `ref` can be a full SHA (v2.1.324+). Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md and https://code.claude.com/docs/en/plugins/manifest-reference.md
- Archive: `sha256` pin, refuses mismatched download. Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md
- Signing: UNCONFIRMED (no signature verification described on the pages read).

### Q7 Failure behaviour (hooks)

- Default timeout: 600 s for `command`, `http`, `mcp_tool`; 30 s for `prompt`; 60 s for `agent`. Some events default to 30 s (UserPromptSubmit, Interrupt, PreModelSwitch, PostModelSwitch) or 10 s (MessageDisplay). Source: https://code.claude.com/docs/en/hooks.md
- On timeout, Claude Code "cancels it and discards its output." Source: https://code.claude.com/docs/en/hooks.md
- Default is fail-open on most events: "On most events, when a hook fails or times out, Claude Code still carries out the action." Source: https://code.claude.com/docs/en/hooks.md
- `onFailure: "block"` (or `"continue"`) makes failure block; requires Claude Code v2.1.295 or later. Source: https://code.claude.com/docs/en/hooks.md
- Command hook exit 2 is a blocking error. Source: https://code.claude.com/docs/en/hooks.md

### Q8 HTTP hook fields (exact)

- Fields: `type: "http"`, `url` (required), `headers` (optional object), `allowedEnvVars` (optional array), `onFailure` (optional), `timeout` (common field, seconds). Source: https://code.claude.com/docs/en/hooks.md
- headersHelper or helper command for http hooks: NO (not described). Source: https://code.claude.com/docs/en/hooks.md
- Interpolation syntax: `"Authorization": "Bearer $MY_TOKEN"` or `${VAR_NAME}`; `allowedEnvVars: ["MY_TOKEN"]`. Source: https://code.claude.com/docs/en/hooks.md
- `allowedEnvVars`: whitelist of env var names that may be interpolated; unlisted references become empty strings. Source: https://code.claude.com/docs/en/hooks.md
- `onFailure` values: `"continue"` or `"block"`; default when unset: the action proceeds on failure for most events. Source: https://code.claude.com/docs/en/hooks.md
- Managed controls: `allowedHttpHookUrls` and `httpHookAllowedEnvVars` restrict http hooks. Source: https://code.claude.com/docs/en/hooks.md
- Sandbox: with Bash sandbox on, the host must be in `sandbox.network.allowedDomains`. Source: https://code.claude.com/docs/en/hooks.md

### Q9 Archive source, headers, helpers, update, version

- Archive `sha256`: inside the plugin entry's `source` object, beside `url`: `"source": {"source": "archive", "url": "...", "sha256": "<64 hex>"}`. Claude Code refuses a download that does not match. Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md
- Archive constraints: https only, no loopback/link-local/metadata hosts; zip up to 256 MiB; 120 s; at most 5 redirects. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Marketplace `url` source: `headers` (object) and `headersHelper` (command). Shape: `headersHelper` prints one JSON object of header names to string values on stdout, exit 0, within 10 s. Example output: `{"Authorization": "Bearer eyJhbGciOiJSUzI1NiJ9"}`. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Plugin entry: `headers` and `headersHelper` beside `source`; `headersHelper` requires `"strict": false` on the entry. Source: https://code.claude.com/docs/en/plugins/marketplace-reference.md and https://code.claude.com/docs/en/plugins/host-marketplace.md
- How often the helper runs: marketplace-level helper runs before each fetch of marketplace.json and before each archive download on that origin, reusing one run's output for up to 60 s. Plugin-entry helper runs only when a user installs or updates that one plugin by itself, after accepting the command. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Auto-update skips a plugin whose entry declares `headersHelper`. Source: https://code.claude.com/docs/en/plugins/loading.md
- Plugin `version` role: manifest `version` takes precedence over entry `version`; if set, users stay on that version until it changes. If unset, git sources use commit SHA (12 chars), archive uses sha256 (pin or downloaded digest), npm is `unknown`. Source: https://code.claude.com/docs/en/plugins/loading.md and https://code.claude.com/docs/en/plugins/manifest-reference.md
- Auto-update timing: after the first user message in an interactive session, a random delay up to 10 minutes, then refresh of marketplaces with auto-update on. Source: https://code.claude.com/docs/en/plugins/loading.md

### Q10 Plugin-shipped files and executables

- Yes. `${CLAUDE_PLUGIN_ROOT}` resolves in hook `command` and `args`; exec-form (`command` plus `args`) avoids quoting issues. Quote: `"command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/scripts/format.js"]`. Source: https://code.claude.com/docs/en/hooks.md and https://code.claude.com/docs/en/plugins/manifest-reference.md
- Also exported to hook processes: `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_OPTION_<KEY>`. Source: https://code.claude.com/docs/en/plugins/manifest-reference.md
- `CLAUDE_PLUGIN_ROOT` changes on each plugin version; keep state in `CLAUDE_PLUGIN_DATA`. Source: https://code.claude.com/docs/en/plugins/manifest-reference.md
- Shipping executables: a `bin/` directory is put on the Bash tool PATH while enabled. claude.ai/Cowork reject a plugin with a top-level `bin/` in org sync. Source: https://code.claude.com/docs/en/plugins/manifest-reference.md and https://code.claude.com/docs/en/plugins/host-marketplace.md
- Zip execute bit: UNCONFIRMED. No page read states whether the execute permission survives archive extraction. Extraction limits are listed (100,000 entries, 512 MiB per file, 1 GiB total, ratio 50x); no permission note. Source: https://code.claude.com/docs/en/plugins/host-marketplace.md
- Node dependencies: installed from a lockfile at copy time (npm or Bun), no lifecycle scripts, 60 s timeout. Source: https://code.claude.com/docs/en/plugins/loading.md

## Version

- The docs describe features tagged with minimum versions up to v2.1.339 and beyond (e.g. `onFailure` needs v2.1.295; archive headers v2.1.238; `command` source v2.1.x). The current Claude Code release the docs describe is not stated as a single version: UNCONFIRMED. Source: https://code.claude.com/docs/en/hooks.md
