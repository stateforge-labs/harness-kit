// The agent's leg: one long-lived Bun process POSTs to the gateway hook route on its kept-alive connection (no token: the gateway
// answers 401, so this times TLS reuse + gateway, not hooks-server). Also times a forced new connection per request for contrast.
// bun gateway-keepalive.ts <base-url> <n> <out.tsv>
import { writeFileSync } from "node:fs";
const [base, nText, out] = process.argv.slice(2) as [string, string, string];
const url = `${base}/hooks/hook/claude`;
const post = (fresh: boolean) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(fresh ? { connection: "close" } : {}) }, body: "{}", keepalive: !fresh }).then((r) => r.status);
for (let i = 0; i < 3; i++) await post(false);
const rows = ["seq\tmode\tms\tstatus"];
for (let i = 1; i <= Number(nText); i++) for (const fresh of [false, true]) { const t = performance.now(); const s = await post(fresh); rows.push(`${i}\t${fresh ? "new-conn" : "kept-alive"}\t${(performance.now() - t).toFixed(2)}\t${s}`); }
writeFileSync(out, `${rows.join("\n")}\n`);
for (const m of ["kept-alive", "new-conn"]) {
  const xs = rows.slice(1).map((r) => r.split("\t")).filter((r) => r[1] === m).map((r) => Number(r[2])).sort((a, b) => a - b);
  const q = (p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!.toFixed(1);
  console.log(`${m}: n=${xs.length} p50=${q(0.5)} p95=${q(0.95)} p99=${q(0.99)} max=${xs.at(-1)!.toFixed(1)}`);
}
