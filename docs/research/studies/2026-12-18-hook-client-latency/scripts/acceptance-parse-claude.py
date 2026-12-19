#!/usr/bin/env python3
"""Hook durations as Claude Code ran them (extends parse-claude-debug.py: event names for http hooks, plugin hooks only).
python3 -I acceptance-parse-claude.py <variant> <run id> <debug.log>
TSV rows: variant, run, seq, event, matcher, transport, ms, ok
  command hooks of the plugin: the '(N ms)' of 'Hooks: <Event>:<matcher> [cmd] (plugin harness-hooks@...) finished with status S (Nms)'
     transport aot (cmd has 'harness-hooks hook claude') or shim (cmd has run-shim.sh)
  http hooks (url .../hook/claude): timestamp of 'response status' minus 'HTTP hook POST to' (1 ms resolution); the event comes from the
     'Hook <Event>[:<matcher>] (<Event>) ...' line that follows; ok = status 200 and the line says success
  two POSTs in flight at once are paired with the responses oldest first (the two POSTs of one moment share a timestamp).
  http hook errors ('HTTP hook ... failed/error'): ms from POST to the error line, ok 0."""
import re, sys
from datetime import datetime

variant, run, path = sys.argv[1:4]
lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
ts = lambda line: datetime.strptime(line[:24], "%Y-%m-%dT%H:%M:%S.%fZ")
CMD = re.compile(r"Hooks: (\w+)(?::(\S+))? \[(.*?)\](?: \(plugin harness-hooks@\S+\))? finished with status (\d+) \((\d+)ms\)")
CONTROL_COMMAND = "/bin/true"  # the control phase: a command hook that does nothing, to see the floor of Claude Code's own timer
POST = re.compile(r"Hooks: HTTP hook POST to http://127\.0\.0\.1:\d+/hook/claude")
RESP = re.compile(r"Hooks: HTTP hook response status (\d+)")
ERR = re.compile(r"Hooks: HTTP hook (?!POST|response status)")
NAME = re.compile(r'"Hook (\w+)(?::(\S*))? \((\w+)\) (success|error|blocking)')
seq = 0
pending = []  # POST times not answered yet; Claude Code can have two in flight (SubagentStart beside PostToolUse)
rows = []
for i, line in enumerate(lines):
    m = CMD.search(line)
    if m and ("(plugin harness-hooks@" in line or m.group(3) == CONTROL_COMMAND):
        seq += 1
        transport = "control" if m.group(3) == CONTROL_COMMAND else "aot" if "harness-hooks hook claude" in m.group(3) else "shim" if "run-shim.sh" in m.group(3) else "command"
        rows.append((seq, m.group(1), m.group(2) or "", transport, m.group(5), 1 if m.group(4) == "0" else 0))
        continue
    if POST.search(line):
        pending.append(ts(line))
        continue
    m = RESP.search(line)
    if m and pending:
        ms = (ts(line) - pending.pop(0)).total_seconds() * 1000
        event, matcher, ok = "http", "", int(m.group(1)) == 200
        for nxt in lines[i + 1 : i + 6]:
            n = NAME.search(nxt)
            if n:
                event, matcher, ok = n.group(1), n.group(2) or "", ok and n.group(4) == "success"
                break
        seq += 1
        rows.append((seq, event, matcher, "http", f"{ms:.0f}", 1 if ok else 0))
        continue
    if ERR.search(line) and pending:
        ms = (ts(line) - pending.pop(0)).total_seconds() * 1000
        seq += 1
        rows.append((seq, "?", "", "http", f"{ms:.0f}", 0))
for r in rows:
    print("\t".join([variant, run, *map(str, r)]))
