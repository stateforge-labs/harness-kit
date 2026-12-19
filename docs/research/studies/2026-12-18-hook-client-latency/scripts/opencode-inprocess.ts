// OpenCode path today: the in-process plugin's forward() per hook (client file read, agent token over the socket, fetch on the
// plugin process's kept-alive connection), timed in one Bun process like OpenCode's. N calls after 5 warm-up calls.
// XDG_CONFIG_HOME=<conf-agent> XDG_RUNTIME_DIR=<run> bun --conditions=stateforge-source opencode-inprocess.ts <n> <out.tsv>
import { writeFileSync } from "node:fs";
import { forward } from "../../../../../packages/hooks/clients/opencode/forward.ts";
const [nText, out] = process.argv.slice(2) as [string, string];
const payload = { sessionID: "bench", tool: "bash", callID: "c1", args: { command: "true" } };
for (let i = 0; i < 5; i++) await forward("tool.execute.before", payload);
const rows = ["seq\tms"];
for (let i = 1; i <= Number(nText); i++) { const t = performance.now(); await forward("tool.execute.before", payload); rows.push(`${i}\t${(performance.now() - t).toFixed(3)}`); }
writeFileSync(out, `${rows.join("\n")}\n`);
const xs = rows.slice(1).map((r) => Number(r.split("\t")[1])).sort((a, b) => a - b);
const q = (p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!.toFixed(2);
console.log(`opencode forward(): n=${xs.length} p50=${q(0.5)} p95=${q(0.95)} p99=${q(0.99)} max=${xs.at(-1)!.toFixed(2)}`);
