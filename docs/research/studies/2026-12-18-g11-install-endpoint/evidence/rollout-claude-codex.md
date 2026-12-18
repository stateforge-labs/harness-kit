# Rollout evidence: Claude Code plugins/managed settings and Codex managed config/hooks

Access date for every source below: 2026-12-18. Primary vendor docs only. Where a fact could not be confirmed from these sources it is marked UNCONFIRMED. Quotes come from WebFetch page reads; treat them as close paraphrase unless marked verbatim in the source.

## Sources read

Claude Code (code.claude.com):
- https://code.claude.com/docs/en/settings-reference.md (read to offset 0-100000 only; the page is about 496K characters and the `pluginConfigs` section was not reached)
- https://code.claude.com/docs/en/plugins/loading.md (full read)
- https://code.claude.com/docs/en/plugins/org.md (full read)
- https://code.claude.com/docs/en/managed-settings.md (read via a grep of the saved fetch output for file paths, drop-ins and marketplace keys)
- https://code.claude.com/docs/en/plugins/manifest-reference.md (full read)

Codex (OpenAI docs; developers.openai.com pages 308-redirect to learn.chatgpt.com, and the redirect was followed manually):
- https://learn.chatgpt.com/docs/enterprise/managed-configuration (mirror of https://developers.openai.com/codex/enterprise/managed-configuration)
- https://learn.chatgpt.com/docs/enterprise/configuration-server (mirror of https://developers.openai.com/codex/enterprise/configuration-server)
- https://learn.chatgpt.com/docs/hooks (mirror of https://developers.openai.com/codex/hooks)

Budget was spent after these reads. Not read: the Claude Code hooks reference, the marketplace reference, the Claude Code settings page beyond its first 100K characters, and the Codex hooks/managed_dir reference page.

## Answers

