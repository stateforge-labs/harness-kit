# Codex CLI 0.177.4 hook facts (raw: codex-sink.trimmed.jsonl, codex-hdr-helper.log, codex-capture.tsv, codex-wrap-us.tsv)

Setup: temporary CODEX_HOME (auth.json symlinked, nothing copied), `codex exec -m gpt-5.6-luna -c model_reasoning_effort=low
--dangerously-bypass-hook-trust`, hooks and mcp_servers given by `-c` overrides only. Scripts: scripts/codex-run.sh, codex-wrap.sh, codex-sink.ts.
Codex writes no per-hook log line. Only own timing: OTel metric `codex.hooks.run.duration_ms` (histogram, one export per run at exit;
sum/count give the mean per hook_name; integer-ms values). Enabled with `-c otel.metrics_exporter={otlp-http={endpoint=...,protocol="json"}}`.

## Q1 SessionStart + mcp_tool at launch: SKIPPED
- codex-sink.trimmed.jsonl, runs m1 and m2: first `tools/call` arrives with PreToolUse; none with SessionStart.
- OTel in the same runs: handler_type=mcp_tool, hook_name=SessionStart, status=failed, count 1, duration 0.0 ms. PreToolUse/PostToolUse: status=completed.
- The server does connect (initialize + tools/list) but after SessionStart fires.

## Q2 http_headers_helper
- Config: `mcp_servers.sink={url="http://127.0.0.1:18801/mcp",http_headers_helper="<script>"}`; script appends date +%s%N and prints {"Authorization":"Bearer test"}.
- Works on a loopback http:// URL: every sink request (initialize, initialized, GET, tools/list, 30 tools/call, DELETE) had `auth":"present"`. Runs without the helper: `auth":"absent"`.
- Frequency: codex-hdr-helper.log has 3 lines for 3 sessions (one probe + m1 + m2), each session ran it ONCE (while 30 calls went out). Once per session/connection, not per request.

## Q3 Connection reuse: YES
- Per session: 1 `initialize`, 1 `notifications/initialized`, 1 GET (SSE channel, we answered 405), 1 `tools/list`, then 28-30 tools/call all from the same client TCP peer port; DELETE at exit. (m1: peers=1, calls=30; m2: peers=1, calls=28.)
- The MCP session is Codex-wide (one per server per process); hooks share it with model tool calls.

## input templates
- Config form: `{type="mcp_tool",server="<id>",tool="<tool>",input={k="${path}"}}` inside `[[hooks.PreToolUse]]`-style tables (given inline via -c).
- Resolved paths (verified): hook_event_name, session_id, turn_id, cwd, transcript_path, model, permission_mode, tool_name, tool_use_id,
  tool_input, tool_response, tool_input.command. A value that is exactly one placeholder keeps its JSON type: `"${tool_input}"` arrived as the object {"command":"true"}.
- Whole-payload placeholder: NONE found. `"${}"` arrives literally as "${}". `${.}`, `${$}`, `${*}` and an unknown `${nope}` made the hook fail (no call sent; whole hook entry list in that run dropped except the two that worked).
  Workaround: list the common fields explicitly (the PostToolUse call carrying all of the above worked; tool_response was "" for `true`).
- Non-obvious: TOML `\${` is an invalid escape in -c values; write `${` plainly.
