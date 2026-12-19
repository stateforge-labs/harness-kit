// Logs, per request, whether the hook secret header arrived and its value's length (never the value), and the client port; answers {}.
// bun header-echo.ts <port> <log>
import { appendFileSync } from "node:fs";
const [port, log] = process.argv.slice(2) as [string, string];
Bun.serve({ hostname: "127.0.0.1", port: Number(port), fetch(req, server) {
  const v = req.headers.get("x-harness-hooks-secret");
  appendFileSync(log, `${new Date().toISOString()}\t${new URL(req.url).pathname}\tsecret_len=${v === null ? "absent" : v.length}\tmatches=${v === "bench-secret-123"}\tclient_port=${server.requestIP(req)?.port}\n`);
  return Response.json({});
} });
