# Harness evidence: OpenCode (opencode.ai)

Access date for every claim: 2026-12-18.

## Sources read

- https://opencode.ai/docs/plugins/ (primary, official docs; read OK)
- https://opencode.ai/docs/config/ (primary, official docs; read OK)
- https://opencode.ai/docs/policies/ (primary, official docs; read OK)
- https://opencode.ai/docs/ (primary, official docs; read OK)
- https://opencode.ai/v1/docs/plugins.md (primary, official, marked V1 in search results; read OK)
- https://opencode.ai/docs/uk/plugins and https://opencode.ai/en/docs/plugins (search hits only, not fetched)

Failed to open:
- https://raw.githubusercontent.com/anomalyco/opencode/dev/packages/plugin/src/index.ts (HTTP 404)
- https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/index.ts (HTTP 404)
- https://www.mintlify.com/anomalyco/opencode/sdk/plugin-api (HTTP 410; third-party mirror, not used)

Secondary (search snippet only, not relied on for answers): https://www.mintlify.com/code-yeongyu/oh-my-opencode/api/features/hooks and https://dev.to/einarcesar/does-opencode-support-hooks-a-complete-guide-to-extensibility-k3p

Not read: the sst/opencode and anomalyco/opencode GitHub source (both paths failed or were not reached within the budget). The GitHub repository itself was not confirmed as the canonical location.

Tool budget: 12 of 14 calls used.

## Answers

### Q1 Hooks

- Lifecycle events exist as plugin hooks. The V1 event list includes `tool.execute.before`, `tool.execute.after`, `session.created`, `session.idle`, `session.error`, `permission.asked`, `permission.replied`, `shell.env`, `command.executed`, and others. Source: https://opencode.ai/v1/docs/plugins.md (V1 page; the current page does not list events).
- A prompt-submit event is not named in the V1 list. "Prompt submit" is UNCONFIRMED as a named hook. The V1 list has `tui.prompt.append` (TUI, not a submit hook). Source: https://opencode.ai/v1/docs/plugins.md
- A "stop" event is not named. The nearest is `session.idle`. Stop is UNCONFIRMED as a separate event. Source: https://opencode.ai/v1/docs/plugins.md
- Configured in code, not a JSON hook file. A plugin is a JS/TS module exporting a function that receives `{ project, client, $, directory, worktree }` and returns a hooks object. Source: https://opencode.ai/v1/docs/plugins.md
- Hook kinds: in-process plugin code only is documented. Shell-command hooks and HTTP hooks are not documented. Source: https://opencode.ai/docs/plugins/ (only says plugins can add "tools, hooks, integrations, commands, agents").
- Plugin files load from `.opencode/plugins/` (project) and `~/.config/opencode/plugins/` (global). Source: https://opencode.ai/docs/plugins/ and https://opencode.ai/v1/docs/plugins.md

### Q2 HTTP hooks

- No HTTP hook kind is documented. A hook cannot be declared as an HTTP call in config. UNCONFIRMED for any HTTP hook type. Source: https://opencode.ai/v1/docs/plugins.md (only in-process handlers shown).
- Headers from env vars or a token-printing helper for a hook call: UNCONFIRMED. The only env-related hook is `shell.env`, which injects env vars into shell execution, not into outbound requests. Source: https://opencode.ai/v1/docs/plugins.md ("Inject environment variables into all shell execution").
- Plugin code can call fetch itself (since it is JS in-process), but the docs do not state this explicitly. Treat as UNCONFIRMED. Source: https://opencode.ai/v1/docs/plugins.md

### Q3 Plugins and extensions

- Yes. `plugins` in config (the current docs page says "plugins"; the V1 page uses singular "plugin"). Accepts npm package names with optional versions, local paths, and objects with `package` and `options`. Source: https://opencode.ai/docs/plugins/ and https://opencode.ai/v1/docs/plugins.md
- Install sources: npm (names with versions, tags, ranges, and npm-compatible Git specs via `opencode plugin add`); local directories (`./plugins/local`, `../shared/plugin`, absolute path, `file:///...`); Git via hosted shortcuts, HTTPS, or SSH with existing Git credentials, through `opencode plugin add`. Source: https://opencode.ai/docs/plugins/
- Tarball and npm alias targets are not accepted by `plugin add`. Source: https://opencode.ai/docs/plugins/
- Marketplace / zip / archive: UNCONFIRMED.
- Plugin-to-npm example in config: `"plugin": ["opencode-helicone-session", "opencode-wakatime", "@my-org/custom-plugin"]`. Source: https://opencode.ai/v1/docs/plugins.md

### Q4 Auth on install

- Git installs can use "existing Git credentials" for private repositories (SSH, HTTPS). Source: https://opencode.ai/docs/plugins/
- Auth headers, token helpers, or a `.npmrc` for npm installs: UNCONFIRMED. Source: none found.

### Q5 Managed or org config

