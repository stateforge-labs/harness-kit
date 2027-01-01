# Installed CLI reference

This guide covers the top-level commands and aliases shown by four local builds on 2027-01-01. The versions below come from `--version`. We checked `--help` and subcommand help in isolated profiles. We also ran Claude’s JSON session listing, queried the bundled Codex model catalog and tested Codex app-server methods without signing in. Paid turns, account entitlements and destructive operations were outside the audit.

Prefix subcommands and flags with the executable in the heading. Enter commands beginning with `/` **inside** the interactive terminal. For a different release, check the installed help before constructing arguments.

## Claude Code 2.1.358 · `claude`

| Purpose | Commands and behavior |
| --- | --- |
| Start a conversation | `claude [prompt]` opens the terminal. `--print` runs headlessly and supports `--output-format json` or `stream-json`. `--bg` starts a background session. |
| Find and branch | `--resume` opens the history picker or accepts an ID or name. `--continue` selects the latest conversation in the directory. Add `--fork-session` to either to create a new ID. |
| Manage running sessions | `agents --json` lists active interactive and background sessions. `--all` adds completed background sessions. `attach`, `logs`, `respawn` and `stop` (alias `kill`) operate on background sessions. |
| Remove data | `rm` can remove the background worktree while retaining the conversation. `purge` deletes local project data, including transcripts. |
| Account and permissions | `auth` manages sign-in, including `auth status`. `setup-token` creates a long-lived credential. `accept-program` reviews or trusts changed executables. `auto-mode` inspects or resets approval rules. `--setting-sources` selects user, project or local settings. |
| Integrations | `mcp` manages or serves MCP connections. `plugin` (alias `plugins`) manages extensions and marketplaces. `gateway` runs an enterprise gateway. `ultrareview` sends a review to the cloud. |
| Installation | `doctor` checks the installation and reads local settings. `import` copies configuration. `install` and `update` (alias `upgrade`) change the installed build. |

