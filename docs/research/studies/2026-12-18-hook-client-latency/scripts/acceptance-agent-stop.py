#!/usr/bin/env python3
"""Stops a login agent through its socket (op stop, as the e2e kit does) and waits until the socket is gone.
python3 -I acceptance-agent-stop.py <socket path>   exit 0 when the socket is gone, 1 when it is still there after 3 s"""
import os, socket, sys, time
path = sys.argv[1]
if os.path.exists(path):
    try:
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(2)
        os.chdir(os.path.dirname(path))  # the sandbox path is longer than sun_path: connect by the relative name
        s.connect(os.path.basename(path))
        s.sendall(b'{"op":"stop"}\n')
        s.recv(100)
    except OSError:
        pass
end = time.time() + 3
while os.path.exists(path) and time.time() < end:
    time.sleep(0.02)
sys.exit(1 if os.path.exists(path) else 0)
