#!/usr/bin/env python3
"""Round 4: python3 -I acceptance4-stats.py <work dir> <evidence dir>
Reads logs/claude-s-<kind>-<variant>-NN.log (kind seq|par), runs.tsv, health4.tsv, server-timing.tsv.
Writes acceptance4-samples.tsv (one row per hook, load1 next to it, discard verdict), acceptance4-turns.tsv, acceptance4-tables.md.
Measures (all from Claude Code's debug log, 1 ms resolution, the same definition for both variants):
  A  Claude's own timer: command hook = the '(N ms)' of the 'finished with status' line; http hook = 'HTTP hook response status' minus 'HTTP hook POST to'.
  B  hook start to the 'Hook <Event>:<tool> (<Event>) success' line. start = Claude's own start of the hook: command = finished line minus N; http = the POST line.
  C  PostToolUse only: the 'tool_dispatch_end' line of the tool call to the same success line (an anchor that does not depend on the hook transport).
Discard rule: acceptance4-discard-rule.md."""
import csv, glob, os, re, sys
from datetime import datetime, timezone
work, ev = sys.argv[1:3]
TS = lambda l: datetime.strptime(l[:24], "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc).timestamp() * 1000
CMD = re.compile(r"Hooks: (PreToolUse|PostToolUse):(\S+) \[(.*?)\](?: \(plugin harness-hooks@\S+\))? finished with status (\d+) \((\d+)ms\)")
POST = re.compile(r"Hooks: HTTP hook POST to http://127\.0\.0\.1:\d+/hook/claude")
RESP = re.compile(r"Hooks: HTTP hook response status (\d+)")
ERR = re.compile(r"Hooks: HTTP hook (?!POST|response status)")
NAME = re.compile(r'"Hook (\w+)(?::(\S*))? \((\w+)\) (success|error|blocking)')
DEND = re.compile(r"tool_dispatch_end tool=(\S+) toolUseId=(\S+)")
runs = {}
for r in csv.reader(open(f"{work}/runs.tsv"), delimiter="\t"):
    if len(r) >= 7: runs[(r[2], int(r[3]))] = (int(r[4]), int(r[5]), float(r[6]))
health = {}
for r in csv.reader(open(f"{work}/health4.tsv"), delimiter="\t"):
    if len(r) >= 5: health[(r[0], int(r[1]))] = (r[3], float(r[4]))
rows_srv = [(int(r[5]), r[6], float(r[3]) if r[3] else None, float(r[4])) for r in csv.reader(open(f"{work}/server-timing.tsv"), delimiter="\t")
            if len(r) >= 7 and r[0].isdigit() and r[5].isdigit() and r[6] in ("PreToolUse", "PostToolUse")]
def parse(path):
    lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
    seg = 0; pend = []; dends = []; hooks = []; pending_name = []
    for i, l in enumerate(lines):
        if "[API REQUEST]" in l: seg += 1; dends = [d for d in dends if d[2] == seg]; continue
        m = DEND.search(l)
        if m: dends.append((TS(l), m.group(2), seg)); continue
        m = CMD.search(l)
        if m and "harness-hooks hook claude" in m.group(3):
            end, n = TS(l), int(m.group(5))
            hooks.append({"event": m.group(1), "seg": seg, "tr": "binary", "start": end - n, "A": float(n), "ok": m.group(4) == "0", "succ": None, "li": i})
            continue
        if POST.search(l): pend.append((TS(l), seg)); continue
        m = RESP.search(l)
        if m and pend:
            t0, sg = pend.pop(0); t1 = TS(l)
            ev_ = "?"; ok = int(m.group(1)) == 200
            for nxt in lines[i + 1 : i + 6]:
                n = NAME.search(nxt)
                if n: ev_, ok = n.group(1), ok and n.group(4) == "success"; break
            hooks.append({"event": ev_, "seg": sg, "tr": "http", "start": t0, "A": t1 - t0, "ok": ok, "succ": None, "li": i}); continue
        if ERR.search(l) and pend:
            t0, sg = pend.pop(0)
            hooks.append({"event": "?", "seg": sg, "tr": "http", "start": t0, "A": TS(l) - t0, "ok": False, "succ": None, "li": i}); continue
    # the success lines, in order, matched to the hooks of the same event in order of their finish line
    succ = {"PreToolUse": [], "PostToolUse": []}
    for l in lines:
        n = NAME.search(l)
        if n and n.group(1) in succ: succ[n.group(1)].append((TS(l), n.group(4) == "success"))
    for e in succ:
        hs = sorted([h for h in hooks if h["event"] == e], key=lambda h: h["li"])
        for h, s in zip(hs, succ[e]): h["succ"] = s[0]; h["ok"] = h["ok"] and s[1]
    # C: i-th post hook of a segment to the i-th dispatch_end of that segment (by time)
    for sg in set(h["seg"] for h in hooks):
        de = sorted(d[0] for d in all_dends(lines, sg))
        hs = sorted([h for h in hooks if h["event"] == "PostToolUse" and h["seg"] == sg], key=lambda h: h["start"])
        for h, d in zip(hs, de): h["C"] = (h["succ"] - d) if h["succ"] else None
    return hooks
def all_dends(lines, seg_wanted):
    seg = 0; out = []
    for l in lines:
        if "[API REQUEST]" in l: seg += 1
        m = DEND.search(l)
        if m and seg == seg_wanted: out.append((TS(l), m.group(2)))
    return out
samples = []
for path in sorted(glob.glob(f"{work}/logs/claude-s-*.log")):
    m = re.match(r"claude-s-(seq|par)-(binary|http)-(\d+)\.log$", os.path.basename(path))
    if not m: continue
    kind, variant, k = m.group(1), m.group(2), int(m.group(3))
    run = runs.get((f"{kind}-{variant}", k)); h4 = health.get((kind, k), ("missing", float("nan")))
    hooks = sorted(parse(path), key=lambda h: h["start"])
    claimed = set(); ordn = {"PreToolUse": 0, "PostToolUse": 0}
    for h in hooks:
        if h["event"] not in ordn: continue
        ordn[h["event"]] += 1; h["ord"] = ordn[h["event"]]
        h["B"] = (h["succ"] - h["start"]) if h["succ"] else None
        lo, hi = h["start"] - 5, (h["succ"] or h["start"] + h["A"]) + 5
        row = next((j for j, r in enumerate(rows_srv) if j not in claimed and r[1] == h["event"] and lo <= r[0] <= hi), None)
        if row is not None: claimed.add(row)
        h["srv"], h["rtt"] = (rows_srv[row][2], rows_srv[row][3]) if row is not None else (None, None)
        h["size"] = sum(1 for x in hooks if x["event"] == h["event"] and x["seg"] == h["seg"])
        verdict = "kept"
        if h4[0] != "ok": verdict = "discard-health"
        elif row is None: verdict = "discard-no-server-timing"
        if not h["ok"] and verdict == "kept": verdict = "error"
        samples.append((kind, h["event"], variant, k, h["ord"], h["seg"], h["size"], h["A"], h["B"], h.get("C"), h["srv"], h["rtt"], h4[1], run[2] if run else float("nan"), verdict))
H = "part\tevent\tvariant\tsession\tord_in_session\tsegment\ttoolcalls_in_segment\tA_claude_timer_ms\tB_start_to_success_ms\tC_dispatch_end_to_success_ms\tserver_total_ms\tfront_rtt_ms\tload1_before\tload1_after\tverdict\n"
fmt = lambda x: "" if x is None else (f"{x:.3f}".rstrip("0").rstrip(".") if isinstance(x, float) else str(x))
with open(f"{ev}/acceptance4-samples.tsv", "w") as f:
    f.write(H)
    for s in samples: f.write("\t".join(fmt(x) for x in s) + "\n")
def pct(v, p):
    v = sorted(v); k = (len(v) - 1) * p; i = int(k); j = min(i + 1, len(v) - 1); return v[i] + (v[j] - v[i]) * (k - i)
def cell(rows, idx):
    kept = [r[idx] for r in rows if r[14] == "kept" and r[idx] is not None]
    dis = sum(1 for r in rows if r[14].startswith("discard")); err = sum(1 for r in rows if r[14] == "error")
    if not kept: return f"| 0 | {dis} | {err} | - | - | - | - |"
    return f"| {len(kept)} | {dis} | {err} | {pct(kept,.5):.1f} | {pct(kept,.95):.1f} | {max(kept):.1f} | {sum(1 for x in kept if x > 50)} |"
out = []
HDR = "| kept n | discarded | errors | p50 | p95 | max | n > 50 ms |\n| ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
def table(title, sel, cols, evs=("PreToolUse", "PostToolUse")):
    out.append(f"#### {title}\n"); out.append("| Event | Variant | Measure " + HDR.split("\n")[0]); out.append("| --- | --- | --- " + HDR.split("\n")[1])
    for e in evs:
        for v in ("binary", "http"):
            for name, idx in cols:
                if idx == 9 and e == "PreToolUse": continue
                out.append(f"| {e} | {v} | {name} " + cell([s for s in samples if s[1] == e and s[2] == v and sel(s)], idx))
    out.append("")
cols = [("B start to success", 8), ("A Claude timer", 7), ("C dispatch end to success", 9)]
table("Part 1: one tool call per turn (all hooks of the session)", lambda s: s[0] == "seq" and s[6] == 1, cols)
table("Part 1, first hook of the session only (ord 1)", lambda s: s[0] == "seq" and s[6] == 1 and s[4] == 1, cols)
table("Part 1, hooks 2 and later of the session", lambda s: s[0] == "seq" and s[6] == 1 and s[4] > 1, cols)
table("Part 2: three parallel tool calls, per hook (hooks in turns of exactly 3)", lambda s: s[0] == "par" and s[6] == 3, cols)
# turns
turns = []
for kind_k in sorted(set((s[2], s[3]) for s in samples if s[0] == "par")):
    for e in ("PreToolUse", "PostToolUse"):
        for sg in sorted(set(s[5] for s in samples if s[0] == "par" and (s[2], s[3]) == kind_k and s[1] == e)):
            hs = [s for s in samples if s[0] == "par" and (s[2], s[3]) == kind_k and s[1] == e and s[5] == sg]
            if len(hs) != 3: continue
            ok = all(h[14] == "kept" for h in hs)
            turns.append((e, kind_k[0], kind_k[1], sg, "kept" if ok else "discard-or-error", max(h[8] for h in hs if h[8] is not None), max(h[7] for h in hs), max([h[9] for h in hs if h[9] is not None], default=None), max(h[13] for h in hs)))
with open(f"{ev}/acceptance4-turns.tsv", "w") as f:
    f.write("event\tvariant\tsession\tsegment\tverdict\tslowest_B_ms\tslowest_A_ms\tslowest_C_ms\tload1_after\n")
    for t in turns: f.write("\t".join(fmt(x) for x in t) + "\n")
out.append("#### Part 2: per turn, the slowest of the three hooks\n")
out.append("| Event | Variant | Measure | turns kept | turns dropped | p50 | p95 | max | n > 50 ms |"); out.append("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |")
for e in ("PreToolUse", "PostToolUse"):
    for v in ("binary", "http"):
        for name, idx in (("B", 5), ("A", 6), ("C", 7)):
            if idx == 7 and e == "PreToolUse": continue
            ts_ = [t for t in turns if t[0] == e and t[1] == v]
            kept = [t[idx] for t in ts_ if t[4] == "kept" and t[idx] is not None]
            if kept: out.append(f"| {e} | {v} | {name} slowest | {len(kept)} | {len(ts_) - len(kept)} | {pct(kept,.5):.1f} | {pct(kept,.95):.1f} | {max(kept):.1f} | {sum(1 for x in kept if x > 50)} |")
out.append("")
sizes = {}
for s in samples:
    if s[0] == "par": sizes.setdefault((s[2], s[1]), {}); sizes[(s[2], s[1])][s[6]] = sizes[(s[2], s[1])].get(s[6], 0) + 1
out.append("Hooks per segment size in part 2 (variant, event: tool calls in the segment -> hooks): " + "; ".join(f"{k[0]} {k[1]}: " + ", ".join(f"{a}->{b}" for a, b in sorted(v.items())) for k, v in sorted(sizes.items())))
out.append("")
out.append("#### Load1 (at the end of the session) against the kept samples, measure B\n")
out.append("| Part | Event | Variant | load | n | p50 | p95 | max | n > 50 ms |"); out.append("| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |")
for part in ("seq", "par"):
    for e in ("PreToolUse", "PostToolUse"):
        for v in ("binary", "http"):
            for lab, tst in (("< 2", lambda l: l < 2), (">= 2", lambda l: l >= 2)):
                x = [s[8] for s in samples if s[0] == part and s[1] == e and s[2] == v and s[14] == "kept" and s[8] is not None and tst(s[13]) and (part == "par" or s[6] == 1)]
                if x: out.append(f"| {part} | {e} | {v} | {lab} | {len(x)} | {pct(x,.5):.1f} | {pct(x,.95):.1f} | {max(x):.1f} | {sum(1 for y in x if y > 50)} |")
out.append("")
out.append("#### Server-Timing total (hooks-server, ms), kept samples\n")
out.append("| Part | Event | Variant | n | p50 | p95 | max |"); out.append("| --- | --- | --- | ---: | ---: | ---: | ---: |")
for part in ("seq", "par"):
    for e in ("PreToolUse", "PostToolUse"):
        for v in ("binary", "http"):
            x = [s[10] for s in samples if s[0] == part and s[1] == e and s[2] == v and s[14] == "kept" and s[10] is not None]
            if x: out.append(f"| {part} | {e} | {v} | {len(x)} | {pct(x,.5):.2f} | {pct(x,.95):.2f} | {max(x):.2f} |")
out.append("")
out.append("Sessions: " + ", ".join(f"{k}-{v}: {len(set(s[3] for s in samples if s[0]==k and s[2]==v))}" for k in ("seq", "par") for v in ("binary", "http")))
out.append("Health failures: " + str(sum(1 for r in health.values() if r[0] != "ok")) + " of " + str(len(health)) + " sessions")
open(f"{ev}/acceptance4-tables.md", "w").write("\n".join(out) + "\n"); print("\n".join(out))
