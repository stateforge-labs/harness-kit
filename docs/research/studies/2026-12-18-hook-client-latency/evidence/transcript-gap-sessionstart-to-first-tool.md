# SessionStart to first tool call (transcripts)

Script: `scratchpad/transcript-gap.py` (run with `nice -n 19 python3 -I`). Raw table: `scratchpad/gap-raw.txt`. Gaps in ms.

## Results (fresh sessions, source = startup)

| Group | n sessions | n with tool call | p5 | p25 | p50 | p95 | <200 ms | <600 ms | <1 s |
|---|---|---|---|---|---|---|---|---|---|
| Headless (entrypoint sdk-cli) | 1057 | 546 | 1124 | 1195 | 1591 | 3016 | 0% | 0% | 0% |
| Interactive (entrypoint cli) | 315 | 309 | 1765 | 2372 | 3143 | 34523 | 0% | 0% | 0% |
| claude-desktop | 5 | 5 | 3891 | 4351 | 4383 | 56614 | 0% | 0% | 0% |
| Codex (all) | 875 | 845 | 3119 | 3761 | 4194 | 6206 | 0% | 0% | 0% |

Other sources (n is small, not fresh starts):
- Interactive clear: n=10, p50 18820.
- Interactive compact: n=5, p50 676455.
- Interactive resume: n=1, no usable gap.
- Headless compact: n=3.
- Interactive with no SessionStart hook record: n=14, p50 1890.

The table above uses marker A, the earliest record in the file. Marker B, the SessionStart hook record, gives nearly the same numbers. For example, headless startup p5 is 1124 and p50 is 1591 on both.

## Method and limits

- Files: `~/.claude/projects/**/*.jsonl`. (the account-specific tree that `~/.claude` links to). One file holds one `sessionId`.
- Subagents: 15096 files or sessions were excluded, either because they are under `subagents/` or because they have `isSidechain`. I did not measure SubagentStart.
- Marker A: the earliest `timestamp` of any record in the file.
- Marker B: the earliest `attachment` record with type `hook_success` and `hookEvent` SessionStart. Claude Code writes this record when the hook finishes, not when it starts. Its timestamp is therefore later than the true SessionStart. B gaps are a lower bound and A gaps an upper bound. The two agree to within a few ms in the startup groups.
- First tool call: the earliest `assistant` record with a `tool_use` block. For B, only tool calls at or after the hook record count.
- Kind: the `entrypoint` field. `cli` is interactive, `sdk-cli` is headless, and `claude-desktop` is shown apart.
- Fresh versus resumed: the suffix of `hookName` (startup, resume, clear, compact). The table keeps only `startup`. `hookName` came from the first SessionStart hook record. Sessions with no hook record are labelled nohook.
- Interactive gaps include a human typing the first prompt, so they are an upper bound on harness latency. The interactive p95 (34523) comes from that.
- Headless gaps include the model's time to first token and thinking. Only 546 of 1057 fresh headless sessions made a tool call.
- Codex: the first record timestamp to the first `response_item` of type function_call, custom_tool_call or local_shell_call. Codex has no hook marker. I made no resume split.
- 24 lines failed to parse and were skipped.
- Transcripts record only when the harness wrote a line. The numbers cannot show whether a hook answered `{}`.
- No transcript content was printed.

## Conclusion

No session in any group had a first tool call earlier than 1.1 s after the start. The lowest p5 is 1124 ms (headless), and 0% of sessions are under 1 s. After a cold start, only the SessionStart hook can fall in the 200-600 ms fail-open window. PreToolUse hooks are not affected in practice.
