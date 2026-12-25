// The cells and hook points of the Claude agent engine come from the rows the measuring script wrote, and the docs name what it measures.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLAUDE_DRIVER } from "../../src/claude/driver.ts";
import { CLAUDE_MEASUREMENTS } from "../../src/claude/measurements.ts";
import { CLAUDE_SDK_VERSION } from "../../src/claude/sdk-version.ts";
import { evidenceOf, isUsable, type Support } from "../../src/core/capability.ts";
import { measurementOf, MeasurementResult } from "../../src/core/measurement.ts";

const DOCS = readFileSync(fileURLToPath(new URL("../../docs/agent.md", import.meta.url)), "utf8");
const TABLE_HEADER = "| Cell or hook point | What the case shows |";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const supports: readonly (readonly [string, Support])[] = [
  ...Object.entries(CLAUDE_DRIVER.capabilities).map(([name, cell]) => [name, cell.sdk] as const),
  ...Object.entries(CLAUDE_DRIVER.hooks ?? {}),
];

function documented(): readonly string[] {
  const rows = DOCS.slice(DOCS.indexOf(TABLE_HEADER)).split("\n").slice(2);
  const end = rows.findIndex((row) => !row.startsWith("|"));
  return rows.slice(0, end).map((row) => (row.split("|")[1] ?? "").trim().replaceAll("`", ""));
}

describe("the measurements of the Claude agent engine", () => {
  test("every row has a date that exists, the pinned version and a program", () => {
    expect(CLAUDE_MEASUREMENTS.length).toBeGreaterThan(0);
    for (const row of CLAUDE_MEASUREMENTS) {
      expect(DATE.test(row.date) && !Number.isNaN(Date.parse(row.date))).toBe(true);
      expect(row.version).toBe(CLAUDE_SDK_VERSION);
      expect(row.program.length).toBeGreaterThan(0);
    }
  });

  test("a cell or hook point is usable exactly when its row passed, and carries the evidence of that row", () => {
    for (const [name, support] of supports) {
      const row = measurementOf(CLAUDE_MEASUREMENTS, name);
      expect([name, isUsable(support)]).toEqual([name, row?.result === MeasurementResult.Passed]);
      if (row !== null && isUsable(support)) {
        expect(evidenceOf(support)).toEqual({ version: row.version, program: row.program, date: row.date, ref: row.ref });
      }
    }
  });

  test("no row is for a name the driver does not have", () => {
    const names = new Set(supports.map(([name]) => name));
    expect(CLAUDE_MEASUREMENTS.filter((row) => !names.has(row.cell))).toEqual([]);
  });

  test("the table of the docs names every measured cell and hook point once", () => {
    expect([...documented()].sort()).toEqual(CLAUDE_MEASUREMENTS.map((row) => row.cell).sort());
  });
});
