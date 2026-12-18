# Evidence: Codex CLI (OpenAI) hooks, plugins, auth, managed config

Access date for every source: 2026-12-18.
Caveat: quotes below were extracted through a summarising fetch, not copied from a raw page. Treat quoted wording as close paraphrase, not verbatim, until checked against the live page.

## Sources read

- https://developers.openai.com/codex/hooks redirects (308) to https://learn.chatgpt.com/docs/hooks (read, primary, OpenAI docs)
- https://learn.chatgpt.com/docs/config-file/config-reference (read, primary; redirected from https://developers.openai.com/codex/config-reference)
- https://github.com/openai/codex/tree/main/docs (read, primary; file listing only, no hooks or plugin docs in the visible listing)
- https://learn.chatgpt.com/docs/enterprise/managed-configuration (read, primary; truncated, the file-path and locations section was not visible; redirected from https://developers.openai.com/codex/enterprise/managed-configuration)
- https://learn.chatgpt.com/docs/plugins (read, primary; thin on install and update mechanics)
- https://learn.chatgpt.com/docs/cli/reference (read, primary; plugin subcommands)
- WebSearch result index (SECONDARY, not read in full): third-party repos such as github.com/Fusengine/codex-plugins and github.com/affaan-m/ECC. Used only to locate pages. The claim that CLI 0.146.0 changed `plugin install` to `plugin add` is SECONDARY and UNCONFIRMED.

Failed or not fetched: https://developers.openai.com/codex/hooks (redirect, followed to learn.chatgpt.com); remaining 66692 chars of config-reference and 27882 chars of managed-configuration not read (budget spent).

## Answers

