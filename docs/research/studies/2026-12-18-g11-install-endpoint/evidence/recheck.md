# Re-check by the architect (2026-12-18)

Pages downloaded with curl on 2026-12-18 and grepped; the excerpts below are verbatim (line-wrapped by the page). Docs © Anthropic / OpenAI, quoted for review.

## Claude Code: hooks.md (https://code.claude.com/docs/en/hooks.md, 306,243 bytes; full page searched)

- The word `headersHelper` appears once, and only for marketplace commands (line 286). No helper exists for `http` hooks: CONFIRMED by full-text search.

```text
| `headers` | no | Additional HTTP headers as key-value pairs. Values support environment variable interpolation using `$VAR_NAME` or `${VAR_NAME}` syntax. Only variables listed in `allowedEnvVars` are resolved |
| `allowedEnvVars` | no | List of environment variable names that may be interpolated into header values. References to unlisted variables are replaced with empty strings. Required for any env var interpolation to work |
| `onFailure` | no | Whether the action that triggered the hook goes ahead when the hook fails: `"continue"` or `"block"`. See [Block the action when a hook fails](#block-the-action-when-a-hook-fails) for `"block"` and for leaving the field unset. Requires Claude Code v2.1.295 or later |
| `input` | no | Arguments passed to the tool. String values support `${path}` substitution from the hook's [JSON input](#hook-input-and-output), such as `"${tool_input.file_path}"` |
On `PreToolUse`, Claude Code refuses the tool call the hook was checking. On other events such as `UserPromptSubmit`, `PostToolUse`, and `Stop`, the error is [non-blocking](#exit-code-output). (this is said of an mcp_tool answer that cannot be read)
`SessionStart` at launch, including with `--continue` or `--resume`, and every `Setup` event fire before the session's MCP servers are available to hooks. Claude Code skips their `mcp_tool` hooks without calling the tool, and the [debug log](#debug-hooks) records `mcp_tool hooks are not available for the 'SessionStart' hook event (no MCP client context)`, or the same message naming `Setup`. When `SessionStart` fires 
* Claude Code also blocks marketplace [`headersHelper` commands](https://code.claude.com/docs/en/plugins/host-marketplace#authenticate-archive-downloads) unless [`disableCommandPluginSources`](https://code.claude.com/docs/en/settings-reference#disablecommandpluginsources) is explicitly set to `false`, except for a marketplace that managed settings themselves declare
```

## Claude Code: host-marketplace.md (https://code.claude.com/docs/en/plugins/host-marketplace.md)

```text
| Place | Downloads that get the headers | When Claude Code runs a `headersHelper` set there |
| :- | :- | :- |
| Marketplace `url` source | Archive downloads on the marketplace URL's origin, meaning the same scheme, host, and port | Before each fetch of the marketplace's `marketplace.json` and before each archive download on that origin. Claude Code reuses one run's output for up to 60 seconds |
| Plugin entry | That entry's download only | Only when a user [installs or updates that one plugin by itself](#how-users-accept-a-headershelper-command) |
You declare a marketplace `url` source's `headersHelper` in a settings file, such as an [`extraKnownMarketplaces`](https://code.claude.com/docs/en/settings-reference#extraknownmarketplaces) entry, rather than in the catalog the marketplace publishes. Claude Code therefore doesn't ask the user to accept it on each install or update. Instead, the settings file that declares it decides when Claude Code runs it:

| Settings file | When Claude Code runs the command |
| :- | :- |
| User settings, a `--settings` file, or a managed settings file on the machine | Without asking, including during a background marketplace refresh |
| A project's `.claude/settings.json` or `.claude/settings.local.json` | Only after the user accepts the [workspace trust dialog](https://code.claude.com/docs/en/permissions.md#what-runs-before-you-trust-a-folder) for that folder itself. A `-p` or SDK session doesn't count as accepting it, and neither does trust granted to a parent folder |
| Server-managed settings | In an interactive session where Claude Code [asks for approval](https://code.claude.com/docs/en/server-managed-settings.md#security-approval-dialogs), only after the user approves the delivered settings. In one where Claude Code skips the dialog, without asking |
```

## Claude Code: loading.md (https://code.claude.com/docs/en/plugins/loading.md)

```text
Auto-update also skips a plugin whose marketplace entry declares a `headersHelper`. [Installs and updates that refuse a command instead of asking](https://code.claude.com/docs/en/plugins/host-marketplace.md#installs-and-updates-that-refuse-the-command-instead-of-asking) explains when such a plugin appears in the `/plugin` **Errors** tab and how you update it from there.
```

