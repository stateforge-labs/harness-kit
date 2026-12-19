#!/usr/bin/env python3
"""python3 -I acceptance3-cohooks.py <work dir> <evidence dir>: the SessionStart hooks that run beside ours in each Claude run (Claude's own (N ms) of every SessionStart command hook in the debug log)."""
import csv, glob, re, sys
work, ev = sys.argv[1:3]
RE = re.compile(r"Hooks: SessionStart:\S+ \[(.*?)\](?: \(plugin \S+\))? finished with status \d+ \((\d+)ms\)")
samples = {(r["form"], int(r["run"])): r for r in csv.DictReader(open(f"{ev}/acceptance3-forms-samples.tsv"), delimiter="\t") if r["verdict"] == "kept"}
rows = []
for (form, n), r in samples.items():
    try: lines = open(f"{work}/logs/claude-s-{form}-{n:02d}.log", errors="replace").read().splitlines()
    except OSError: continue
    hs = [(m.group(1), int(m.group(2))) for l in lines for m in [RE.search(l)] if m]
    mine = [d for c, d in hs if "harness-hooks" in c and ("hook claude" in c or c.endswith("harness-hooks")) or c == "/bin/true"]
    others = [d for c, d in hs if not ("harness-hooks" in c or c == "/bin/true")]
    rows.append((form, n, float(r["ms"]), len(others), max(others) if others else 0, sum(others)))
def rank(v):
    o = sorted(range(len(v)), key=lambda i: v[i]); r = [0.0] * len(v)
    for k, i in enumerate(o): r[i] = k
    return r
def spearman(a, b):
    ra, rb = rank(a), rank(b); n = len(a); ma = sum(ra) / n; mb = sum(rb) / n
    num = sum((x - ma) * (y - mb) for x, y in zip(ra, rb)); den = (sum((x - ma) ** 2 for x in ra) * sum((y - mb) ** 2 for y in rb)) ** .5
    return num / den
out = ["| Form | runs | co-hooks per run | p50 of the slowest co-hook (ms) | Spearman rho: our ms against the slowest co-hook | rho: our ms against the sum of co-hooks |", "| --- | ---: | ---: | ---: | ---: | ---: |"]
for form in ("fexec", "fshell", "texec", "tshell"):
    v = [r for r in rows if r[0] == form]
    mx = sorted(r[4] for r in v)[len(v) // 2]
    out.append(f"| {form} | {len(v)} | {sum(r[3] for r in v)/len(v):.1f} | {mx} | {spearman([r[2] for r in v],[r[4] for r in v]):.2f} | {spearman([r[2] for r in v],[r[5] for r in v]):.2f} |")
slow = sorted(rows, key=lambda r: -r[2])[:6]
out += ["", "| slowest samples | form | run | our ms | slowest co-hook ms | co-hooks |", "| --- | --- | ---: | ---: | ---: | ---: |"] + [f"| | {r[0]} | {r[1]} | {r[2]:.0f} | {r[4]} | {r[3]} |" for r in slow]
open(f"{ev}/acceptance3-cohooks.md", "w").write("\n".join(out) + "\n"); print("\n".join(out))
