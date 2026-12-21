# Claude Code: the directory marketplace

`install.sh` never writes `~/.claude/settings.json`. It prints this block (the path is the real state directory, here
the default `~/.local/share/harness-hooks`) for your dotfiles, or for
`/etc/claude-code/managed-settings.d/harness-hooks.json`:

```json
{
  "extraKnownMarketplaces": {
    "harness-hooks": { "source": { "source": "directory", "path": "/home/you/.local/share/harness-hooks/rendered/claude-marketplace" } }
  },
  "enabledPlugins": { "harness-hooks@harness-hooks": true }
}
```

- The marketplace is rendered for you, not copied from the bundle: `install.sh` builds it from the bundle's template into
  `$STATE/rendered/claude-marketplace/` (directory 0700, files 0600) on every install and refresh. It is per user (it names the binary's path), so it
  is not a bundle file. The plugin's version is `<bundle version>-<12 hex of the hooks file's sha256>`, so Claude reloads it when the hooks change.
- Every event is a command hook in exec form (no shell): `command` `$STATE/current/bin/harness-hooks`, `args` `["hook","claude","<Event>"]` (10 s). There is no `http`
  hook. A platform without a binary, or a Claude Code older than the matrix rows, gets the old shim for those events:
  `sh ${CLAUDE_PLUGIN_ROOT}/shim/run-shim.sh claude <Event>` (exec form). No helper runs inside Claude, and Claude never fetches code from the server.
- Each device needs one run of the G13 `install.sh`. The first release's own refresh lands the new bundle but keeps the
  shim hooks; the next refresh (or `sh "${XDG_DATA_HOME:-$HOME/.local/share}/harness-hooks/current/install.sh" --refresh --apply`
  by hand) runs the G13 script and switches every event to the prebuilt command.
- An entry from before G13 (`.../current/claude-marketplace`) is moved to the rendered marketplace on the next install or refresh. Any other
  `harness-hooks` entry is left as it is, and the block is printed.
- `install.sh ... --claude-config-dir <dir>` merges the same two keys into `<dir>/settings.json` (temp file plus
  rename), only when the file is absent or a regular file without those keys. Use it for a test agent's config
  directory, not for your own.
- Old `http` entries. The checkout installer's old Claude target wrote `{ "type": "http", "url": "<url>/hook", "timeout": 10 }` (60 for `WorktreeCreate`
  and `WorktreeRemove`) as the only handler of a group with no matcher. `install.sh` removes such an entry from the `settings.json` of the Claude config directory it knows (given with
  `--claude-config-dir`, or the one recorded by an earlier install; on an install and on every refresh) only when all of this holds: the file enables `harness-hooks@harness-hooks` and registers the rendered
  marketplace for it (so the prebuilt command replaces the entry); the handler has exactly the keys `type`, `url` and `timeout`; the url is `<base>/hook` or
  `<base>/hook/<harness>` for this server's url (or the old default); the timeout is the one above for that event; and the group has no matcher, no other key and no other
  handler. It prints one line per entry (`removed the old http hook (<Event> <url> => <what happens>)`, where `<what happens>` is either `replaced by the prebuilt command` or names the event or tools that the prebuilt hooks do not cover), and one `left the old http hook ... => left: <why>`
  line for an entry that looks old but fails a condition. `--apply` first copies the file to `settings.json.harness-hooks-backup.<time>.<random>` in the same
  directory (never over an earlier backup); a run without `--apply` writes nothing; where an install already exists, it prints `would remove` and `left` lines for the file as it is now. It does not know about a merge that `--apply` would do first, so it can say `left` for an entry that `--apply` then removes, and a first install prints none of these lines. To get an entry back, copy it
  from the backup into `settings.json`; to keep one, give it any extra key (for example `headers`) or another url, or the next refresh removes it again.
  `--uninstall` does not touch them.
- After a refresh swaps `current`, it runs `claude plugin update harness-hooks@harness-hooks` when `claude` is
  on `PATH` (with `CLAUDE_CONFIG_DIR` set when `--claude-config-dir` was used). Run the same command by hand after
  `install.sh --apply` or `--rollback`.
- `install.sh --check` compares the plugin version Claude has installed with the rendered marketplace.
- On a machine without a systemd user manager (macOS, most containers), restart the Claude and Codex sessions that were
  open during the upgrade from the first release. Their cached commands cannot start the login agent once the upgrade
  (or later its 8 h idle exit) has stopped it. Until a newer session's hook starts the agent again, a closed client in
  such a session denies every tool call, and an open one gets no policy.