## Claude Code: marketplace-reference.md (https://code.claude.com/docs/en/plugins/marketplace-reference.md)

```text
| `Plugin "x" sets headersHelper but is not "strict": false` | Error | `plugins[i].headersHelper`, on an `archive` entry |
| `Plugin "x" fetches its archive with a headersHelper but sets no sha256 pin` | Warning | `plugins[i].source.sha256` |
```

## Claude Code: manifest-reference.md (https://code.claude.com/docs/en/plugins/manifest-reference.md), userConfig

```text
`userConfig` declares values Claude Code prompts the user for when the plugin is enabled, so users don't edit `settings.json` themselves.
      "sensitive": true
```

## Codex: hooks (https://developers.openai.com/codex/hooks, redirects 200 to https://learn.chatgpt.com/docs/hooks)

Text extracted from the HTML (tags stripped):

```text
command and mcp_tool handlers are supported. prompt and agent handlers are parsed but skipped.
System (macOS and Linux) /etc/codex/hooks.json ... User $CODEX_HOME/hooks.json ... Trusted project .codex/hooks.json
Enabled plugins can also supply bundled hooks through their manifest or, by default, hooks/hooks.json in the plugin root.
```

## Codex: managed configuration (https://developers.openai.com/codex/enterprise/managed-configuration → https://learn.chatgpt.com/docs/enterprise/managed-configuration)

```text
If your users don't sign in to Codex with ChatGPT, you can distribute defaults and requirements to Codex CLI and the desktop app from an HTTPS endpoint you operate.
```

## Cursor: docs redirect (measured)

```text
$ curl -sS -o /dev/null -w "%{http_code} %{redirect_url}" https://cursor.com/docs/hooks
308 https://docs.grok.com/build/agents-window/hooks
```

So no primary Cursor hooks page was read; Cursor findings are from search excerpts and are graded low.

## Claude Code: loading.md, cache and version rules (re-checked for F14 and F15)

```text
Plugins load at session start from `installed_plugins.json` and the cache without using the network. After the session starts, Claude Code checks the declared marketplaces in the background:
Claude Code computes a version for every plugin it installs, and that version is how it detects an update. `claude plugin update` and background auto-update compute the version again and don't replace the cached copy when it matches what `installed_plugins.json` records. An update that you start can still [retry an unfinished de
When the refresh fails, the install proceeds from the cached catalog and `claude plugin install` reports `marketplace not refreshed`.
```

## Claude Code: exec form, plugin paths and user_config (hooks.md), re-checked after the review

```text
**Exec form** runs when `args` is present. Claude Code resolves `command` as an executable on `PATH` and spawns it directly with `args` as the argument vector. There is no shell, so each `args` element is one argument exactly as written, and path placeholders like `${CLAUDE_PLUGIN_ROOT}` are substituted into `command` and into each `args` element as plain strings.
Plugin hooks additionally substitute [`${user_config.*}`](https://code.claude.com/docs/en/plugins/manifest-reference#user-configuration) values, in exec form only: the value is substituted into `command` and into each `args` element as a plain string, so no shell re-parses it.
```

## Claude Code: directory marketplaces and manual update (marketplace-reference.md, host-marketplace.md)

```text
| `directory` | `path` | A path to a directory | Loads | Allows the same path | Blocks the same path |
| `path` | `directory` | The marketplace root, the directory that contains `.claude-plugin/marketplace.json` |
A relative path resolves only when Claude Code has the marketplace's files, so check the [marketplace source](#marketplace-sources) type:

* **`github`, `git`, `file`, and `directory`**: Claude Code has the marketplace's files.
* **`url`**: Claude Code fetches only `marketplace.json`, so relative paths can't resolve. Give each plugin an object source instead, such as `github` or `git-subdir`.
Without auto-update, users receive your changes when they run `/plugin marketplace update <name>` in a session or `claude plugin update <plugin>@<name>` in the shell.
```

## Context of the headersHelper block (hooks.md lines 280-286)

The bullet that blocks marketplace `headersHelper` commands unless `disableCommandPluginSources` is `false` sits under this lead sentence, so it applies only when managed settings set `allowManagedHooksOnly`:

```text

```

## harness-kit code, checked after the review

```text
packages/hooks/src/endpoint/admission.ts:48 and :67 refuse a request whose content-type is not JSON with 415 (trusted-proxy and loopback branches).
.gitlab-ci.yml publish:image publishes ${IMAGE_NAME}:main-${CI_PIPELINE_IID} on every default-branch pipeline (rules: CI_COMMIT_BRANCH == CI_DEFAULT_BRANCH).
```
