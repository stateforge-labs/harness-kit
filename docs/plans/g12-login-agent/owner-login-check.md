# G12 owner check: one real login, then a hook in each harness

Run it on a machine that has Claude Code, Codex and OpenCode, and the gateway's `/hooks` route deployed (phase 21,
with the hooks-server image built from main after !22). Use your own Authentik account.

1. **Install.** Run the bootstrap from `docs/install-bootstrap.sh` with `--apply`:
   `sh install-bootstrap.sh https://<gateway-host>/hooks --issuer https://<authentik-host>/application/o/mcp-gateway/ --apply`.
   It prints a verification URL and a code. Open the URL, check that the code matches, and approve. Expect `logged in` and
   one line for each harness it wired. Copy the printed Claude Code settings lines into `~/.claude/settings.json`, and
   approve the Codex hook in Codex's `/hooks`.
2. **Log in (only if step 1 did not).** Run `harness-hooks login`, approve in the browser, then run
   `harness-hooks status`. Expect `logged in as <your user>, token valid for about 60 min`.
3. **One hook in each harness.**
   - Claude Code: start a session in a project and ask it to run `ls`.
   - Codex: start a session and ask it to run `ls`.
   - OpenCode: start a session and ask it to run `ls`.
4. **What to expect.**
   - No notice that says `not logged in` or `login unavailable`, and no prompt for a password or a token.
   - `ls` runs. If the project has an eng agent policy, the session starts with its text. The hooks-server log has one line per hook with
     `client_version`, and the gateway shows your user on the `/hooks` calls.
   - `harness-hooks logout`, then a new Claude Code session: the session works (fail-open) and shows
     `harness-hooks: not logged in; run 'harness-hooks login'` once.
   - Reboot or wait for the agent's idle exit, then start a session: it works without a new login (the refresh token is
     in the keyring, or in `~/.config/harness-hooks/refresh-token`).
5. **How to report.** For each of steps 1 to 4, write pass or fail, the harness, and the exact notice or error text.
   Add the output of `harness-hooks status` and `sh ~/.local/share/harness-hooks/current/install.sh --check`. Leave out
   any token, code or URL that holds a code. Send it to the G11/G12 architect (hc), or attach it to a new harness-kit
   issue.