- Yes, system-level managed settings exist. Paths: `/Library/Application Support/opencode` (macOS), `/etc/opencode` (Linux), `%ProgramData%\opencode` (Windows). "Managed settings have the highest precedence, so users and projects cannot" override them. Source: https://opencode.ai/docs/config/
- MDM: macOS `/Library/Managed Preferences/ai.opencode.managed.plist` and Windows `HKLM\SOFTWARE\Policies\opencode`. Source: https://opencode.ai/docs/policies/
- Policies can deny plugins: "a denied plugin is not loaded, however it was configured." Source: https://opencode.ai/docs/policies/
- Policies can only allow or deny. Requiring a plugin or hook to be installed is not stated. The `policies` statements have no "require" action. Source: https://opencode.ai/docs/policies/
- Remote org config from a URL: the Connected Console compiles policies from a connected account, fetched about every five minutes. Source: https://opencode.ai/docs/policies/
- A `.well-known/opencode` endpoint, `OPENCODE_CONFIG` / `OPENCODE_CONFIG_CONTENT`, or auth for a remote config URL: UNCONFIRMED. Source: https://opencode.ai/docs/config/ (not described).
- Auth for the Console policy source: "Statements follow the connected account." Details UNCONFIRMED. Source: https://opencode.ai/docs/policies/

### Q6 Updates and pinning

- Bare name or GitHub repo: stays on installed version. `name@latest` or `name@^1.2.0` (tags, ranges) update automatically; OpenCode checks on startup and every 24 hours. Exact npm versions and full Git commit hashes stay pinned. Source: https://opencode.ai/docs/plugins/
- Manual commands: `opencode plugin check` reports updates; `opencode plugin update` installs them. Source: https://opencode.ai/docs/plugins/
- Failed update: "If the new version fails to load, the previous one keeps running and stays installed." Source: https://opencode.ai/docs/plugins/
- Checksum or signing for plugins: UNCONFIRMED. Source: none found.
- Policy `plugin.use` matches by unversioned package name or absolute path; Git and URL sources match by exact npm-recorded source; only bare `*` is a wildcard. Source: https://opencode.ai/docs/policies/

### Q7 Failure

- A thrown error in a hook: the V1 example throws to block a read, but how the harness handles a thrown error or hook timeout is UNCONFIRMED. Source: https://opencode.ai/v1/docs/plugins.md
- Fail open or closed for plugins: UNCONFIRMED. Policies default to fail-open: "If nothing matches, the action is allowed." Source: https://opencode.ai/docs/policies/
- Invalid policy statements are dropped with a warning; other statements still apply. Source: https://opencode.ai/docs/policies/
- If the Console is unreachable, "Last statements for that connection stay in effect." Source: https://opencode.ai/docs/policies/
- Policies do not sandbox plugin code. Source: https://opencode.ai/docs/policies/

### Q8 Extra: npm, paths, remote config

- Version pin in the plugin array: yes, exact `name@1.2.0` stays pinned; `@latest` and ranges float. Source: https://opencode.ai/docs/plugins/
- Git URL and HTTPS URL in the array: the array examples show npm names and local paths. Git and HTTPS are documented for `opencode plugin add`. Source: https://opencode.ai/docs/plugins/
- Install at startup: "installed automatically using Bun at startup," cached in `~/.cache/opencode/node_modules/`. Source: https://opencode.ai/v1/docs/plugins.md
- Startup load per current docs: "Server startup loads cached package plugins immediately, installs missing packages in the background." Source: https://opencode.ai/docs/plugins/
- Registry: UNCONFIRMED. `.npmrc` / private registry auth: UNCONFIRMED. Source: none found.
- Local plugin dirs: `.opencode/plugins/` (project), `~/.config/opencode/plugins/` (global). A `plugins/` dir beside the config is not auto-discovered; it must be listed. Source: https://opencode.ai/docs/plugins/
- Load order: global config, project config, global plugin dir, project plugin dir. Source: https://opencode.ai/v1/docs/plugins.md
- Remote or org config via URL: none documented for config (only URL-based instruction files and skills). Org-level control is via policies (Console or MDM). Source: https://opencode.ai/docs/config/ and https://opencode.ai/docs/policies/

## Version

- The current docs describe the v2 line. Evidence: install paths `opencode-v2` and `/v2/install` and an example tag `opencode:2.0.0`. Source: https://opencode.ai/docs/ (inference; no explicit version statement). The mise install note requires `2026.10.9` or later. Source: https://opencode.ai/docs/
- The `/v1/docs/plugins.md` page is an older V1 doc set and uses `plugin` (singular). The current page uses `plugins`. The two may differ. Sources: https://opencode.ai/v1/docs/plugins.md and https://opencode.ai/docs/plugins/
- The "policies" feature requires client version notes (e.g., older clients than 2.2.3 ignore `integration.connect`). Source: https://opencode.ai/docs/policies/
