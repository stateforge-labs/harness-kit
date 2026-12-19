#!/bin/sh
# usage: server-load.sh <label> <port> <withid:0|1>  -> evidence/server-load-<label>-c<N>.json (oha json) and a line in evidence/server-load.tsv
SC=/home/coder/.cache/claude-tmp/claude-1000/-home-coder-Projects-homelab-harness-kit-worktrees-g11-review/f23c392b-f265-4191-bb84-5c2a852df8b7/scratchpad/bench/server
E=/home/coder/Projects/homelab/harness-kit.worktrees/g12-int/docs/research/studies/2026-12-18-hook-client-latency/evidence
H=""; [ "$3" = 1 ] && H="-H x-eng-uid:3d707b5a-dc84-4a93-872c-6a2c6999762e -H x-eng-user:u1 -H x-eng-groups:ops,dev"
for c in 1 8 32; do
  mise x oha@latest -- oha --no-tui -z 3s -c $c -m POST -T application/json -Z $SC/mix.jsonl $H http://127.0.0.1:$2/hook/claude --output-format quiet >/dev/null 2>&1  # warmup
  mise x oha@latest -- oha --no-tui -z 10s -c $c -m POST -T application/json -Z $SC/mix.jsonl $H http://127.0.0.1:$2/hook/claude --output-format json > $E/server-load-$1-c$c.json 2>/dev/null
  python3 -I - "$1" $c $E/server-load-$1-c$c.json >> $E/server-load.tsv <<'PY'
import json,sys
l,c,f=sys.argv[1:4]; d=json.load(open(f)); p=d["latencyPercentiles"]; s=d["summary"]
print("\t".join([l,c]+["%.3f"%(p[k]*1000) for k in("p50","p95","p99")]+["%.0f"%s["requestsPerSec"],str(s["successRate"]),str(sum(d["statusCodeDistribution"].values()))]))
PY
done
