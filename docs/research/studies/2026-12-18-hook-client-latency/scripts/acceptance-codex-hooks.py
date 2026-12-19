#!/usr/bin/env python3
"""Writes the Codex hooks.json a sandbox runs: the installed one, each command wrapped by acceptance-wrap.sh.
python3 -I acceptance-codex-hooks.py <variant> <installed hooks.json> <wrap.sh> <out hooks.json> [--wide-matchers]
--wide-matchers: PreToolUse/PostToolUse matcher "" (so the shell tool fires them); the command strings stay as installed."""
import json, sys
variant, src, wrap, out = sys.argv[1:5]
wide = "--wide-matchers" in sys.argv[5:]
doc = json.load(open(src))
for event, groups in doc["hooks"].items():
    for g in groups:
        if wide and event in ("PreToolUse", "PostToolUse"):
            g["matcher"] = ""
        for h in g["hooks"]:
            h["command"] = f"{wrap} {variant} {event} {h['command']}"
json.dump(doc, open(out, "w"), indent=2)
