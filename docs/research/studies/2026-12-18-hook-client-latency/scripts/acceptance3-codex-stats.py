#!/usr/bin/env python3
"""python3 -I acceptance3-codex-stats.py <work dir> <evidence dir>: Codex hooks (timed by the wrapper around the installed command), n=100 sessions.
Discard rule (acceptance3-discard-rule.md): a sample whose session window holds no Server-Timing row of the front is discarded; never for being slow."""
import csv, sys
work, ev = sys.argv[1:3]
runs = {int(r[3]): (int(r[4]), int(r[5]), float(r[6])) for r in csv.reader(open(f"{work}/runs.tsv"), delimiter="\t") if r[1] == "codex" and r[2] == "c3"}
tm = [int(r[0]) for r in csv.reader(open(f"{work}/server-timing.tsv"), delimiter="\t") if r and r[0].isdigit() and len(r) > 3 and r[3]]
rows = []
for r in list(csv.reader(open(f"{work}/codex3.tsv"), delimiter="\t"))[1:]:
    n = int(r[0])
    if n == 0 or n not in runs: continue
    t0, t1, load = runs[n]
    ok = any(t0 <= t <= t1 + 50 for t in tm)
    rows.append((r[1], n, float(r[2]), load, "kept" if ok else "discard-no-server-timing", r[3]))
with open(f"{ev}/acceptance3-codex-samples.tsv", "w") as f:
    f.write("event\trun\tms\tload1_at_end\tverdict\trc\n")
    for r in rows: f.write("\t".join(str(x) for x in r) + "\n")
def pct(v, p):
    v = sorted(v); k = (len(v) - 1) * p; i = int(k); j = min(i + 1, len(v) - 1); return v[i] + (v[j] - v[i]) * (k - i)
out = ["| Event | n kept | discarded | p50 | p95 | max | n > 50 ms | p50 | p95 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |"]
for e in ("SessionStart", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop"):
    v = [r[2] for r in rows if r[0] == e and r[4] == "kept"]; d = sum(1 for r in rows if r[0] == e and r[4] != "kept")
    if v: out.append(f"| {e} | {len(v)} | {d} | {pct(v,.5):.1f} | {pct(v,.95):.1f} | {max(v):.1f} | {sum(1 for x in v if x>50)} | {'PASS' if pct(v,.5)<=30 else 'FAIL'} | {'PASS' if pct(v,.95)<=50 else 'FAIL'} |")
ls = [r[3] for r in rows]
out += ["", f"load1 at the end of each session: min {min(ls):.2f}, median {sorted(ls)[len(ls)//2]:.2f}, max {max(ls):.2f}"]
open(f"{ev}/acceptance3-codex-table.md", "w").write("\n".join(out) + "\n"); print("\n".join(out))
