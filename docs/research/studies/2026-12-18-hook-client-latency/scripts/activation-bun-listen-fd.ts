const t0 = performance.now();
const names = (process.env.LISTEN_FDNAMES ?? "").split(":");
const fdOf = (n: string) => 3 + names.indexOf(n);
let buf = new Map<unknown, string>();
Bun.listen({ fd: fdOf("unix"), socket: { data(s, d) { s.end(`unix-ok ${new TextDecoder().decode(d).trim()}\n`); } } } as never);
Bun.listen({ fd: fdOf("http"), socket: {
  open(s) { console.error("open", (s as any).remoteAddress, (s as any).remotePort, (s as any).localPort, `t=${(performance.now() - t0).toFixed(1)}ms`); buf.set(s, ""); },
  data(s, d) {
    let b = buf.get(s)! + new TextDecoder().decode(d);
    for (;;) {
      const end = b.indexOf("\r\n\r\n"); if (end < 0) break;
      const head = b.slice(0, end); const len = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? 0);
      if (b.length < end + 4 + len) break;
      const body = b.slice(end + 4, end + 4 + len); b = b.slice(end + 4 + len);
      const out = JSON.stringify({ got: body.length, line: head.split("\r\n")[0] });
      s.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${out.length}\r\n\r\n${out}`);
    }
    buf.set(s, b);
  },
  close(s) { buf.delete(s); },
} } as never);
setTimeout(() => process.exit(0), 3000);
