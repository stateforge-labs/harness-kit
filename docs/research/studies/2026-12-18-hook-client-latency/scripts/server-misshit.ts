// usage: bun server-misshit.ts <port> <payloads.jsonl> <withid> ; sequential keep-alive; per fresh uid: first call (miss) then 20 more (hits)
import { readFileSync } from "node:fs";
const [port, file, withId] = process.argv.slice(2);
const bodies = readFileSync(file, "utf8").trim().split("\n");
const call = async (uid: string, i: number) => {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (withId === "1") { h["x-eng-uid"] = uid; h["x-eng-user"] = "u"; h["x-eng-groups"] = "ops"; }
  const t = performance.now();
  const r = await fetch(`http://127.0.0.1:${port}/hook/claude`, { method: "POST", headers: h, body: bodies[i % bodies.length] });
  await r.text(); return performance.now() - t;
};
const hex = (n: number) => n.toString(16).padStart(12, "0");
await call("00000000-0000-4000-8000-" + hex(999999), 0); // warm connection/JIT with a throwaway uid
const miss: number[] = [], hit: number[] = [];
for (let u = 1; u <= 30; u++) {
  const uid = "00000000-0000-4000-8000-" + hex(u);
  miss.push(await call(uid, 1));
  for (let k = 0; k < 20; k++) hit.push(await call(uid, 1));
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.floor(p * (a.length - 1))];
for (const [n, a] of [["miss", miss], ["hit", hit]] as const) console.log(["port" + port, n, a.length, q(a, .5).toFixed(3), q(a, .95).toFixed(3), q(a, .99).toFixed(3)].join("\t"));
