// Cold path: time from spawning the login agent to its first answer on the socket (status op), N runs.
// bun agent-start.ts <runs> <out.tsv> <cmd...>   (env: XDG_RUNTIME_DIR, XDG_CONFIG_HOME set by the caller)
import { connect } from "node:net";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [runsText, out, ...cmd] = process.argv.slice(2) as [string, string, ...string[]];
const dir = join(process.env.XDG_RUNTIME_DIR!, "harness-hooks");
const sock = join(dir, "agent.sock");
const ask = () => new Promise<boolean>((done) => {
  const c = connect(sock, () => c.write('{"op":"status"}\n'));
  c.on("data", () => { c.destroy(); done(true); });
  c.on("error", () => done(false));
});
const rows = ["run\tms"];
for (let i = 1; i <= Number(runsText); i++) {
  rmSync(sock, { force: true });
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  while (!(await ask())) await Bun.sleep(1);
  rows.push(`${i}\t${(performance.now() - t0).toFixed(1)}`);
  p.kill(); await p.exited;
}
writeFileSync(out, `${rows.join("\n")}\n`);
const xs = rows.slice(1).map((r) => Number(r.split("\t")[1])).sort((a, b) => a - b);
console.log(`n=${xs.length} p50=${xs[Math.floor(xs.length / 2)]} max=${xs.at(-1)}`);
