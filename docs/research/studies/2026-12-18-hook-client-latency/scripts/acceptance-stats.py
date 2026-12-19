#!/usr/bin/env python3
"""Tables of the G13 latency acceptance from the acceptance-*.tsv files in an evidence directory.
python3 -I acceptance-stats.py <evidence dir>   -> markdown on stdout
Percentiles as scripts/bench.ts: sorted samples, index floor(p*n) clamped. Warm = the interleaved runs after one warm-up run per variant."""
import csv, os, sys
from collections import defaultdict

EV = sys.argv[1]
TARGET = {"p50": 30.0, "p95": 50.0, "cold": 150.0}
GATEWAY_P50, GATEWAY_P95 = 3.0, 6.6  # study F5, kept-alive gateway leg (derived end-to-end only)

def rows(name):
    path = os.path.join(EV, name)
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return list(csv.DictReader(f, delimiter="\t"))

def q(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else float("nan")

def stat(xs):
    return (len(xs), q(xs, 0.5), q(xs, 0.95), max(xs) if xs else float("nan"))

def f1(x):
    return "n/a" if x != x else f"{x:.1f}"

def verdict(p50, p95, cold):
    """cold = (p50, max) of the cold samples or None. The target says 'cold <= 150 ms': both the median and the worst sample are judged."""
    ok = lambda x, limit: "PASS" if x <= limit else "FAIL"
    parts = [f"p50 {ok(p50, TARGET['p50'])}", f"p95 {ok(p95, TARGET['p95'])}"]
    parts.append("cold n/a" if cold is None else f"cold p50 {ok(cold[0], TARGET['cold'])}, cold max {ok(cold[1], TARGET['cold'])}")
    return ", ".join(parts)

out = []
claude = rows("acceptance-claude-samples.tsv")
codex = rows("acceptance-codex-samples.tsv")

def claude_group(variant, phase, event=None, transport=None, first_only=False, matcher=None):
    sel = [r for r in claude if r["variant"] == variant and r["phase"] == phase and r["ok"] == "1"]
    if event:
        sel = [r for r in sel if r["event"] == event]
    if matcher:
        sel = [r for r in sel if r["matcher"] == matcher]
    if transport:
        sel = [r for r in sel if r["transport"] == transport]
    if first_only:  # the first http hook of each session
        seen, firsts = set(), []
        for r in sorted(sel, key=lambda r: (r["run"], int(r["seq"]))):
            if r["run"] not in seen:
                seen.add(r["run"]); firsts.append(r)
        sel = firsts
    return [float(r["ms"]) for r in sel]

out += ["### Claude Code 2.1.353 as it runs the hooks (hook duration from the debug log; ms)", "",
        "| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |",
        "| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |"]
# PreToolUse is split by matcher: the Agent call opens each session's http connection to the agent, the Bash calls reuse it
for label, event, matcher in [("SessionStart", "SessionStart", None), ("SubagentStart", "SubagentStart", None), ("PreToolUse:Bash", "PreToolUse", "Bash"), ("PreToolUse:Agent (first http call of the session)", "PreToolUse", "Agent"), ("PostToolUse:Agent", "PostToolUse", None), ("SubagentStop", "SubagentStop", None)]:
    transport = "aot" if event == "SessionStart" else "http"
    a = claude_group("a", "warm", event, transport, matcher=matcher)
    if not a:
        out.append(f"| {label} | {transport} | 0 | | | | | | not measured | |")
        continue
    n, p50, p95, mx = stat(a)
    first = []  # the first http call of every warm session is the PreToolUse:Agent one (the prompt starts with the Agent tool)
    fcell = "-" if not first else f"{f1(q(first, .5))} / {f1(max(first))}"
    cold = claude_group("a", "cold", event, transport, first_only=(transport == "http" and event == "PreToolUse")) if label in ("SessionStart", "PreToolUse:Bash") else []
    cn, cp50, _, cmax = stat(cold)
    ccell = "-" if not cold else f"{f1(cp50)} / {f1(cmax)} ({cn})"
    b = claude_group("b", "warm", event, matcher=matcher)
    bn, bp50, bp95, _ = stat(b)
    bcell = "-" if not b else f"{bn} / {f1(bp50)} / {f1(bp95)}"
    out.append(f"| {label} | {transport} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} | {ccell} | {bcell} | {verdict(p50, p95, (cp50, cmax) if cold else None)} | {f1(p50 + GATEWAY_P50)} / {f1(p95 + GATEWAY_P95)} |")
bs = claude_group("b", "cold", "SessionStart")
if bs:
    n, p50, p95, mx = stat(bs)
    out += ["", f"BEFORE (shim), cold SessionStart: n {n}, p50 {f1(p50)}, max {f1(mx)}."]

out += ["", "### Codex CLI 0.177.4 (wall time around the hook command, `acceptance-wrap.sh`; ms)", "",
        "| Event | Transport (AFTER) | n | p50 | p95 | max | cold p50 / max (n) | OTel mean (AFTER / BEFORE) | BEFORE shim n / p50 / p95 | verdict (measured) | derived with gateway leg p50 / p95 |",
        "| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |"]
otel = rows("acceptance-codex-otel.tsv")
def otel_mean(variant, event, phase="warm"):
    sel = [r for r in otel if r["tag"].startswith(f"codex-{variant}-{phase}-") and r["hook_name"] == event and r["count"] != "0"]
    return sum(float(r["mean_ms"]) for r in sel) / len(sel) if sel else float("nan")
def codex_group(variant, phase, event):
    return [float(r["ms"]) for r in codex if r["variant"] == variant and r["phase"] == phase and r["event"] == event and r["rc"] == "0"]
for event in ["SessionStart", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop"]:
    a = codex_group("a", "warm", event)
    if not a:
        out.append(f"| {event} | aot | 0 | | | | | | | not exercised (Codex fired no such hook in the scenario) | |")
        continue
    n, p50, p95, mx = stat(a)
    cold = codex_group("a", "cold", event)
    cn, cp50, _, cmax = stat(cold)
    ccell = "-" if not cold else f"{f1(cp50)} / {f1(cmax)} ({cn})"
    b = codex_group("b", "warm", event)
    bn, bp50, bp95, _ = stat(b)
    bcell = "-" if not b else f"{bn} / {f1(bp50)} / {f1(bp95)}"
    ocell = f"{f1(otel_mean('a', event))} / {f1(otel_mean('b', event))}"
    out.append(f"| {event} | aot | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} | {ccell} | {ocell} | {bcell} | {verdict(p50, p95, (cp50, cmax) if cold else None)} | {f1(p50 + GATEWAY_P50)} / {f1(p95 + GATEWAY_P95)} |")
bc = codex_group("b", "cold", "SessionStart")
if bc:
    n, p50, p95, mx = stat(bc)
    out += ["", f"BEFORE (shim), cold SessionStart: n {n}, p50 {f1(p50)}, max {f1(mx)}."]

# server time per request, by the run windows
st = rows("acceptance-server-timing.tsv")
windows = [(int(r["start_ms"]), int(r["end_ms"]), r["variant"], r["harness"], r["phase"]) for r in rows("acceptance-runs.tsv")]
by = defaultdict(lambda: ([], []))
for r in st:
    t = int(r["wall_ms"])
    for s, e, v, h, ph in windows:
        if s <= t <= e and ph == "warm" and r["server_total_ms"]:
            by[(v, h)][0].append(float(r["server_total_ms"])); by[(v, h)][1].append(float(r["front_rtt_ms"]))
            break
out += ["", "### hooks-server time per hook request (Server-Timing `total`) and the front's round trip to it (ms), warm runs", "",
        "| Variant | Harness | n | server total p50 / p95 / max | front round trip p50 / p95 / max |", "| --- | --- | ---: | --- | --- |"]
for (v, h), (tot, rtt) in sorted(by.items()):
    label = "AFTER (binary, http/aot)" if v == "a" else "BEFORE (shim)"
    out.append(f"| {label} | {h} | {len(tot)} | {f1(q(tot, .5))} / {f1(q(tot, .95))} / {f1(max(tot))} | {f1(q(rtt, .5))} / {f1(q(rtt, .95))} / {f1(max(rtt))} |")

# the host's load decides the borderline rows: the same samples split by the load average at the end of their run
LOAD_SPLIT = 4.0
loads = {(r["variant"], r["harness"], r["phase"], r["run"].zfill(2)): float(r["load1_at_end"]) for r in rows("acceptance-runs.tsv") if r.get("load1_at_end")}
if loads:
    out += ["", f"### Warm samples split by the host load average at the end of their run (below / at or above {LOAD_SPLIT:g}; ms)", "",
            "| Harness | Event | Transport | load | n | p50 | p95 | max |", "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |"]
    for harness, event, transport, samples in [("claude", "SessionStart", "aot", claude), ("claude", "PreToolUse", "http", claude), ("codex", "SessionStart", "aot", codex), ("codex", "PreToolUse", "aot", codex)]:
        for label, test in [("low", lambda x: x < LOAD_SPLIT), ("high", lambda x: x >= LOAD_SPLIT)]:
            xs = [float(r["ms"]) for r in samples if r["variant"] == "a" and r["phase"] == "warm" and r["event"] == event and (r.get("ok", "1") == "1" if harness == "claude" else r["rc"] == "0")
                  and test(loads.get(("a", harness, "warm", r["run"].zfill(2)), float("nan")))]
            if xs:
                n, p50, p95, mx = stat(xs)
                out.append(f"| {harness} | {event} | {transport} | {label} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} |")

# floor of Claude Code's own timer, and the client commands timed directly
ctl = [r for r in claude if r["phase"] == "control" and r["transport"] == "control"]
if ctl:
    out += ["", "### Control: a `/bin/true` command hook as Claude Code times it (the floor of its own timer in these sessions; ms)", "",
            "| Event | n | p50 | p95 | max |", "| --- | ---: | ---: | ---: | ---: |"]
    for event in ["SessionStart", "PreToolUse"]:
        xs = [float(r["ms"]) for r in ctl if r["event"] == event]
        if xs:
            n, p50, p95, mx = stat(xs)
            out.append(f"| {event} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} |")
direct = {"warm": rows("acceptance-direct-warm.tsv"), "cold": rows("acceptance-direct-cold.tsv")}
if direct["warm"] or direct["cold"]:
    out += ["", "### The client commands timed directly (spawn to exit, `bench.ts` method; no harness around them; ms)", "",
            "| Candidate (a = binary, b = shim) | mode | n | p50 | p95 | max |", "| --- | --- | ---: | ---: | ---: | ---: |"]
    for mode, rs in direct.items():
        names = sorted({r["candidate"] for r in rs})
        for name in names:
            xs = [float(r["ms"]) for r in rs if r["candidate"] == name and r["ok"] == "1"]
            if xs:
                n, p50, p95, mx = stat(xs)
                out.append(f"| {name} | {mode} | {n} | {f1(p50)} | {f1(p95)} | {f1(mx)} |")

# agent down
down = [r for r in claude if r["variant"] == "a" and r["phase"] == "down"]
if down:
    ms = [float(r["ms"]) for r in down]
    out += ["", f"### Claude http hook with the agent down: n {len(ms)}, POST to error p50 {f1(q(ms, .5))} ms, max {f1(max(ms))} ms, ok flag set in {sum(1 for r in down if r['ok'] == '1')} of {len(down)} (see acceptance-agent-down.txt)"]
print("\n".join(out))
