#!/usr/bin/env python3
"""Study-harness only. SessionStart of OUR binary, direct and through the timing proxy, interleaved; per-phase timestamps.
python3 -I acceptance3-phases.py <binary> <env file: KEY=VALUE lines of the sandbox env, with XDG_RUNTIME_DIR for the direct run> <proxy runtime dir> <proxy log> <front timing tsv> <out tsv> <n> <empty proc dir>
Per sample (wall clock ms): spawn, connect (proxy accept), request complete, reply, exit; plus the front's rows inside the window (recv, end, Server-Timing total, front->server round trip).
Discard rule (acceptance3-discard-rule.md): a sample without a Server-Timing row is discarded; never for being slow."""
import json, os, subprocess, sys, time
binary, envf, proxy_dir, plog, tfile, outf, n, proc_dir = sys.argv[1:9]; n = int(n)
env0 = dict(l.rstrip("\n").split("=", 1) for l in open(envf) if "=" in l)
base = {"PATH": "/usr/bin:/bin", "HOME": env0.get("HOME", "/nonexistent"), "ENG_PROJECT": "accept", "ENG_AGENT_ROLE": "bench", **env0}
now = lambda: time.time() * 1000
def lines(p):
    try: return [l.rstrip("\n").split("\t") for l in open(p)]
    except OSError: return []
def run(i, kind):
    env = dict(base)
    if kind == "proxy": env["XDG_RUNTIME_DIR"] = proxy_dir
    if kind == "nowatch": env["HOOK_RELAY_HTTP"] = "0"   # the SessionStart relay re-check switched off through the client environment
    if kind == "emptyproc": env.update({"HOOK_TEST_SEAMS": "1", "HOOK_PROC_NET_DIR": proc_dir})   # the re-check reads empty tcp tables: no parse, no notice
    payload = json.dumps({"session_id": f"ph-{kind}-{i}", "transcript_path": "/tmp/none.jsonl", "cwd": "/tmp", "hook_event_name": "SessionStart", "source": "startup"}).encode()
    load = open("/proc/loadavg").read().split()[0]
    t0 = now(); p = subprocess.Popen([binary, "hook", "claude", "SessionStart"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    out, _ = p.communicate(payload); t1 = now()
    time.sleep(0.05)
    conns = [r for r in lines(plog) if len(r) >= 12 and t0 <= float(r[1]) <= t1]
    fr = [r for r in lines(tfile) if len(r) >= 6 and r[0].isdigit() and t0 - 5 <= float(r[0]) <= t1 + 5]
    return t0, t1, load, p.returncode, conns, fr
rows = []
with open(outf, "w") as f:
    f.write("kind\ti\tload1\ttotal_ms\trc\tspawn_to_connect\tconnect_to_req_done\treq_done_to_reply\treply_to_exit\tn_conn\tfront_recv_to_end\tserver_total\tfront_rtt\tverdict\n")
    for i in range(0, n + 1):  # i = 0 is the warm-up of each kind
        order = ["direct", "proxy", "nowatch", "emptyproc"]; order = order[i % 4:] + order[:i % 4]
        for kind in order:
            t0, t1, load, rc, conns, fr = run(i, kind)
            if i == 0: continue
            tot = f"{t1 - t0:.1f}"
            st = [r for r in fr if r[3]]
            verdict = "kept" if st else "discard-no-server-timing"
            if kind == "proxy" and conns:
                c = conns[0]; ta, rq, rp = float(c[1]), float(c[4]), float(c[6])
                ph = [f"{ta - t0:.1f}", f"{rq - ta:.1f}", f"{rp - rq:.1f}", f"{t1 - rp:.1f}", str(len(conns))]
            else: ph = ["", "", "", "", str(len(conns))]
            if st:
                r = st[0]; fe = f"{float(r[0]) - float(r[5]):.0f}"; srv = r[3]; rtt = r[4]
            else: fe = srv = rtt = ""
            f.write("\t".join([kind, str(i), load, tot, str(rc), *ph, fe, srv, rtt, verdict]) + "\n"); f.flush()
