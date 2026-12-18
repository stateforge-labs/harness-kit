# Harness: pi (pi-mono, @mariozechner/pi-coding-agent)

Access date for every source below: 2026-12-18.

## Sources read

- https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md (read; no event, hook or package detail beyond intro and install lines)
- https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/docs (file listing only)
- https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/extensions.md (read, two pages: offset 0 and offset 100000)
- https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/packages.md (read)
- https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/settings.md (read)
- https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/security.md (read)

Not opened (budget): https://shittycodingagent.ai, configuration.md, sessions.md, rpc-extension-ui.md, mcp.md.

Failed to open: none.

## Answers

**Q1 Hooks: lifecycle events, config location, kinds**
- Events include `session_start`, `session_shutdown`, `input`, `before_agent_start`, `agent_start`, `agent_end`, `turn_start`, `turn_end`, `tool_call`, `tool_result`, `tool_execution_start/update/end`, `user_bash`. Source: https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/extensions.md (section "Lifecycle Overview" and subsections).
- No event named `stop` found. Closest is `agent_end` / `agent_settled`. UNCONFIRMED as a stop hook. Same source.
- Extensions are auto-discovered from `~/.pi/agent/extensions/` (`*.ts`/`*.js`, or `index.ts` in subdirs); project `.pi/extensions/` only after trust. Source: same extensions.md, section "Extension Locations".
- Settings key `"extensions"` lists file or directory paths. Source: https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/settings.md (section "Extensions").
- Kind: in-process TypeScript/JS modules that export a default factory receiving `ExtensionAPI`, registered via `pi.on()`. Loaded via jiti. Source: extensions.md, "Writing an Extension".
- Declarative shell or HTTP hook kinds: UNCONFIRMED (none described). Shell commands are run via `pi.exec` (no shell) from code.

**Q2 HTTP hooks: URL calls, headers, env vars, helper command**
- No declarative HTTP hook. Extensions can call HTTP via `fetch` in their code (examples in extensions.md). Source: extensions.md.
- Headers: an `headers` config field exists for HTTP MCP servers only. Source: extensions.md, section on bash/MCP (per extraction).
- Event `before_provider_headers` exists in the event list, but its semantics (what it can set) are UNCONFIRMED. Source: extensions.md, "Lifecycle Overview".
- Env var or token-helper-command for a rotating JWT on a hook HTTP call: UNCONFIRMED. The only env exposure documented is `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL` for shell hooks/bash. Source: extensions.md.
- Since extension code is arbitrary TypeScript, a JWT could be produced in code; this is inference, not a documented feature.

**Q3 Plugin/extension/package mechanism and install sources**
- Yes: "Pi packages" bundle extensions. Sources documented: npm (`npm:@example/pi-tools@1.0.0`), git (`git:github.com/example/pi-tools@v1`), local path (`./local-package`, loaded in place), and a bare https GitHub URL (treated as git). Source: https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/packages.md, section "Choose a source".
- Zip/archive: UNCONFIRMED. Marketplace: UNCONFIRMED.
- Commands: `pi install`, `pi list`, `pi remove <source>`, `pi update --extensions`, `pi -e <source>` (trial). Source: packages.md, "Install and manage packages".

**Q4 Auth on install from URL or git**
- Auth headers, tokens or git credential configuration for package installs: UNCONFIRMED. Not mentioned in packages.md. The `npmCommand` setting selects the npm binary (settings.md, "Packages").
- Security note: packages run with Pi's OS permissions. Source: https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/security.md ("Extensions execute inside the Pi process.").

**Q5 Managed/org config**
- No managed, system-wide or org-enforced settings file described. UNCONFIRMED. Source: settings.md (no such section).
- Project trust gates project-local extensions and packages: `--approve`/`--no-approve`, then a `project_trust` extension, then `~/.pi/agent/trust.json`, then `defaultProjectTrust` (default `"ask"`). Source: security.md, "defaultProjectTrust and decision order".
- Some keys are only read from agent-directory settings (`defaultProjectTrust`, `httpProxy`, `selfUpdateCommand`). Source: settings.md. Not described as an org policy.

**Q6 Updates and pinning, signing**
- Updates are manual via `pi update --extensions`. Automatic checks happen only for `-e` packages on each start and `/reload`. Source: packages.md, "Install and manage packages".
- Git tags/commits are pinned: "package updates reconcile the checkout but do not move a configured ref." Versioned npm specs are pinned. Source: packages.md, "Choose a source" / "Install and manage packages".
- Automatic updates for settings-declared packages: UNCONFIRMED. Unversioned npm and semver range behavior: UNCONFIRMED.
- Checksums or signing: UNCONFIRMED. Source checked: security.md, packages.md (none described).

**Q7 Failure: hook timeout or failure, fail open or closed**
- Throwing `tool_call` handler: the tool is blocked (fail-safe). Source: https://raw.githubusercontent.com/badlogic/pi-mono/main/packages/coding-agent/docs/extensions.md, section "Error Handling".
- Other extension errors: "Extension errors are logged, agent continues." Same section.
- Handler hang or timeout: UNCONFIRMED. No extension timeout setting found in settings.md.
- Configurable fail-open/closed mode: UNCONFIRMED.
- Subprocess: a `pi.exec` command that ignores SIGTERM gets SIGKILL after 5 seconds. Source: extensions.md, "ExtensionAPI Methods".

**Q8 Extension API, blocking, install sources, record location**
- In-process TypeScript via `pi.on(event, handler)` on a default-exported factory. Source: extensions.md, "Writing an Extension".
- Events include `tool_call`, `tool_result`, `session_start`, `tool_execution_*`, `agent_end`, and others (see Q1).
- Blocking: `tool_call` returns `{ block: true, reason?: string, terminate?: boolean }`. Handlers can mutate `event.input` in place with no re-validation. A blocked call skips execution and `tool_result`. Source: extensions.md, "Tool Events".
- `tool_result` handlers return partial patches (`content`, `details`, `isError`) that chain in load order. Source: extensions.md, "Tool Events".
- Install sources: npm, git, local path (see Q3). Source: packages.md.
- Installed packages recorded in `~/.pi/agent/settings.json` (global, `packages` array of `{ "source": ... }` objects) or `.pi/settings.json` with `-l`/`--local` (read after project trust). `-e` installs are not recorded; cached in `~/.pi/agent/tmp/extensions/`. Source: packages.md, "Install and manage packages". The exact key that `pi install` writes is UNCONFIRMED beyond the example.

## Version

No release version stated in the fetched pages. Docs reflect the pi-mono `main` branch as of 2026-12-18 (raw.githubusercontent.com, branch `main`). Version: UNCONFIRMED.
