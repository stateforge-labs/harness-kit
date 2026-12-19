const mode = process.argv[2];
const log = (...a: unknown[]) => console.error(mode, ...a);
try {
  if (mode === "bunlisten") {
    // @ts-ignore
    const l = Bun.listen({ fd: 4, socket: { open(s) { log("open"); s.end("bunlisten-ok\n"); }, data() {} } });
    log("ok", l);
  } else if (mode === "bunserve") {
    // @ts-ignore
    const s = Bun.serve({ fd: 4, fetch: () => new Response("bunserve-ok\n") });
    log("ok", s.url?.toString());
  } else if (mode === "nethandle") {
    const net = await import("node:net");
    const srv = net.createServer((c) => { log("conn"); c.end("handle-ok\n"); });
    srv.listen({ handle: { fd: 4 } } as never, () => log("listening", srv.address()));
  }
} catch (e) { log("ERR", String(e)); }
setTimeout(() => process.exit(0), 2500);
