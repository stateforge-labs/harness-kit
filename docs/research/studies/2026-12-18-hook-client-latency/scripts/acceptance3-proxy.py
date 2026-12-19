#!/usr/bin/env python3
"""Study-harness only: a transparent unix-socket proxy in front of the sandbox agent, to time the phases of one hook (no product code is touched).
python3 -I acceptance3-proxy.py <proxy runtime dir> <real runtime dir> <log.tsv>
Listens on <proxy dir>/harness-hooks/agent.sock and forwards every connection to <real dir>/harness-hooks/agent.sock. Only timestamps and byte counts
are logged (never the bytes): conn, t_accept, t_first_req, t_last_req, t_first_rep, t_last_rep, t_close (wall clock, ms with 3 decimals), n_req_chunks, n_rep_chunks, bytes_req, bytes_rep.
Both directories are reached through a relative name after chdir, because the full socket path is longer than sun_path."""
import os, socket, sys, threading, time
proxy_dir, real_dir, logf = sys.argv[1:4]
os.makedirs(f"{proxy_dir}/harness-hooks", mode=0o700, exist_ok=True)
os.chdir(f"{proxy_dir}/harness-hooks")
srv = socket.socket(socket.AF_UNIX); srv.bind("agent.sock"); srv.listen(64)
os.chdir(f"{real_dir}/harness-hooks")   # from here on, upstream connects use the relative name
lock = threading.Lock(); out = open(logf, "a", buffering=1); cid = 0
now = lambda: time.time() * 1000
def pump(a, b, st, key):
    try:
        while True:
            d = a.recv(65536)
            if not d: break
            t = now(); st[key + "_first"] = st.get(key + "_first", t); st[key + "_last"] = t
            st[key + "_n"] = st.get(key + "_n", 0) + 1; st[key + "_b"] = st.get(key + "_b", 0) + len(d)
            b.sendall(d)
    except OSError: pass
    try: b.shutdown(socket.SHUT_WR)
    except OSError: pass
def handle(c, n, t_accept):
    st = {}
    try:
        with lock:  # chdir is process-wide: connect while holding the lock
            u = socket.socket(socket.AF_UNIX); u.connect("agent.sock")
        t_up = now()
    except OSError:
        c.close(); return
    th = threading.Thread(target=pump, args=(u, c, st, "rep")); th.start()
    pump(c, u, st, "req"); th.join(); c.close(); u.close()
    f = lambda k: f"{st.get(k, 0):.3f}"
    out.write("\t".join([str(n), f"{t_accept:.3f}", f"{t_up:.3f}", f("req_first"), f("req_last"), f("rep_first"), f("rep_last"), f"{now():.3f}",
                         str(st.get("req_n", 0)), str(st.get("rep_n", 0)), str(st.get("req_b", 0)), str(st.get("rep_b", 0))]) + "\n")
while True:
    c, _ = srv.accept(); t = now(); cid += 1
    threading.Thread(target=handle, args=(c, cid, t), daemon=True).start()
