# Socket activation probes (2026-12-18, this study's host, Bun 1.4.4, systemd 257 user manager, linger on)

Measured by the orchestrator; commands in `scripts/activation-*`.

## Which Bun API serves an inherited listening fd

`systemd-socket-activate -l <dir>/s.sock -l 127.0.0.1:<port> --fdname=unix:http bun <script> <mode>`, then `curl` the port.

| API | Result |
| --- | --- |
| `node:net` `createServer().listen({ fd: 3 })`, `node:http` `.listen({ fd: 4 })` (`activation-fd-listen-variants.ts` first version) | callbacks report "listening"; no connection accepted: curl gets no answer, the unix socket refuses |
| `node:net` `listen({ handle: { fd } })` | `TypeError: The argument 'options' must have the property "port" or "path"` |
| `Bun.serve({ fd: 4 })` | `fd` ignored: listened on `http://localhost:3000/` |
| `Bun.listen({ fd: 4, socket })` | serves the inherited fd (curl exit 1 = the raw reply is not HTTP, i.e. the connection was accepted) |

`activation-bun-listen-fd.ts` (Bun.listen on both fds, a minimal HTTP/1.1 reply) with `activation-keepalive-client.ts` (Bun fetch,
3 POSTs on one connection):

```text
0 200 {"got":7,"line":"POST /hook/claude HTTP/1.1"} 12.1ms      first request: activation + Bun start (script, not compiled)
1 200 {"got":7,"line":"POST /hook/claude HTTP/1.1"} 0.2ms
2 200 {"got":7,"line":"POST /hook/claude HTTP/1.1"} 0.1ms
unix-ok ping                                                     the unix fd answers too
open 127.0.0.1 47084 18893 t=2.8ms                                remoteAddress, remotePort, localPort are available
```

## Authentik token endpoint (the refresh the first hook after activation would pay)

`activation-token-endpoint.sh https://<authentik-host>/application/o/token/ harness-hooks`, refused token (400), 20 runs:

| n | total p50 | total p95 | max | TLS handshake done (p50) |
| --- | --- | --- | --- | --- |
| 20 | 335 ms | 357 ms | 396 ms | 203 ms |

A real refresh also signs a token, so it is at least this. It cannot fit a 150 ms cold budget: the agent refreshes at start and the
first hook waits at most 100 ms, then fails open (contract C9).

## Keyring under the user manager (this host)

`systemctl --user show-environment` has `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus`; no Secret Service runs and
`secret-tool` is not installed, so a login here uses the 0600 file. A real keyring under `systemd --user` was not available.
