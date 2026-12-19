# Claude Code 2.1.353: http hook header interpolation and connection reuse (live probe, 2026-12-18)

Setup: `claude -p` (model haiku), `--setting-sources ""`, one settings file per run, http hooks on PreToolUse and PostToolUse (matcher
Bash) to a loopback echo server (`scripts/header-echo.ts`) that logs whether `x-harness-hooks-secret` arrived, its length and whether it
matched (never the value), and the client TCP port. Header value `$HH_SECRET`, `allowedEnvVars: ["HH_SECRET"]`. The test value is a
throwaway string, not a credential.

Run 1: the variable set only in the settings file's `env` block:

```text
2026-12-19T02:23:48.757Z	/hook/claude	secret_len=16	matches=true	client_port=41154
2026-12-19T02:23:48.971Z	/hook/claude	secret_len=16	matches=true	client_port=41154
2026-12-19T02:23:49.142Z	/hook/claude	secret_len=16	matches=true	client_port=41154
2026-12-19T02:23:49.164Z	/hook/claude	secret_len=16	matches=true	client_port=41154
2026-12-19T02:23:49.171Z	/hook/claude	secret_len=16	matches=true	client_port=41154
2026-12-19T02:23:49.227Z	/hook/claude	secret_len=16	matches=true	client_port=41154
```

Run 2: the variable set only in Claude Code's process environment (no `env` block):

```text
2026-12-19T02:23:55.368Z	/hook/claude	secret_len=16	matches=true	client_port=39262
2026-12-19T02:23:55.561Z	/hook/claude	secret_len=16	matches=true	client_port=39262
2026-12-19T02:23:55.798Z	/hook/claude	secret_len=16	matches=true	client_port=39262
2026-12-19T02:23:55.806Z	/hook/claude	secret_len=16	matches=true	client_port=39262
```

Observed:

- A header value interpolates a variable from the settings `env` block and from the process environment (both runs matched).
- Every hook call of one session arrived from the same client TCP port: Claude Code keeps one kept-alive connection to the hook URL for
  the session (6 calls in run 1, 4 in run 2). A new session opened a new connection.
