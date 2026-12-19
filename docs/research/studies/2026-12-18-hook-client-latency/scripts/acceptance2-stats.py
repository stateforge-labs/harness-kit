#!/usr/bin/env python3
"""Tables of the round 2 acceptance from the acceptance2-* files of an evidence directory.  python3 -I acceptance2-stats.py <evidence dir>"""
import csv, os, sys

EV = sys.argv[1]
P50, P95, COLD = 30.0, 50.0, 150.0

def rows(name):
    path = os.path.join(EV, name)
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return list(csv.DictReader(f, delimiter="\t"))

def q(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else float("nan")

def f1(x):
    return "n/a" if x != x else f"{x:.1f}"

def stat(xs):
    return len(xs), q(xs, .5), q(xs, .95), max(xs) if xs else float("nan")

def line(label, xs, extra=""):
    n, p50, p95, mx = stat(xs)
    return f"| {label} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} |{extra}"

claude = rows("acceptance2-claude-samples.tsv")
runs = rows("acceptance2-runs.tsv")
loads = {(r["variant"], r["phase"], r["run"].zfill(2)): float(r["load1_at_end"]) for r in runs if r.get("load1_at_end")}
out = []

def ss(variant, phase, event="SessionStart", transport=None, matcher=None, ok=True):
    return [float(r["ms"]) for r in claude if r["variant"] == variant and r["phase"] == phase and r["run"] != "00" and r["event"] == event
            and (transport is None or r["transport"] == transport) and (matcher is None or r["matcher"] == matcher) and (not ok or r["ok"] == "1")]

out += ["#### 1. Claude Code SessionStart: exec form against shell form (Claude's own `(N ms)`, one hook per session)", "",
        "| Form | n | p50 | p95 | max | p50 verdict | p95 verdict |", "| --- | ---: | ---: | ---: | ---: | --- | --- |"]
forms = [("our binary, exec form (`command` = binary, `args` = [hook, claude, SessionStart])", "fexec"), ("our binary, shell form (`command` = `<bin> hook claude SessionStart`)", "fshell"),
         ("`/bin/true`, exec form (args [])", "texec"), ("`/bin/true`, shell form", "tshell"), ("our binary, exec form, daily refresh due (stamps moved aside; n = 10: the p95 column is the max of 10)", "frefresh")]
res = {}
for label, ph in forms:
    xs = ss("a", ph)
    res[ph] = xs
    n, p50, p95, mx = stat(xs)
    out.append(line(label, xs, f" {'PASS' if p50 <= P50 else 'FAIL'} | {'PASS' if p95 <= P95 else 'FAIL'} |") if xs else f"| {label} | 0 | | | | | |")
if res.get("fexec") and res.get("texec"):
    out += ["", f"Over the no-op baseline of the same form (p50 / p95): exec {f1(q(res['fexec'], .5) - q(res['texec'], .5))} / {f1(q(res['fexec'], .95) - q(res['texec'], .95))} ms; shell "
            f"{f1(q(res['fshell'], .5) - q(res['tshell'], .5))} / {f1(q(res['fshell'], .95) - q(res['tshell'], .95))} ms. Exec against shell: p50 {f1(q(res['fexec'], .5) - q(res['fshell'], .5))} ms, p95 {f1(q(res['fexec'], .95) - q(res['fshell'], .95))} ms."]
out += ["", "Warm samples split by the load average at the end of the run (below / at or above 4):", "", "| Form | load | n | p50 | p95 | max |", "| --- | --- | ---: | ---: | ---: | ---: |"]
for label, ph in forms[:4]:
    for name, test in [("low", lambda x: x < 4), ("high", lambda x: x >= 4)]:
        xs = [float(r["ms"]) for r in claude if r["variant"] == "a" and r["phase"] == ph and r["event"] == "SessionStart" and r["ok"] == "1" and r["run"] != "00" and test(loads.get(("a", ph, r["run"].zfill(2)), float("nan")))]
        if xs:
            n, p50, p95, mx = stat(xs)
            out.append(f"| {ph} | {name} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} |")

out += ["", "#### 3a. First hook after the agent exited (service stopped, both sockets listening, refresh token good)", "",
        "| Measure | n | p50 | max of 10 | max | cold verdict (<= 150 ms, p50 / max) |", "| --- | ---: | ---: | ---: | ---: | --- |"]
act_a = rows("acceptance2-activation-a.tsv")
def verdict(xs):
    return f"{'PASS' if q(xs, .5) <= COLD else 'FAIL'} / {'PASS' if max(xs) <= COLD else 'FAIL'}" if xs else "n/a"
for kind, label in [("binary-SessionStart-first", "binary, SessionStart, the activating hook (direct timer)"), ("binary-PreToolUse-second", "binary, PreToolUse, 0.5 s later (agent warm)")]:
    xs = [float(r["ms"]) for r in act_a if r["kind"] == kind]
    if xs:
        out.append(line(label, xs, f" {verdict(xs)} |"))
for ph, ev, label, matcher in [("actp", "SessionStart", "Claude Code, SessionStart (aot, exec form), the activating hook", None), ("actp", "PreToolUse", "Claude Code, PreToolUse:Bash http right after that SessionStart", "Bash"),
                               ("acth", "PreToolUse", "Claude Code, PreToolUse:Bash http as the FIRST hook (relay socket activates the service)", "Bash")]:
    xs = ss("s", ph, ev, matcher=matcher)
    if xs:
        out.append(line(label, xs, f" {verdict(xs)} |"))

out += ["", "#### 3b. Warming: the token endpoint answers a refresh after 335 ms", "", "Binary SessionStart as the first hook, then a PreToolUse 0.6 s later; `server rows` = hook requests that reached hooks-server since the sample began.", "",
        "| Measure | n | p50 | max of 10 | max | verdict |", "| --- | ---: | ---: | ---: | ---: | --- |"]
act_b = rows("acceptance2-activation-b.tsv")
if act_b:
    first = [float(r["ms_first"]) for r in act_b]
    second = [float(r["ms_second"]) for r in act_b]
    n_warm = sum(1 for r in act_b if r["server_rows_after_first"] == "0")
    n_fwd = sum(1 for r in act_b if r["server_rows_after_second"] == "1")
    out.append(line("first hook (answered `{}` while the refresh runs)", first, f" limit 100 ms + overhead 50: {'PASS' if max(first) <= 150 else 'FAIL'} |"))
    out.append(line("second hook (token ready)", second, f" {'PASS' if q(second, .5) <= P50 else 'FAIL'} p50 |"))
    out += ["", f"First hook reached the server in {len(act_b) - n_warm} of {len(act_b)} samples (0 expected: fail-open `{{}}` answer, reason warming); the second hook was forwarded with the token in {n_fwd} of {len(act_b)}."]
bh = rows("acceptance2-activation-bh.tsv")
if bh:
    out += ["", "Claude Code, two http PreToolUse hooks per run, first after the service stopped, same 335 ms delay:", "", "| run | hooks seen | server rows | hook ms |", "| --- | ---: | ---: | --- |"]
    for r in bh:
        out.append(f"| {r['sample']} | {r['hooks']} | {r['server_rows']} | {r['hook_ms']} |")

for name, title in [("acceptance2-activation-c.tsv", "3c. After the refresh token is refused"), ("acceptance2-activation-d.tsv", "3d. Guards on the activated relay (HTTP status; `socket-mode` is the octal mode)")]:
    t = rows(name)
    if t:
        keys = list(t[0].keys())
        out += ["", f"#### {title}", "", "| " + " | ".join(keys) + " |", "| " + " | ".join("---" for _ in keys) + " |"]
        for r in t:
            out.append("| " + " | ".join(r[k].replace("|", "/") for k in keys) + " |")
print("\n".join(out))
