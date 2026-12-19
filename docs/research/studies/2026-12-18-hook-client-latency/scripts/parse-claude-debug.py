#!/usr/bin/env python3
"""Hook durations as Claude Code ran them, from a --debug-file log.
command hooks: the '(N ms)' of 'Hooks: <Event>:<matcher> [...] finished with status S (Nms)'.
http hooks: response timestamp minus POST timestamp (1 ms resolution).
python3 parse-claude-debug.py <variant> <debug.log>  -> TSV rows: variant, seq, event, ms"""
import re, sys
from datetime import datetime
variant, path = sys.argv[1], sys.argv[2]
ts = lambda line: datetime.strptime(line[:24], "%Y-%m-%dT%H:%M:%S.%fZ")
seq, post = 0, None
for line in open(path, encoding="utf-8", errors="replace"):
    m = re.search(r"Hooks: (\w+):\S+ \[.*\] finished with status \d+ \((\d+)ms\)", line)
    if m:
        seq += 1; print(f"{variant}\t{seq}\t{m.group(1)}\t{m.group(2)}"); continue
    if "Hooks: HTTP hook POST to" in line: post = ts(line); continue
    if "Hooks: HTTP hook response status" in line and post:
        seq += 1; print(f"{variant}\t{seq}\thttp\t{(ts(line) - post).total_seconds() * 1000:.0f}"); post = None
