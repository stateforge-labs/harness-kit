#!/usr/bin/env python3
"""Write <work-dir>/candidates.json for bench.ts: the client steps of today's hook chain and the AOT variants.
python3 -I candidates.py <work-dir> <bun-path>"""
import json
import sys

B, BUN = sys.argv[1], sys.argv[2]
base = {"HOME": B + "/home", "XDG_DATA_HOME": B + "/data", "XDG_RUNTIME_DIR": B + "/run"}


def env(conf, **kw):
    return {**base, "XDG_CONFIG_HOME": f"{B}/{conf}", **kw}


P = B + "/payload.json"
shim = f"{B}/bundle/shim/hook-shim.mjs"
runshim = f"{B}/bundle/shim/run-shim.sh"
sock = B + "/run/harness-hooks/agent.sock"
c = [
    {"name": "01-spawn-true", "cmd": ["/bin/true"], "env": base, "stdin": P},
    {"name": "02-sh-run-shim-checks", "cmd": ["sh", runshim, "claude", "PreToolUse"], "env": env("conf-true"), "stdin": P, "evict": [runshim]},
    {"name": "03-bun-start-empty", "cmd": [BUN, B + "/empty.mjs"], "env": base, "evict": [BUN, B + "/empty.mjs"], "expect": "1"},
    {"name": "04-bun-shim-direct", "cmd": [BUN, shim, "--harness", "claude"], "env": env("conf-noagent"), "stdin": P, "evict": [BUN, shim], "expect": "{"},
    {"name": "05-bun-shim-agent-token", "cmd": [BUN, shim, "--harness", "claude"], "env": env("conf-agent"), "stdin": P, "evict": [BUN, shim], "expect": "{"},
    {"name": "06-today-full-chain", "cmd": ["sh", runshim, "claude", "PreToolUse"], "env": env("conf-agent"), "stdin": P, "evict": [BUN, shim, runshim], "expect": "{"},
    {"name": "07-aot-shim-plain", "cmd": [B + "/bin/shim-plain", "--harness", "claude"], "env": env("conf-agent"), "stdin": P, "evict": [B + "/bin/shim-plain"], "expect": "{"},
    {"name": "08-aot-shim-bytecode", "cmd": [B + "/bin/shim-bc", "--harness", "claude"], "env": env("conf-agent"), "stdin": P, "evict": [B + "/bin/shim-bc"], "expect": "{"},
    {"name": "09-aot-shim-bytecode-minify", "cmd": [B + "/bin/shim-bcmin", "--harness", "claude"], "env": env("conf-agent"), "stdin": P, "evict": [B + "/bin/shim-bcmin"], "expect": "{"},
    {"name": "10-aot-forward-via-agent", "cmd": [B + "/bin/proto-forward", "claude"], "env": {**base, "PROTO_SOCKET": sock}, "stdin": P, "evict": [B + "/bin/proto-forward"], "expect": "{"},
    {"name": "11-curl-loopback-new-conn", "cmd": ["curl", "-sS", "-X", "POST", "-H", "content-type: application/json", "--data-binary", "@" + P, "http://127.0.0.1:18787/hook/claude"], "env": base, "expect": "{"},
]
json.dump(c, open(B + "/candidates.json", "w"), indent=1)
native = [
    {"name": "aot-forward-nodeapis", "cmd": [B + "/bin/proto-forward", "claude"], "env": {"PROTO_SOCKET": sock}, "stdin": P, "evict": [B + "/bin/proto-forward"], "expect": "{"},
    {"name": "aot-forward-native", "cmd": [B + "/bin/proto-native", "claude"], "env": {"PROTO_SOCKET": sock}, "stdin": P, "evict": [B + "/bin/proto-native"], "expect": "{"},
    {"name": "aot-forward-native-agent-down", "cmd": [B + "/bin/proto-native", "claude"], "env": {"PROTO_SOCKET": B + "/run/none.sock"}, "stdin": P, "evict": [B + "/bin/proto-native"], "expect": "{}"},
]
json.dump(native, open(B + "/cand-native.json", "w"), indent=1)