**Q1 Hooks: lifecycle events, config location, hook kinds**
- Events: SessionStart, SessionEnd, SubagentStart, PreToolUse, PermissionRequest, PostToolUse, PreModelRequest, PostModelRequest, PreCompact, PostCompact, UserPromptSubmit, SubagentStop, Stop, Interrupt. (https://learn.chatgpt.com/docs/hooks)
- Location: `hooks.json` at system path (`/etc/codex/hooks.json` on macOS/Linux per SECONDARY search summary), user `$CODEX_HOME/hooks.json`, and trusted project `.codex/hooks.json`. Or inline TOML `[[hooks.EventName]]` tables in `config.toml`. (https://learn.chatgpt.com/docs/hooks; system path row from search summary, UNCONFIRMED against the page)
- Kinds: command hooks and `mcp_tool` hooks are supported. `prompt` and `agent` handlers are "parsed but skipped". No in-process plugin-code hook kind was documented. (https://learn.chatgpt.com/docs/hooks)
- Matcher groups: `hooks.<Event>[].hooks[]`, with per-handler `async`, `commandWindows`, `additionalContextLimit`. (https://learn.chatgpt.com/docs/config-file/config-reference)

**Q2 HTTP hooks: URL, headers, env, helper**
- Hook kinds documented are command and mcp_tool only. A direct HTTP URL hook type is not documented. UNCONFIRMED that it does not exist; not found in the pages read. (https://learn.chatgpt.com/docs/hooks)
- Header support exists only for MCP HTTP servers, not hooks: `mcp_servers.<id>.http_headers` (static), `env_http_headers` (values from env vars), `bearer_token_env_var`, and `http_headers_helper` (a local command printing a JSON object of header names and values; locally connected HTTP servers only). (https://learn.chatgpt.com/docs/config-file/config-reference)
- So a rotating JWT via a helper command is documented for MCP servers, not for hooks. (same URL)

**Q3 Plugins: carry hooks, install sources**
- Plugins exist and can carry hooks: `hooks/hooks.json` in plugin root by default, or a `hooks` entry in the plugin manifest. (https://learn.chatgpt.com/docs/plugins; manifest path `.codex-plugin/plugin.json` from SECONDARY search summary)
- Plugin hooks require review and trust before they run. (https://learn.chatgpt.com/docs/plugins)
- Marketplace sources: GitHub shorthand, Git URL, SSH URL, local directory. (https://learn.chatgpt.com/docs/cli/reference)
- Local path, npm, zip/archive and HTTPS-URL plugin sources: UNCONFIRMED, not documented in pages read.
- Marketplaces are configured under `marketplaces.<name>.source` with `source_type` `git | local`. (https://learn.chatgpt.com/docs/config-file/config-reference)

**Q4 Auth on install from URL or git**
- No auth options documented for plugin marketplace git sources. The OAuth and bearer-token options apply to MCP servers. (https://learn.chatgpt.com/docs/cli/reference, reading of the plugin section; absence claim, UNCONFIRMED as complete)
- Admin workspace GitHub import exists; setup and access requirements are on a page not read. (https://learn.chatgpt.com/docs/plugins)

**Q5 Managed or org config pushing hooks and plugins**
- Admin file `requirements.toml` can define managed hooks under `[hooks]`, and `allow_managed_hooks_only = true` ignores user, project, session and plugin hooks while managed hooks still load. (https://learn.chatgpt.com/docs/hooks; search summary for the `allow_managed_hooks_only` key, UNCONFIRMED against the page)
- Managed hook scripts go in a `managed_dir` (or `windows_managed_dir`) that Codex does not populate, so enterprise tooling must install them. (SECONDARY search summary; UNCONFIRMED)
- Requirements can enforce managed hooks, which MCP servers users may enable, and which plugin marketplace sources are allowed. (https://learn.chatgpt.com/docs/enterprise/managed-configuration)
- Admins can distribute defaults and requirements "from an HTTPS endpoint you operate", for users who do not sign in with ChatGPT. (https://learn.chatgpt.com/docs/enterprise/managed-configuration)
- `managed_config.toml` is described only as legacy starting values applied at launch. (same URL)
- Setting `[features].hooks = true` in requirements pins hooks on. (SECONDARY search summary; UNCONFIRMED)
- Under cloud orchestration, command, local-config and plugin hooks are unsupported. (https://learn.chatgpt.com/docs/config-file/config-reference)
- The `requirements.toml` OS file paths were not visible: UNCONFIRMED.

**Q6 Updates and pinning**
- No plugin-level install, update or upgrade subcommand is documented. Marketplaces can be refreshed: `codex plugin marketplace upgrade [marketplace-name]`, which refreshes one or all Git marketplaces. (https://learn.chatgpt.com/docs/cli/reference)
- Automatic plugin update: UNCONFIRMED; not stated.
- Pinning: `codex plugin marketplace add <source> --ref REF` ("Use `--ref` to pin a Git ref"), shorthand `owner/repo@ref`. Also `marketplaces.<name>.ref` in config. No plugin version or commit pin documented. (https://learn.chatgpt.com/docs/cli/reference; https://learn.chatgpt.com/docs/config-file/config-reference)
- Checksums or signing: not documented. UNCONFIRMED.

**Q7 Failure: timeout and fail open or closed**
- Command hook timeout defaults to 600 seconds for most hooks; `SessionEnd` and `Interrupt` default to 1 second, maximum 3 seconds. (https://learn.chatgpt.com/docs/hooks)
- Failures are mostly fail-open: for MCP tool hooks, errors, missing servers and unavailable tools do not block the operation. For a `PreToolUse` error, timeout or malformed response, the tool "can" run. (https://learn.chatgpt.com/docs/hooks)
- Fail-closed: a hook can block an action only by returning an explicit denial. No documented fail-closed switch found. UNCONFIRMED whether one exists.
- Hooks are enabled by default; `[features] hooks = false` disables them. `features.codex_hooks` is a deprecated alias. (https://learn.chatgpt.com/docs/hooks; https://learn.chatgpt.com/docs/config-file/config-reference)
- Global flag `--dangerously-bypass-hook-trust` runs enabled hooks without persisted trust for one invocation. (https://learn.chatgpt.com/docs/cli/reference)

**Q8 Hooks file, schema, feature flag, plugins, managed config**
- File: `hooks.json` (system, `$CODEX_HOME/hooks.json`, `.codex/hooks.json` in trusted projects) or inline `[hooks]` in `config.toml`. (https://learn.chatgpt.com/docs/hooks)
- Feature flag: `features.hooks`, default on. (https://learn.chatgpt.com/docs/config-file/config-reference)
- Schema: event keys, each a list of matcher groups with a `hooks` array of handlers; handler fields include `async`, `commandWindows`, `additionalContextLimit`. Full JSON schema not read: UNCONFIRMED in detail.
- Plugin or marketplace mechanism: yes (see Q3). Plugins can carry hooks (see Q3).
- Managed files: `requirements.toml` (enterprise, can set managed hooks, MCP allow-lists, marketplace sources); `managed_config.toml` (legacy starting defaults). (https://learn.chatgpt.com/docs/enterprise/managed-configuration; https://learn.chatgpt.com/docs/hooks)

## Version

The docs read do not state a release number. Pages are served at developers.openai.com/codex and learn.chatgpt.com/docs, with the same content under both hosts. A CLI version boundary (0.146.0) appears only in a SECONDARY third-party README and is UNCONFIRMED.
