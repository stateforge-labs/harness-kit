# Harness evidence: Gemini CLI (Google)

Access date for every source: 2026-12-18.

## Sources read

- https://geminicli.com/docs/hooks/ (fetched, primary vendor docs)
- https://geminicli.com/docs/hooks/reference/ (fetched, primary vendor docs)
- https://geminicli.com/docs/extensions/ (fetched, primary vendor docs; banner on page about replacement by Antigravity CLI)
- https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md (fetched, primary source repo docs)
- https://geminicli.com/docs/cli/enterprise/ (fetched, primary vendor docs; banner on page about replacement)
- https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ (fetched, primary vendor blog, dated 2026-05-19)
- Search results (SECONDARY, used only for pointers): https://geminicli.com/docs/cli/enterprise.md and third-party mirrors listed in a search for the system settings path; https://www.theregister.com/ai-ml/2026/05/20/bye-bye-gemini-cli-google-nudges-devs-toward-antigravity/5243605 (SECONDARY, news, not fetched)

Pages that failed to open: none.
Not fetched (budget): https://geminicli.com/docs/reference/configuration/ and https://geminicli.com/docs/admin/enterprise-controls/ and the policy engine docs. Some claims about admin policy below rely on a third-party guide (SECONDARY).

## Answers

**Q1 Hooks: lifecycle events, config, kinds**
- Events: `SessionStart`, `SessionEnd`, `BeforeAgent`, `AfterAgent`, `BeforeModel`, `AfterModel`, `BeforeToolSelection`, `BeforeTool`, `AfterTool`, `PreCompress`, `Notification`. (https://geminicli.com/docs/hooks/)
- Config: a `"hooks"` object in `settings.json`, keyed by event name, each entry with a `matcher` and a `hooks` array. Layers: project `.gemini/settings.json`, user `~/.gemini/settings.json`, system `/etc/gemini-cli/settings.json`, and extension `hooks/hooks.json`. (https://geminicli.com/docs/hooks/ ; https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)
- Hook kinds: only `type: "command"` is documented ("Currently only "command" is supported."). (https://geminicli.com/docs/hooks/reference/)
- In-process plugin code as a hook kind: UNCONFIRMED (not documented in the pages read).

**Q2 HTTP hooks, headers, env or helper for tokens**
- Direct HTTP hook: not documented; the `type` field lists only `command`. (https://geminicli.com/docs/hooks/reference/)
- Custom headers: UNCONFIRMED (no HTTP hook type, so no header config documented).
- Header from env var or token-printing helper command: UNCONFIRMED as a feature. The only documented route is a `command` hook, which could itself call HTTP from a shell script; that is my inference, not a documented pattern.
- Env vars set by the CLI for hooks (the reverse direction): `GEMINI_PROJECT_DIR`, `GEMINI_PLANS_DIR`, `GEMINI_SESSION_ID`, `GEMINI_CWD`, `CLAUDE_PROJECT_DIR`. (https://geminicli.com/docs/hooks/)

**Q3 Plugins/extensions carrying hooks; install sources**
- Extensions can package hooks in `hooks/hooks.json` inside the extension directory; the manifest is `gemini-extension.json` (fields include `name`, `version`, `description`, `mcpServers`, `settings`, `migratedTo`). Hooks are not defined in the manifest. (https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)
- `${extensionPath}`, `${workspacePath}` and `${/}` are usable in `hooks/hooks.json`. (same URL)
- Install sources documented: GitHub repository URL and local file path ("Install an extension by providing its GitHub repository URL or a local file path."). (same URL)
- npm, zip/archive, HTTPS URL, marketplace: UNCONFIRMED (not in the pages read).

**Q4 Auth on install from URL or git**
- Installing from GitHub requires `git` on the machine; the CLI copies the extension at install time. (https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)
- No install flag for auth headers, tokens or a credential helper is documented. Whether git's own credential configuration is used is an inference, not documented: UNCONFIRMED.

**Q5 Managed/org config pushing hooks or plugins**
- System settings file: `/etc/gemini-cli/settings.json` on Linux; `C:\ProgramData\gemini-cli\settings.json` on Windows; `/Library/Application Support/GeminiCli/settings.json` on macOS; overridable with `GEMINI_CLI_SYSTEM_SETTINGS_PATH`. (https://geminicli.com/docs/hooks/ lists the Linux path; the other paths are from a search summary of the official configuration docs, SECONDARY for the Windows/macOS paths and the override variable.)
- Precedence conflict between official pages: the hooks page ranks system lowest (project, then user, then system); the enterprise page says "This means the System Overrides file has the final say." (https://geminicli.com/docs/cli/enterprise/). Treat as unresolved.
- The enterprise page says these measures "should not be considered a foolproof security boundary". (https://geminicli.com/docs/cli/enterprise/)
- Whether the system file can force hooks or force/disable extensions: UNCONFIRMED. The enterprise page does not describe it.
- Admin policy directory `/etc/gemini-cli/policies`: SECONDARY (third-party guide only); not verified against official docs.

**Q6 Updates and pinning**
- Update: manual, `gemini extensions update <name>`, or `--all`; it moves to the version in `gemini-extension.json`. Auto-update is a flag at install (`--auto-update`). (https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)
- Pinning at install: `--ref <ref>` for a branch, tag or commit. (same URL)
- Consent is required again when an update changes hooks, context files, skills, sub-agents, commands, policy files, MCP entries, settings or other extension files; not when only `version` changes. (same URL)
- Checksums or signing: UNCONFIRMED (not covered in the pages read).

**Q7 Failure: timeout and exit behaviour**
- Default timeout 60000 ms (`timeout` field, milliseconds). (https://geminicli.com/docs/hooks/reference/)
- Exit code 2: blocks the action; stderr is the rejection reason. (https://geminicli.com/docs/hooks/reference/)
- Other non-zero exit codes: "Warning. A non-fatal failure occurred; the CLI continues with a warning." Effectively fail open. (https://geminicli.com/docs/hooks/reference/)
- Malformed stdout: CLI defaults to Allow and treats the output as a system message. (https://geminicli.com/docs/hooks/)
- Behaviour on timeout: UNCONFIRMED. Fail-closed mode as a config option: UNCONFIRMED (none documented; fail closed only by the hook exiting 2).

**Q8 `gemini extensions install`: sources, flags, hooks, system settings**
- Sources: GitHub repository URL, local file path. GitHub release archive: UNCONFIRMED (not in the reference page). (https://github.com/google-gemini/gemini-cli/blob/main/docs/extensions/reference.md)
- Flags: `--ref <ref>`, `--auto-update`, `--pre-release`, `--consent` (skips security prompt), `--skip-settings`. (same URL)
- Hooks in extension: yes, via `hooks/hooks.json`. (same URL)
- System settings and forcing hooks or extensions: see Q5.
- Status caveat for this harness: Google announced on 2026-05-19 that Gemini CLI is moving to Antigravity CLI (`agy`); the Gemini CLI consumer access stopped on June 18, 2026 for AI Pro/Ultra and free Code Assist users. Hooks carry over under the same name; Extensions carry over as "Antigravity plugins". (https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/ ; also banner on https://geminicli.com/docs/extensions/). The Antigravity CLI docs were not read; its install, update and hook semantics may differ.

## Version

- The pages do not state a release number. The docs are unversioned; the extension reference is from the `main` branch of google-gemini/gemini-cli as fetched on 2026-12-18.
- The vendor docs carry a banner that Gemini CLI was replaced by Antigravity CLI on June 18, 2026, so the docs may be stale for the successor product.
