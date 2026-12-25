// Measures every cell and hook point of the Claude agent engine with the real program against a model on 127.0.0.1, prints the list
// and writes src/claude/measurements.ts from it. No key, no login, no model call. Run from the package:
//   AGENT_TEST_CLAUDE_BINARY=<program> BUN_OPTIONS=--conditions=stateforge-source bun scripts/measure-claude.ts
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MeasurementResult, type Measurement } from "../src/core/measurement.ts";
import { CLAUDE_CASES } from "./measure/claude-cases.ts";
import { arrivedWords, carriedEffort, EFFORT_MODELS, EFFORT_WORDS, type EffortSeen } from "./measure/claude-effort.ts";
import { program } from "./measure/claude-world.ts";

const AT_ONCE = 3;
const EFFORT_CELL = "effort";
const CASES_FILE = "scripts/measure/claude-cases.ts";
const EFFORT_FILE = "scripts/measure/claude-effort.ts";
const OUTPUT = fileURLToPath(new URL("../src/claude/measurements.ts", import.meta.url));
const HEADER = `import type { Measurement } from "../core/measurement.ts";

/** Written by scripts/measure-claude.ts from what it printed: run the script instead of editing this file. */
export const CLAUDE_MEASUREMENTS: readonly Measurement[] = [
`;

async function sdkVersion(): Promise<string> {
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  const manifest = JSON.parse(await readFile(join(dirname(entry), "package.json"), "utf8")) as { version: string };
  return manifest.version;
}

async function programVersion(): Promise<string> {
  const { stdout } = await promisify(execFile)(program(), ["--version"], { env: {} });
  return stdout.trim().split(" ")[0] ?? "";
}

/** Runs the jobs with at most `AT_ONCE` of them at a time and keeps their order. */
async function pooled<T>(jobs: readonly (() => Promise<T>)[]): Promise<T[]> {
  const results: T[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const at = next;
      next += 1;
      results[at] = await (jobs[at] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return results;
}

interface Outcome {
  readonly cell: string;
  readonly ref: string;
  readonly passed: boolean;
  readonly seen: unknown;
  readonly words?: readonly string[];
}

async function measureCase(cell: string): Promise<Outcome> {
  const ref = `${CASES_FILE}#${cell}`;
  try {
    const checks = await (CLAUDE_CASES[cell] as NonNullable<(typeof CLAUDE_CASES)[string]>)();
    return { cell, ref, passed: Object.values(checks).every((held) => held), seen: checks };
  } catch (error) {
    return { cell, ref, passed: false, seen: { threw: error instanceof Error ? error.message : String(error) } };
  }
}

async function measureEffort(): Promise<Outcome> {
  const asked = EFFORT_MODELS.flatMap((model) => [null, ...EFFORT_WORDS].map((word) => () => carriedEffort(model, word)));
  const seen: EffortSeen[] = await pooled(asked);
  const words = arrivedWords(seen);
  return { cell: EFFORT_CELL, ref: EFFORT_FILE, passed: words.length > 0, seen, words };
}

function rowText(row: Measurement): string {
  return `  ${JSON.stringify(row)},\n`;
}

const outcomes = [...(await pooled(Object.keys(CLAUDE_CASES).map((cell) => () => measureCase(cell)))), await measureEffort()];
const version = await sdkVersion();
const ran = await programVersion();
const date = new Date().toISOString().slice(0, 10);
const rows: Measurement[] = outcomes.map((outcome) => ({
  cell: outcome.cell,
  version,
  program: ran,
  date,
  ref: outcome.ref,
  result: outcome.passed ? MeasurementResult.Passed : MeasurementResult.Failed,
  ...(outcome.words === undefined ? {} : { words: outcome.words }),
}));
await writeFile(OUTPUT, `${HEADER}${rows.map(rowText).join("")}];\n`);
console.log(JSON.stringify(outcomes.map((outcome, at) => ({ ...rows[at], seen: outcome.seen })), null, 1));
