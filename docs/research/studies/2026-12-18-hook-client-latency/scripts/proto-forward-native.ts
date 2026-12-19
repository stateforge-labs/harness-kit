// Prototype of the AOT hook client with Bun-native I/O only (no node:stream, no node:net): stdin -> agent unix socket -> stdout.
// Fail-open: {} on any error or after the deadline.
const harness = process.argv[2] ?? "claude";
const socket = process.env.PROTO_SOCKET ?? "";
const DEADLINE_MS = 2000;
async function forward(body: string): Promise<string> {
  let buf = "";
  return new Promise<string>((done) => {
    const timer = setTimeout(() => done("{}"), DEADLINE_MS);
    const finish = (out: string, s?: { end(): void }) => { clearTimeout(timer); s?.end(); done(out); };
    Bun.connect({
      unix: socket,
      socket: {
        open(s) { s.write(`${JSON.stringify({ op: "hook", harness, body })}\n`); },
        data(s, chunk) {
          buf += chunk.toString();
          const end = buf.indexOf("\n");
          if (end < 0) return;
          try {
            const r = JSON.parse(buf.slice(0, end)) as { status: number; body: string };
            finish(r.status === 200 ? r.body.trim() : "{}", s);
          } catch { finish("{}", s); }
        },
        error() { finish("{}"); },
        close() { finish("{}"); },
        connectError() { finish("{}"); },
      },
    }).catch(() => finish("{}"));
  });
}
let out = "{}";
try { out = await forward(await Bun.stdin.text()); } catch {}
await Bun.write(Bun.stdout, `${out}\n`);
