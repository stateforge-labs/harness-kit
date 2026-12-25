import { SupportState, unmeasuredSupport, type CellEvidence, type Support } from "./capability.ts";

export const MeasurementResult = { Passed: "passed", Failed: "failed" } as const;
export type MeasurementResult = (typeof MeasurementResult)[keyof typeof MeasurementResult];

/** One row the measuring script writes: the cell or hook point, the run that looked at it and what it found. */
export interface Measurement extends CellEvidence {
  readonly cell: string;
  readonly result: MeasurementResult;
  readonly words?: readonly string[];
}

export function measurementOf(rows: readonly Measurement[], cell: string): Measurement | null {
  return rows.find((row) => row.cell === cell) ?? null;
}

function failedQuestion(row: Measurement): string {
  return `why did the measurement of ${row.date} against SDK ${row.version} and program ${row.program} fail?`;
}

/** The support a cell has by its measurement: usable only when it passed, with `how` when the harness gets there another way. */
export function measuredSupport(rows: readonly Measurement[], cell: string, how?: string): Support {
  const row = measurementOf(rows, cell);
  if (row === null) {
    return unmeasuredSupport("has the measuring script run this cell?");
  }
  if (row.result !== MeasurementResult.Passed) {
    return unmeasuredSupport(failedQuestion(row));
  }
  const evidence: CellEvidence = { version: row.version, program: row.program, date: row.date, ref: row.ref };
  return how === undefined ? { state: SupportState.Supported, evidence } : { state: SupportState.Emulated, how, evidence };
}
