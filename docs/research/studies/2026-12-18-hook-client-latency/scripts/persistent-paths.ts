// Time per hook with no process start (what an in-process caller pays): N requests, interleaved per round.
//   socket-forward: one unix-socket round trip to the agent, which forwards over its kept-alive HTTP connection.
//   http-keepalive: one HTTP POST from this process to the server on a kept-alive connection (the server's own share).
// bun persistent-paths.ts <socket> <hook-url> <payload.json> <rounds> <out.tsv>
import { connect } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
const [socket, url, payloadFile, roundsText, out] = process.argv.slice(2) as [string, string, string, string, string];
const body = readFileSync(payloadFile, "utf8");
const viaSocket = () => new Promise<string>((done, fail) => {
  let buf = "";
  const c = connect(socket, () => c.write(`${JSON.stringify({ op: "hook", harness: "claude", body })}\n`));
  c.on("data", (d) => { buf += d; if (buf.includes("\n")) { c.destroy(); done(buf); } });
  c.on("error", fail);
});
const viaHttp = async () => (await fetch(`${url}/hook/claude`, { method: "POST", headers: { "content-type": "application/json" }, body })).text();
const paths: Record<string, () => Promise<string>> = { "socket-forward": viaSocket, "http-keepalive": viaHttp };
for (const f of Object.values(paths)) for (let i = 0; i < 5; i++) await f();
const rows = ["round\tpath\tms"];
for (let r = 1; r <= Number(roundsText); r++) for (const [name, f] of Object.entries(paths)) { const t = performance.now(); await f(); rows.push(`${r}\t${name}\t${(performance.now() - t).toFixed(3)}`); }
writeFileSync(out, `${rows.join("\n")}\n`);
for (const name of Object.keys(paths)) {
  const xs = rows.slice(1).map((l) => l.split("\t")).filter((x) => x[1] === name).map((x) => Number(x[2])).sort((a, b) => a - b);
  const q = (p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!.toFixed(2);
  console.log(`${name}\tn=${xs.length}\tp50=${q(0.5)}\tp95=${q(0.95)}\tp99=${q(0.99)}\tmax=${xs.at(-1)!.toFixed(2)}`);
}
