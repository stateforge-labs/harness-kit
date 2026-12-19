// Stands in for the login agent on its unix socket (benchmark only).
//   op "token": answers a fixed fake bearer (what today's shim asks for).
//   op "hook":  forwards {harness, body} to HOOK_URL/hook/<harness> over one kept-alive connection and answers {status, body}
//               (the prototype of "the agent forwards hooks").
//   loopback HTTP (optional port): POST /hook/<harness> is forwarded the same way (the prototype of a Claude Code http hook to the agent).
// bun fake-agent.ts <socket> <hook-url> [loopback-port]
import { rmSync } from "node:fs";

const [socket, hookUrl, loopbackPort] = process.argv.slice(2);
if (!socket || !hookUrl) throw new Error("usage: fake-agent.ts <socket> <hook-url>");
rmSync(socket, { force: true });
const FAKE = "Bearer aaaa.bbbb.cccc";

async function answer(line: string): Promise<string> {
  const req = JSON.parse(line) as { op: string; harness?: string; body?: string };
  if (req.op === "token") return JSON.stringify({ ok: true, authorization: FAKE });
  if (req.op === "hook") {
    const res = await fetch(`${hookUrl}/hook/${req.harness}`, { method: "POST", headers: { "content-type": "application/json", authorization: FAKE }, body: req.body });
    return JSON.stringify({ ok: true, status: res.status, body: await res.text() });
  }
  return JSON.stringify({ ok: false, reason: "bad_op" });
}

Bun.listen<{ buf: string }>({
  unix: socket,
  socket: {
    open(s) { s.data = { buf: "" }; },
    async data(s, chunk) {
      s.data.buf += chunk.toString();
      const end = s.data.buf.indexOf("\n");
      if (end < 0) return;
      s.write(`${await answer(s.data.buf.slice(0, end))}\n`);
      s.end();
    },
  },
});
if (loopbackPort) {
  Bun.serve({
    hostname: "127.0.0.1",
    port: Number(loopbackPort),
    async fetch(req) {
      const harness = new URL(req.url).pathname.split("/").pop() ?? "claude";
      const res = await fetch(`${hookUrl}/hook/${harness}`, { method: "POST", headers: { "content-type": "application/json", authorization: FAKE }, body: await req.text() });
      return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json" } });
    },
  });
}
console.log("ready");
