#!/usr/bin/env python3
"""python3 -I acceptance3-phases-stats.py <phases.tsv> <out.md>   per-kind totals, the phase split of the proxied series, the relay re-check cost, the samples over 50 ms."""
import csv, sys
rows = list(csv.DictReader(open(sys.argv[1]), delimiter="\t"))
def pct(v, p):
    v = sorted(v); k = (len(v) - 1) * p; i = int(k); j = min(i + 1, len(v) - 1); return v[i] + (v[j] - v[i]) * (k - i)
f = lambda x: float(x)
out = []
disc = {}
for r in rows:
    if r["verdict"] != "kept": disc[r["kind"]] = disc.get(r["kind"], 0) + 1
out += ["#### Whole hook, our binary SessionStart spawned by a Python harness (spawn to exit), four series interleaved", "",
        "| Series | n kept | discarded | p50 | p95 | max | n > 50 ms | load1 range |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |"]
lab = {"direct": "direct (relay re-check on, as installed)", "proxy": "through the timing proxy", "nowatch": "`HOOK_RELAY_HTTP=0` (re-check off)", "emptyproc": "re-check on, empty `/proc/net` tables (seam)"}
for k in lab:
    v = [f(r["total_ms"]) for r in rows if r["kind"] == k and r["verdict"] == "kept"]
    l = [f(r["load1"]) for r in rows if r["kind"] == k]
    out.append(f"| {lab[k]} | {len(v)} | {disc.get(k,0)} | {pct(v,.5):.1f} | {pct(v,.95):.1f} | {max(v):.1f} | {sum(1 for x in v if x>50)} | {min(l):.2f} to {max(l):.2f} |")
px = [r for r in rows if r["kind"] == "proxy" and r["verdict"] == "kept" and r["spawn_to_connect"] != ""]
names = [("spawn_to_connect", "process start to the agent socket connect"), ("connect_to_req_done", "connect to the request fully sent"),
         ("req_done_to_reply", "time in the agent (request sent to reply, includes the gateway and server round trip)"), ("reply_to_exit", "reply to process exit"),
         ("server_total", "of which Server-Timing total (hooks-server)"), ("front_rtt", "of which front to server round trip")]
out += ["", f"#### Phase split of the proxied series (n = {len(px)}, ms, wall clock of one machine)", "", "| Phase | p50 | p95 | max |", "| --- | ---: | ---: | ---: |"]
for k, t in names:
    v = [f(r[k]) for r in px if r[k] != ""]
    out.append(f"| {t} | {pct(v,.5):.1f} | {pct(v,.95):.1f} | {max(v):.1f} |")
big = sorted(rows, key=lambda r: -f(r["total_ms"]))[:8]
out += ["", "#### The slowest samples (all series): which phase grew", "", "| series | i | load1 | total | start to connect | agent | server total | front rtt |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
for r in big:
    out.append(f"| {r['kind']} | {r['i']} | {r['load1']} | {r['total_ms']} | {r['spawn_to_connect'] or '-'} | {r['req_done_to_reply'] or '-'} | {r['server_total']} | {r['front_rtt']} |")
out += ["", "#### Cost of the SessionStart relay re-check (paired by iteration, ms; positive = the re-check adds time)", "", "| Comparison | n pairs | median diff | mean diff | p95 of diff |", "| --- | ---: | ---: | ---: | ---: |"]
by = {}
for r in rows:
    if r["verdict"] == "kept": by[(r["kind"], int(r["i"]))] = f(r["total_ms"])
for a, b in (("direct", "nowatch"), ("direct", "emptyproc")):
    d = [by[(a, i)] - by[(b, i)] for i in range(1, 1000) if (a, i) in by and (b, i) in by]
    out.append(f"| {a} minus {b} | {len(d)} | {pct(d,.5):.1f} | {sum(d)/len(d):.1f} | {pct(d,.95):.1f} |")
open(sys.argv[2], "w").write("\n".join(out) + "\n"); print("\n".join(out))
