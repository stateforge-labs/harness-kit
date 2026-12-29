import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAntigravityMeasurements } from "./measure/antigravity-cases.ts";

const out = join(import.meta.dir, "..", "src", "antigravity", "measurements.ts");
const rows = await runAntigravityMeasurements();
const body = [
  'import type { Measurement } from "../core/measurement.ts";',
  "",
  "export const ANTIGRAVITY_MEASUREMENTS: readonly Measurement[] = [",
  ...rows.map((r) => `  ${JSON.stringify(r)},`),
  "];",
  "",
].join("\n");

if (process.argv.includes("--write")) {
  writeFileSync(out, body, "utf8");
}
process.stdout.write(body);
