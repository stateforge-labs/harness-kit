#!/usr/bin/env python3
"""Runs the client binary's hook command once with a fresh payload and prints: milliseconds, exit code, the answer (JSON, first 300 chars).
python3 -I acceptance2-probe.py <binary> <harness> <event> <session id>   (environment as the harness would give it)"""
import json, subprocess, sys, time
binary, harness, event, sid = sys.argv[1:5]
payload = {"session_id": sid, "transcript_path": "/tmp/none.jsonl", "cwd": "/tmp", "hook_event_name": event}
if event == "SessionStart":
    payload["source"] = "startup"
if event in ("PreToolUse", "PostToolUse"):
    payload.update({"tool_name": "Bash", "tool_input": {"command": "true"}})
t0 = time.perf_counter()
r = subprocess.run([binary, "hook", harness, event], input=json.dumps(payload).encode(), capture_output=True)
ms = (time.perf_counter() - t0) * 1000
print(f"{ms:.1f}\t{r.returncode}\t{r.stdout.decode(errors='replace').strip()[:300]}")
