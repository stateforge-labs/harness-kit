#!/usr/bin/env python3
"""Times one command, as bench.ts does (spawn to exit), for the cold rounds that need the agent stopped and the files evicted first.
python3 -I acceptance-time-cmd.py <stdin file> <command> [args...]   prints the milliseconds; exit 0 when the command printed a JSON object"""
import subprocess, sys, time
stdin, cmd = sys.argv[1], sys.argv[2:]
with open(stdin, "rb") as f:
    t0 = time.perf_counter()
    r = subprocess.run(cmd, stdin=f, capture_output=True)
    ms = (time.perf_counter() - t0) * 1000
print(f"{ms:.3f}")
sys.exit(0 if r.stdout.lstrip().startswith(b"{") else 1)
