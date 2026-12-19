#!/usr/bin/env python3
"""Times the qa-agent client_credentials call at the Authentik token endpoint through ~/.local/bin/mcp-gateway-headers.
Grant: client_credentials, not refresh_token (same endpoint and network path, another grant).
Never reads the credential or the token: the helper's stdout and stderr go to /dev/null.
Discard rule (fixed before collecting): a sample is discarded when the helper exits non-zero, or when the
Authentik liveness check fails just before or just after it. Slow samples are never discarded.
Each sample uses a fresh XDG_CACHE_HOME (mktemp -d under the scratch dir given), so the helper cannot serve a cached token.
Baseline per sample: the same helper with the token URL set to a refused local port (process start of bash, python3 and curl, no network).
Usage: token-timing.py <scratch dir> <n> <gap seconds>"""
import os, re, subprocess, sys, tempfile, time, urllib.parse, datetime

scratch, n, gap = sys.argv[1], int(sys.argv[2]), float(sys.argv[3])
helper = os.path.expanduser("~/.local/bin/mcp-gateway-headers")
m = re.search(r"token_url=\$\{MCP_AGENT_TOKEN_URL:-([^}]+)\}", open(helper).read())
token_url = os.environ.get("MCP_AGENT_TOKEN_URL") or m.group(1)
u = urllib.parse.urlsplit(token_url)
live = f"{u.scheme}://{u.netloc}/-/health/live/"

def healthy() -> bool:
    return subprocess.run(["curl", "-fsS", "-m", "3", "-o", "/dev/null", live], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0

def timed(env) -> tuple[int, float]:
    t = time.perf_counter()
    rc = subprocess.run([helper, "qa-agent"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode
    return rc, (time.perf_counter() - t) * 1000

print("i\tutc\thealth_before\thealth_after\thelper_exit\thelper_ms\tbaseline_ms\tendpoint_ms_derived\tdiscarded")
for i in range(1, n + 1):
    before = healthy()
    env = dict(os.environ, XDG_CACHE_HOME=tempfile.mkdtemp(prefix="tok.", dir=scratch))
    rc, ms = timed(env)
    after = healthy()
    benv = dict(os.environ, XDG_CACHE_HOME=tempfile.mkdtemp(prefix="tokb.", dir=scratch), MCP_AGENT_TOKEN_URL="http://127.0.0.1:9/token/")
    _, base = timed(benv)
    bad = (rc != 0) or not before or not after
    print(f"{i}\t{datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')}\t{int(before)}\t{int(after)}\t{rc}\t{ms:.1f}\t{base:.1f}\t{ms - base:.1f}\t{int(bad)}", flush=True)
    time.sleep(gap)
