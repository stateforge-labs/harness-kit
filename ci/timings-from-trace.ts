// Builds ci/test-timings.json (the --timings file of `bun test --shard`) from the trace of a green test job.
// Usage: bun ci/timings-from-trace.ts <job-trace.log> > ci/test-timings.json
// The time of a file is the sum of its tests' times. The file only balances the shards; it never decides which tests run.
import { readFileSync } from "node:fs";

const trace = process.argv[2];
if (!trace) {
  console.error("usage: bun ci/timings-from-trace.ts <job-trace.log>");
  process.exit(2);
}
const files: Record<string, number> = {};
let current: string | undefined;
for (const raw of readFileSync(trace, "utf8").split("\n")) {
  // A GitLab trace line: "<timestamp> <stream><flag> <text>"; the text may carry colour codes.
  const text = raw.replace(/^\S+ \d\d[OE][+ ]?/, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
  const header = /^(\S+\.test\.ts):$/.exec(text);
  if (header) {
    current = header[1]!;
    files[current] ??= 0;
    continue;
  }
  const row = /^\((pass|fail|skip)\) .*? \[([\d.]+)ms\]$/.exec(text);
  if (row && current) files[current]! += Number(row[2]);
}
const sorted = Object.fromEntries(Object.entries(files).map(([f, ms]) => [f, Math.round(ms)] as const).sort(([a], [b]) => a.localeCompare(b)));
console.log(JSON.stringify({ version: 1, files: sorted }, null, 2));
