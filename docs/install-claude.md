# Claude Code: the directory marketplace

`install.sh` never writes `~/.claude/settings.json`. It prints this block (the path is the real state directory, here
the default `~/.local/share/harness-hooks`) for your dotfiles, or for
`/etc/claude-code/managed-settings.d/harness-hooks.json`:

```json
{
  "extraKnownMarketplaces": {
    "harness-hooks": { "source": { "source": "directory", "path": "/home/you/.local/share/harness-hooks/current/claude-marketplace" } }
  },
  "enabledPlugins": { "harness-hooks@harness-hooks": true }
}
```

- `current` is a symlink to `versions/<serial>`. The path stays the same across updates; the plugin's version is
  `<package version>+<serial>`, so Claude sees every build as new.
- The plugin's hooks run `sh ${CLAUDE_PLUGIN_ROOT}/shim/run-shim.sh claude <Event>` (exec form). No helper runs inside
  Claude, and Claude never fetches code from the server.
- `install.sh ... --claude-config-dir <dir>` merges the same two keys into `<dir>/settings.json` (temp file plus
  rename), only when the file is absent or a regular file without those keys. Use it for a test agent's config
  directory, not for your own.
- After a signed refresh swaps `current`, it runs `claude plugin update harness-hooks@harness-hooks` when `claude` is
  on `PATH` (with `CLAUDE_CONFIG_DIR` set when `--claude-config-dir` was used). Run the same command by hand after
  `install.sh --apply` or `--rollback`.
- `install.sh --check` compares the plugin version Claude has installed with the installed bundle.
