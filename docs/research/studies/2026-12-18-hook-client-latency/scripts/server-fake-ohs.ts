// tiny fake OHS: answers the resolve call with test/fixtures/effective-policy.json; counts calls at GET /count
import { readFileSync } from "node:fs";
const doc = readFileSync(process.argv[3], "utf8");
let n = 0;
Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv[2]), fetch(req) {
  const p = new URL(req.url).pathname;
  if (p === "/count") return new Response(String(n));
  n++; return new Response(doc, { headers: { "content-type": "application/json" } });
} });
