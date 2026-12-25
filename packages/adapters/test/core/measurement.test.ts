import { describe, expect, test } from "bun:test";
import { SupportState } from "../../src/core/capability.ts";
import { measuredSupport, MeasurementResult, type Measurement } from "../../src/core/measurement.ts";

const EVIDENCE = { version: "1.0.0", program: "2.0.0", date: "2026-01-02", ref: "a-case" };
const ROWS: readonly Measurement[] = [
  { cell: "resume", ...EVIDENCE, result: MeasurementResult.Passed },
  { cell: "stop", ...EVIDENCE, result: MeasurementResult.Failed },
];

describe("the support a cell has by its measurement", () => {
  test("a passed row gives supported with its evidence", () => {
    expect(measuredSupport(ROWS, "resume")).toEqual({ state: SupportState.Supported, evidence: EVIDENCE });
  });

  test("a passed row of a cell got another way gives emulated with its evidence", () => {
    expect(measuredSupport(ROWS, "resume", "another way")).toEqual({ state: SupportState.Emulated, how: "another way", evidence: EVIDENCE });
  });

  test("a failed row and a missing row give unmeasured with a question", () => {
    for (const cell of ["stop", "nothing"]) {
      const support = measuredSupport(ROWS, cell, "another way");
      expect(support.state === SupportState.Unmeasured && support.question.endsWith("?")).toBe(true);
    }
  });
});
