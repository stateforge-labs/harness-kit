// usage: bun server-cold.ts <label> <runs> <payload.json> -- <cmd...>   (env PORT set here) ; spawn -> first POST 200, then RSS from /proc
import { readFileSync } from "node:fs";
const [label, runs, payload] = process.argv.slice(2, 5);
const cmd = process.argv.slice(6);
const body = readFileSync(payload, "utf8");
const port = 18795;
for (let i = 0; i < Number(runs); i++) {
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { env: { ...process.env, PORT: String(port), HOOK_LOG_FILE: "/dev/null", BUN_OPTIONS: "--conditions=stateforge-source" }, stdout: "ignore", stderr: "ignore", cwd: "/home/coder/Projects/homelab/harness-kit.worktrees/g12-int/packages/hooks-server" });
  let ms = -1;
  while (performance.now() - t0 < 10000) {
    try { const r = await fetch(`http://127.0.0.1:${port}/hook/claude`, { method: "POST", body, headers: { "content-type": "application/json" } }); if (r.status === 200) { ms = performance.now() - t0; break; } } catch {}
    await Bun.sleep(1);
  }
  const rss = readFileSync(`/proc/${p.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)?.[1];
  console.log([label, i, ms.toFixed(1), rss].join("\t"));
  p.kill(); await p.exited;
}
