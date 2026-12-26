// Measures cells of the OpenCode agent engine with the real library against a model on 127.0.0.1, prints the list and writes
// src/opencode/measurements.ts from it. No key, no login, no model call. Run from the package:
//   AGENT_TEST_OPENCODE_DIR=<install dir> AGENT_TEST_NODE=<node> BUN_OPTIONS=--conditions=stateforge-source bun scripts/measure-opencode.ts
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { MeasurementResult, type Measurement } from "../src/core/measurement.ts";
import { OPENCODE_SDK_VERSION } from "../src/opencode/sdk-version.ts";
import { OPENCODE_CASES, OPENCODE_WORDS } from "./measure/opencode-cases.ts";

const CASES_FILE = "scripts/measure/opencode-cases.ts";
const OUTPUT = fileURLToPath(new URL("../src/opencode/measurements.ts", import.meta.url));
const HEADER = `import type { Measurement } from "../core/measurement.ts";

/** Written by scripts/measure-opencode.ts from what it printed: run the script instead of editing this file. */
export const OPENCODE_MEASUREMENTS: readonly Measurement[] = [
`;

const date = new Date().toISOString().slice(0, 10);
const outcomes: { readonly row: Measurement; readonly seen: unknown }[] = [];
const only = process.argv.slice(2);
for (const [cell, measure] of Object.entries(OPENCODE_CASES).filter(([name]) => only.length === 0 || only.includes(name))) {
  const seen = await measure().then(
    (checks) => checks,
    (error: unknown) => ({ [`threw: ${error instanceof Error ? error.message : String(error)}`]: false }),
  );
  const result = Object.values(seen).every((held) => held) ? MeasurementResult.Passed : MeasurementResult.Failed;
  const words = OPENCODE_WORDS[cell]?.();
  const row = { cell, version: OPENCODE_SDK_VERSION, program: OPENCODE_SDK_VERSION, date, ref: `${CASES_FILE}#${cell}`, result, ...(words === undefined ? {} : { words }) };
  outcomes.push({ row, seen });
}
if (only.length === 0) {
  await writeFile(OUTPUT, `${HEADER}${outcomes.map((outcome) => `  ${JSON.stringify(outcome.row)},\n`).join("")}];\n`);
}
console.log(JSON.stringify(outcomes.map((outcome) => [outcome.row.cell, outcome.row.result === MeasurementResult.Passed ? "passed" : outcome.seen])));
console.log(outcomes.map((outcome) => JSON.stringify(outcome.row)).join("\n"));
process.exit(0);
