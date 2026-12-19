#!/usr/bin/env python3
"""Round 3, SessionStart forms. python3 -I acceptance3-forms.py <work dir> <evidence dir>
Writes acceptance3-forms-samples.tsv (one row per sample, with load1 and the discard verdict) and acceptance3-forms-table.md.
Discard rule (acceptance3-discard-rule.md): our-binary samples with no Server-Timing row of the front inside the run window are discarded; never for being slow."""
import csv, glob, os, subprocess, sys
work, ev = sys.argv[1:3]
fv = sys.argv[3] if len(sys.argv) > 3 else "a"
here = os.path.dirname(os.path.abspath(__file__))
runs = {}
for r in csv.reader(open(f"{work}/runs.tsv"), delimiter="\t"):
    runs[(r[2], int(r[3]))] = (int(r[4]), int(r[5]), float(r[6]))
timing = [(int(r[0]), r[3]) for r in csv.reader(open(f"{work}/server-timing.tsv"), delimiter="\t") if len(r) >= 4 and r[0].isdigit()]
OURS = {"fexec", "fshell", "frefresh"}
rows = []
for phase in ("fexec", "fshell", "texec", "tshell"):
    for n in range(1, 101):
        log = f"{work}/logs/claude-{fv}-{phase}-{n:02d}.log"
        if not os.path.exists(log):
            continue
        out = subprocess.run(["python3", "-I", f"{here}/acceptance-parse-claude.py", fv, str(n), log], capture_output=True, text=True).stdout
        ss = [l.split("\t") for l in out.splitlines() if l.split("\t")[3] == "SessionStart"]
        t0, t1, load = runs[(phase, n)]
        st = [t for t, tot in timing if t0 <= t <= t1 + 50 and tot]
        if not ss:
            rows.append((phase, n, "", load, t1 - t0, "no-sample", len(st))); continue
        ms = float(ss[0][6])
        verdict = "discard-no-server-timing" if phase in OURS and not st else "kept"
        rows.append((phase, n, ms, load, t1 - t0, verdict, len(st)))
with open(f"{ev}/acceptance3-forms-samples.tsv", "w") as f:
    f.write("form\trun\tms\tload1_at_end\trun_wall_ms\tverdict\tserver_timing_rows\n")
    for r in rows: f.write("\t".join(str(x) for x in r) + "\n")
def pct(v, p):
    v = sorted(v); k = (len(v) - 1) * p; i = int(k); j = min(i + 1, len(v) - 1)
    return v[i] + (v[j] - v[i]) * (k - i)
names = {"fexec": "our binary, exec form", "fshell": "our binary, shell form", "texec": "`/bin/true`, exec form", "tshell": "`/bin/true`, shell form"}
lines = ["| Form | kept n | discarded | p50 | p95 | max | n > 50 ms | p50 | p95 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |"]
for p in names:
    kept = [r[2] for r in rows if r[0] == p and r[5] == "kept"]
    disc = sum(1 for r in rows if r[0] == p and r[5] != "kept")
    if not kept: continue
    p50, p95 = pct(kept, .5), pct(kept, .95)
    lines.append(f"| {names[p]} | {len(kept)} | {disc} | {p50:.1f} | {p95:.1f} | {max(kept):.1f} | {sum(1 for x in kept if x > 50)} | {'PASS' if p50 <= 30 else 'FAIL'} | {'PASS' if p95 <= 50 else 'FAIL'} |")
lines += ["", "Samples by load1 at the end of the run (below / at or above 2), kept samples:", "", "| Form | load | n | p50 | p95 | max | n > 50 ms |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |"]
for p in names:
    for lab, test in (("< 2", lambda l: l < 2), (">= 2", lambda l: l >= 2)):
        v = [r[2] for r in rows if r[0] == p and r[5] == "kept" and test(r[3])]
        if v: lines.append(f"| {p} | {lab} | {len(v)} | {pct(v,.5):.1f} | {pct(v,.95):.1f} | {max(v):.1f} | {sum(1 for x in v if x > 50)} |")
open(f"{ev}/acceptance3-forms-table.md", "w").write("\n".join(lines) + "\n")
print("\n".join(lines))
