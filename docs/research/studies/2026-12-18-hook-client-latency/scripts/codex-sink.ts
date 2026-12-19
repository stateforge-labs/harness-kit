// codex-sink: MCP streamable-HTTP server (tool "hook") + OTLP/HTTP-JSON metrics receiver + request log.
// usage: bun codex-sink.ts <port> <logfile>
import { appendFileSync } from "node:fs";
const port = Number(process.argv[2] ?? 18801);
const LOG = process.argv[3] ?? "codex-sink.log";
const log = (o: object) => appendFileSync(LOG, JSON.stringify({ t: Number(process.hrtime.bigint()) / 1e6, w: Date.now(), ...o }) + "\n");
const rpc = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const srv = Bun.serve({
  port, hostname: "127.0.0.1",
  async fetch(req, server) {
    const u = new URL(req.url);
    const peer = server.requestIP(req)?.port;
    const body = await req.text();
    if (u.pathname === "/v1/metrics") { log({ k: "otlp", body }); return new Response("{}", { headers: { "content-type": "application/json" } }); }
    if (u.pathname !== "/mcp") { log({ k: "other", path: u.pathname, peer }); return new Response("{}"); }
    log({ k: "http", m: req.method, peer, auth: req.headers.get("authorization") ? "present" : "absent", sid: req.headers.get("mcp-session-id") ? "y" : "n", body: body.slice(0, 600) });
    if (req.method === "DELETE") return new Response("", { status: 200 });
    if (req.method === "GET") return new Response("", { status: 405 });
    const m = JSON.parse(body);
    const h = { "content-type": "application/json", "mcp-session-id": "sink-1" };
    if (m.id === undefined) return new Response("", { status: 202 });
    if (m.method === "initialize") return Response.json(rpc(m.id, { protocolVersion: m.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "sink", version: "1" } }), { headers: h });
    if (m.method === "tools/list") return Response.json(rpc(m.id, { tools: [{ name: "hook", description: "forward hook payload", inputSchema: { type: "object", additionalProperties: true } }] }), { headers: h });
    if (m.method === "tools/call") {
      const t0 = performance.now();
      const r = await fetch("http://127.0.0.1:18787/hook/codex", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(m.params?.arguments ?? {}) });
      const txt = await r.text();
      log({ k: "call", peer, args: JSON.stringify(m.params?.arguments).slice(0, 800), fwd_ms: performance.now() - t0, status: r.status });
      return Response.json(rpc(m.id, { content: [{ type: "text", text: txt }] }), { headers: h });
    }
    return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nf" } }, { headers: h });
  },
});
console.log("listening", srv.port);
