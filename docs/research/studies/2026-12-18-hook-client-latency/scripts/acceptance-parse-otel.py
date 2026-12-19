#!/usr/bin/env python3
"""Codex's own hook timing: the OTLP/HTTP-JSON metric codex.hooks.run.duration_ms that codex-sink.ts logged, one export per run at exit.
python3 -I acceptance-parse-otel.py <sink.jsonl>...   TSV: tag, hook_name, status, count, sum_ms, mean_ms  (tag = the last 'mark' line before the export)"""
import json, sys
print("tag\thook_name\tstatus\tcount\tsum_ms\tmean_ms")
for path in sys.argv[1:]:
    try:
        lines = open(path).read().splitlines()
    except OSError:
        continue
    tag = ""
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if rec.get("k") == "mark":
            tag = rec.get("tag", "")
        if rec.get("k") != "otlp":
            continue
        try:
            body = json.loads(rec["body"])
        except (ValueError, KeyError):
            continue
        for rm in body.get("resourceMetrics", []):
            for sm in rm.get("scopeMetrics", []):
                for m in sm.get("metrics", []):
                    if "hooks.run.duration" not in m.get("name", ""):
                        continue
                    hist = m.get("histogram") or m.get("summary") or {}
                    for dp in hist.get("dataPoints", []):
                        attrs = {a["key"]: next(iter(a["value"].values()), "") for a in dp.get("attributes", [])}
                        count = int(dp.get("count", 0))
                        total = float(dp.get("sum", 0))
                        print(f"{tag}\t{attrs.get('hook_name', '')}\t{attrs.get('status', '')}\t{count}\t{total:.1f}\t{(total / count) if count else 0:.2f}")
