// Interleaved timing of hook-client candidates (benchmark rules: one timer, candidates interleaved per round, raw TSV kept).
// bun bench.ts <candidates.json> <rounds> <warm|cold> <out.tsv>
// candidates.json: [{ "name", "cmd": [..], "env": {..}, "stdin": "<file>", "evict": ["<file>", ..], "expect": "<substring of stdout>" }]
import { readFileSync, writeFileSync } from "node:fs";

interface Candidate { name: string; cmd: string[]; env?: Record<string, string>; stdin?: string; evict?: string[]; expect?: string }
const [file, roundsText, mode, out] = process.argv.slice(2);
if (!file || !roundsText || !mode || !out) throw new Error("usage: bench.ts <candidates.json> <rounds> <warm|cold> <out.tsv>");
const candidates: Candidate[] = JSON.parse(readFileSync(file, "utf8"));
const rounds = Number(roundsText);
const evictScript = new URL("./evict.py", import.meta.url).pathname;
const rows: string[] = ["round\tcandidate\tmode\tms\tok"];
const inputs = new Map(candidates.map((c) => [c.name, c.stdin ? readFileSync(c.stdin) : new Uint8Array()]));

function runOnce(c: Candidate): { ms: number; ok: boolean; stdout: string } {
  if (mode === "cold" && c.evict?.length) Bun.spawnSync(["python3", "-I", evictScript, ...c.evict]);
  const t0 = performance.now();
  const r = Bun.spawnSync(c.cmd, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...c.env }, stdin: inputs.get(c.name), stdout: "pipe", stderr: "pipe" });
  const ms = performance.now() - t0;
  const stdout = r.stdout.toString();
  return { ms, ok: r.exitCode === 0 && (!c.expect || stdout.includes(c.expect)), stdout };
}

// smoke round: output kept
const smoke: Record<string, string> = {};
for (const c of candidates) smoke[c.name] = runOnce(c).stdout.trim().slice(0, 400);
writeFileSync(out.replace(/\.tsv$/, ".smoke.json"), JSON.stringify(smoke, null, 2));
for (let round = 1; round <= rounds; round++) {
  for (const c of candidates) {
    const { ms, ok } = runOnce(c);
    rows.push(`${round}\t${c.name}\t${mode}\t${ms.toFixed(3)}\t${ok ? 1 : 0}`);
  }
}
writeFileSync(out, `${rows.join("\n")}\n`);
// summary
const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? NaN;
console.log(`candidate\tn\tok\tp50\tp95\tmin\tmax   (${mode}, ms)`);
for (const c of candidates) {
  const xs = rows.slice(1).map((l) => l.split("\t")).filter((f) => f[1] === c.name);
  const ms = xs.map((f) => Number(f[3])).sort((a, b) => a - b);
  console.log(`${c.name}\t${ms.length}\t${xs.filter((f) => f[4] === "1").length}\t${q(ms, 0.5).toFixed(1)}\t${q(ms, 0.95).toFixed(1)}\t${ms[0]?.toFixed(1)}\t${ms.at(-1)?.toFixed(1)}`);
}