The [terminal commands](https://code.claude.com/docs/en/commands) include `/resume` and the `/model` picker. This build has no standalone model-list command. Use `--model` to select one. The [CLI](https://code.claude.com/docs/en/cli-reference) advertises `--effort` values `low`, `medium`, `high`, `xhigh` and `max`. Its `--permission-mode` choices are `manual`, `plan`, `acceptEdits`, `auto`, `dontAsk` and `bypassPermissions`. Print mode skips the workspace trust dialog.

## Codex 0.180.0 · `codex`

| Purpose | Commands and behavior |
| --- | --- |
| Run and review | `codex [prompt]` opens the terminal. `--no-daemon` avoids the shared server. `exec` (alias `e`) runs headlessly and supports `--json` events. `review` and `exec review` review code. |
| Browse and branch | `agents` opens the session browser. `resume` and `fork` offer pickers, `--last` or an explicit UUID. `--all` widens the picker beyond the current directory. `resume` also accepts a name. `exec resume` accepts an ID, name or `--last`. `exec fork <id-or-name> [prompt]` requires a source. |
| Manage history | `queue --thread <id-or-name> --message <text>` confirms submission even if a requested resume fails. `archive` and `unarchive` change visibility. `delete` permanently removes a session. |
| Inspect and configure | `debug models` prints the raw JSON catalog. `--bundled` skips refresh. `features` manages feature flags. `doctor` checks local health. `completion` generates shell completions. `help` describes subcommands. |
| Accounts and extensions | `login` and `logout` manage credentials. `login status` checks sign-in. `mcp` configures external servers. `plugin` manages plugins and marketplaces. |
| Services and execution | `sandbox` runs a command under a sandbox policy. `app-server`, `exec-server` and `remote-control` expose experimental services and tools. |
| Maintenance | `update` changes the CLI. `migrate-rollouts` previews a history migration unless given `--apply`. `migrate-nfs-db` changes database journaling in place. |

For a scripted history browser, use [app-server](https://learn.chatgpt.com/docs/app-server) over `--stdio`. After initialization, `thread/list` pages through saved sessions and `model/list` lists models. `agents` has no JSON listing. The [terminal](https://learn.chatgpt.com/docs/developer-commands?surface=cli) shows account availability in `/model`. Select a model with `--model`. The bundled catalog alone cannot establish access.

`--profile <name>` layers named settings over the user configuration. Interactive `-a` (`--ask-for-approval`) accepts `on-request` or `never`. `--sandbox` selects `read-only`, `workspace-write` or `danger-full-access`. `--approve-for-me` combines automatic review with `workspace-write`. The interactive effort override is `-c model_reasoning_effort=high`, a legacy configuration flag. `exec` accepts `--effort` and `--approvals-reviewer` (`user`, `auto-review` or `auto_review`). It rejects `-a` after `exec`. Supported effort levels depend on the model.

## Antigravity 1.6.7 · `agy`

| Purpose | Commands and behavior |
| --- | --- |
| Start or resume | `agy` opens the terminal. `--prompt-interactive` starts a turn and keeps it open. `--print` (alias `--prompt`) runs headlessly. `--conversation <id>` (alias `--resume`) selects a conversation. `--continue` resumes the latest. |
| Browse and maintain history | `agentview` opens an interactive overview. `conversations list --sort age --limit 0` lists all saved conversations. The default is 20 by size. `conversations compact` retains backups. `conversations clean` deletes history. |
| Discover and configure | `agent` and `agents` list agents. `models` lists models. `usage --json` reports quota. `login` and `logout` manage access. `login --status` checks sign-in. `mcp` manages servers. `plugin` (alias `plugins`) manages extensions. |
| Services | `acp` runs the Agent Client Protocol over stdio. `server` manages the shared local server. `--no-server` uses an embedded language server. `--hub` serves the web interface. `remote-control` manages device connections. `mic-serve` exposes microphone input to another host. |
| Maintenance | `help` describes commands. `changelog` shows releases. `install` adjusts shell setup. `update` changes the CLI. |

The [terminal](https://antigravity.google/docs/cli/reference.md) offers `/resume`, `/model` and `/fork` (alias `/branch`). Forking the active conversation is interactive. This build exposes no `--fork` flag. Use [`/hooks`](https://antigravity.google/docs/hooks.md) to inspect active hooks. `--model` selects a model. `--effort` accepts `none`, `low`, `medium`, `high`, `xhigh` and `max`. `--mode` accepts `plan`, `accept-edits` or `auto`. `--sandbox` restricts terminal actions. `--settings` applies only to that session. `--input-format stream-json` requires `--output-format stream-json` and starts a turn per input line.

## OpenCode 1.18.30 · `opencode`

| Purpose | Commands and behavior |
| --- | --- |
| Run or attach | `opencode [project]` opens the terminal. `--prompt` supplies a task. `attach <url>` connects to a server. `run [message]` supports `--format json` events. |
| Manage history | `session list --format json` lists sessions. `session delete` removes one. `--continue` or `--session <id>` resumes a session. Add `--fork` to branch on launch, `attach` or `run`. |
| Discover and configure | `models [provider]` lists models. `providers` (alias `auth`) manages credentials. `providers list` shows configured providers. `agent` lists or creates agents. `mcp` manages servers and authentication. `plugin` (alias `plug`) installs a module and updates configuration. |
| Inspect and move data | `stats` reports usage and cost. `export` writes session JSON and supports `--sanitize`. `import` accepts a file or share URL. `db` can execute SQL. `debug` inspects configuration and runtime state. |
| Services and repository work | `acp` starts a protocol server. `serve` starts the headless server. `web` also opens a browser. `github` manages the GitHub agent. `pr` checks out a pull request and starts OpenCode. |
| Maintenance | `completion` generates shell completions. `upgrade` changes the build. `uninstall` removes the installation and related files. |

The [terminal](https://opencode.ai/docs/cli/tui/) offers `/sessions` and `/models`. On the [v1 CLI](https://opencode.ai/v1/docs/cli/), `--model` takes `provider/model`. Provider-specific effort uses `run --variant`. `--auto` approves requests unless explicitly denied. `run --share` publishes the session. `--pure` disables external plugins.

## Running against a local profile

Use the intended account, working directory and executable on the same machine. Pass arguments separately. An initial prompt can start a paid turn. Prompts, logs, exports and diagnostics can expose private data. Keep secrets out of arguments and review output before sharing it. Check the target session before queuing, forking or deleting. Remote access, plugin installation and permission bypasses need explicit intent.