### Q1 pluginConfigs shape, settings-set userConfig, sensitive storage
- Shape of `pluginConfigs`: UNCONFIRMED. The settings-reference index row reads "Store the answers you gave a plugin's configuration dialog", with scope "User or managed" (https://code.claude.com/docs/en/settings-reference.md, read 2026-12-18). The schema section was not reached.
- Non-sensitive `userConfig` values are saved under `pluginConfigs` in the user's `settings.json`. Sensitive values go to Claude Code's credential store instead (https://code.claude.com/docs/en/plugins/manifest-reference.md, "Where values are stored", 2026-12-18).
- Whether user, project or managed settings can pre-set `userConfig` values so the user is not prompted: UNCONFIRMED. The manifest page says only that values are "prompted for when the plugin is enabled". The scope "User or managed" on `pluginConfigs` suggests a managed source can hold it, but that is an inference, not a stated rule.
- Sensitive values are never written to settings files. Inside a skill or agent body a sensitive value is replaced by a placeholder (manifest-reference, 2026-12-18).

### Q2 Failed refresh or update: does the installed plugin stay enabled and run?
- Session start: "Plugins load at session start from `installed_plugins.json` and the cache without using the network" (https://code.claude.com/docs/en/plugins/loading.md, 2026-12-18). An installed plugin therefore does not depend on the marketplace being reachable at start.
- Refresh before install: "When the refresh fails, the install proceeds from the cached catalog and `claude plugin install` reports `marketplace not refreshed`" (loading.md, 2026-12-18).
- Failed dependency install: "If the install fails or is skipped, the plugin still loads" (loading.md, 2026-12-18).
- Explicit rule for a failed auto-update, a 401, or a sha256 mismatch keeping the old copy enabled: UNCONFIRMED. The loading page covers the three cases above and does not name these failure modes.

### Q3 Rollback 1.3.0 to 1.2.0 and version pinning
- Comparison "changed" versus "greater": UNCONFIRMED as an explicit rule. The loading page says `claude plugin update` and auto-update "compute the version again and don't replace the cached copy when it matches what `installed_plugins.json` records" (https://code.claude.com/docs/en/plugins/loading.md, 2026-12-18). This implies replacement on any mismatch ("changed"), but it does not say "greater".
- Version precedence: "The `version` field in the plugin's manifest comes first. Then the `version` field in the plugin's marketplace entry" (loading.md, 2026-12-18). A manifest pinning 1.3.0 therefore keeps the marketplace entry's 1.2.0 from taking effect.
- Pinning: a manifest `version` pins the plugin: "Setting it pins the plugin to that version until you change it" (https://code.claude.com/docs/en/plugins/manifest-reference.md, 2026-12-18). Pinning is done by the plugin author in `plugin.json`, not by an admin.
- Admin pinning key in managed settings: none found. The org page lists the plugin keys and a "can't enforce" section, and neither names a version pin (https://code.claude.com/docs/en/plugins/org.md, 2026-12-18). Settings-reference `minimumVersion` and `requiredMinimumVersion` apply to the Claude Code CLI, not to plugins (settings-reference index, 2026-12-18).
- Admin rollout to a channel: UNCONFIRMED as a single key. The org page describes separate marketplaces per release channel (`stable-tools` / `latest-tools`), delivered through separate managed settings (org.md, "Assign release channels to user groups", 2026-12-18).

### Q4 Managed settings file path, `url` marketplace with headersHelper and autoUpdate
- Linux: `/etc/claude-code/managed-settings.json`. macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`. Windows: `C:\Program Files\ClaudeCode\managed-settings.json` (https://code.claude.com/docs/en/managed-settings.md, read 2026-12-18).
- Drop-ins: `managed-settings.d/*.json` next to the main file. Claude Code merges `managed-settings.json` first, then drop-ins in alphabetical order (managed-settings.md, 2026-12-18).
- `url` marketplace entry shape. The docs give the source object, `{ "source": "url", "url": "https://plugins.example.com/marketplace.json" }` (https://code.claude.com/docs/en/plugins/org.md, 2026-12-18). The `extraKnownMarketplaces` entry form is shown in org.md with a github source: `"<name>": { "source": { "source": "github", "repo": "..." }, "autoUpdate": true }`. The `url` form therefore follows as `"<name>": { "source": { "source": "url", "url": "https://.../marketplace.json" }, "autoUpdate": true }`. This shape is an inference from the two examples; no full `url` example was fetched.
- `headersHelper` on a marketplace: the key exists. Auto-update "skips a plugin whose marketplace entry declares a `headersHelper`" (https://code.claude.com/docs/en/plugins/loading.md, 2026-12-18). Its exact field shape inside `extraKnownMarketplaces`: UNCONFIRMED.
- Allowed in the managed file: the managed-settings page says a `headersHelper` command is blocked by `disableCommandPluginSources` "except for a marketplace that managed settings themselves declare" (managed-settings.md, 2026-12-18). So a managed-declared marketplace with `headersHelper` is not blocked by that key when it is set.
- `autoUpdate: true` together with `headersHelper`: the docs do not refuse it. The effect is that plugin auto-update skips such marketplaces (loading.md, 2026-12-18). Whether marketplace-level refresh still runs is UNCONFIRMED.

### Q5 Exec-form hooks and `${user_config.KEY}`
- Substitution rule: `${user_config.KEY}` is substituted in "exec-form hook `args`", as well as in MCP server config, LSP config, and skill and agent content (https://code.claude.com/docs/en/plugins/manifest-reference.md, "Reference a saved value", 2026-12-18).
- Shell-form restriction: "Shell-form hook commands, monitor commands, and MCP `headersHelper` reject `${user_config.*}`". A component that uses it there "fails with an error instead of running" (manifest-reference, "Fields that run through a shell", 2026-12-18).
- Shell-form alternative: the hook's environment exports `CLAUDE_PLUGIN_OPTION_<KEY>` (uppercased key). Example: `$CLAUDE_PLUGIN_OPTION_API_TOKEN` for `api_token` (manifest-reference, 2026-12-18).
- Exact `command` plus `args` field shape: the manifest page says to "use exec form with `args` so each path is one argument". The exec-form anchor on the hooks reference was not read, so the full JSON shape is UNCONFIRMED here.

### Q6 Codex self-hosted configuration endpoint
- How the CLI is pointed at it: a `[config_server]` table with `base_url`, in the system `requirements.toml`. Path: `/etc/codex/requirements.toml` on Linux and macOS, `%ProgramData%\OpenAI\Codex\requirements.toml` on Windows. The page says "Only local administrator-controlled requirements can select the server" (https://learn.chatgpt.com/docs/enterprise/configuration-server, 2026-12-18; the fetch summary is not verbatim for this line). No environment variable was mentioned in the page as read.
- Auth on the request: optional. By default Codex fetches "without credentials". Optional `[config_server.oauth]` with `authorization_url`, `token_url`, `client_id`, and optional `redirect_port`. It uses OAuth authorization code with PKCE and sends the token in the `Authorization` header (configuration-server, 2026-12-18). No token-helper command is described. The user runs `codex login` in a terminal to sign in.
- Fetch frequency: Codex "loads your settings at startup" and "can start with cached settings and refresh them in the background" (configuration-server, 2026-12-18). Refresh interval: UNCONFIRMED.
- Unreachable endpoint: fail-open or fail-closed for the CLI: UNCONFIRMED. The desktop app is documented as "startup pauses" if it "can't load the required settings" (configuration-server, 2026-12-18). The condition for falling back to cache is not stated.
- Response format: HTTP 200 with a JSON bundle. `config_toml.enterprise_managed` holds defaults as `config.toml` text. `requirements_toml.enterprise_managed` holds enforced requirements as `requirements.toml` text. Each entry has `id`, `name`, `contents`. Use an empty array for an unused category (configuration-server, 2026-12-18).

### Q7 Can the endpoint define hooks, and where must managed hook scripts live?
- Hooks from system, MDM, cloud, or `requirements.toml` are "marked as managed, trusted by policy, and can't be disabled from the user hook browser" (https://learn.chatgpt.com/docs/hooks, 2026-12-18).
- Managed hook scripts: `managed_dir` (macOS/Linux) or `windows_managed_dir` (Windows) is where scripts for hooks declared in `requirements.toml` must be installed. Codex does not distribute them; enterprise tooling must install and update them (learn.chatgpt.com/docs/hooks, 2026-12-18). `managed_dir` adds no `hooks.json` search location.
- Endpoint-defined hooks: the endpoint delivers `requirements_toml` text, so hooks written there would be managed (inference). The managed-config page says requirements can constrain "managed hooks" and that "managed hooks can be configured in Edit as TOML" (https://learn.chatgpt.com/docs/enterprise/managed-configuration, 2026-12-18). The configuration-server page does not mention hooks. Hook declaration from the endpoint is therefore inferred, not stated.
- Other: `allow_managed_hooks_only = true` skips user, project, session and plugin hooks but still loads managed hooks (learn.chatgpt.com/docs/hooks, 2026-12-18).

### Q8 Codex trust for user-level `$CODEX_HOME/hooks.json`
- Yes, review is needed. Non-managed hooks, including `$CODEX_HOME/hooks.json`, need review first. Codex requires you to "review and trust the exact hook definition" before it runs (https://learn.chatgpt.com/docs/hooks, 2026-12-18).
- Trust is recorded against a hash of each hook. "New or changed hooks are marked for review and skipped until trusted" (learn.chatgpt.com/docs/hooks, 2026-12-18). The storage location of the trust record (file or config key): UNCONFIRMED.
- Approval path: run `/hooks` in the CLI. A startup warning points there when review is needed (learn.chatgpt.com/docs/hooks, 2026-12-18).
- Install-script implication: the install script cannot tell from the docs whether it may pre-record trust. A user-level command hook therefore needs the user to approve it in `/hooks` unless the hook is delivered as a managed hook. Pre-trust by an install script: UNCONFIRMED. `--dangerously-bypass-hook-trust` runs hooks without persisted trust for one invocation; it is for one-off automation that already vets hooks (learn.chatgpt.com/docs/hooks, 2026-12-18).
