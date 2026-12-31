import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { emulated, isUsable, supported, unmeasuredSupport, unsupported } from "../../src/core/capability.ts";
import { argvBytes, envBytes, LINUX_ARGV_EVIDENCE, LINUX_MAX_ARG_BYTES, LINUX_MAX_ARGV_BYTES, longestArgBytes } from "../../src/core/limits.ts";
import { measuredSupport, MeasurementResult, type Measurement } from "../../src/core/measurement.ts";
import { secret, secretIsEmpty } from "../../src/core/secret.ts";
import { asSessionId } from "../../src/core/session.ts";
import { parseVersion } from "../../src/core/version.ts";

const pkg = join(import.meta.dir, "..", "..");
const ALLOWED_REVEAL = ["src/core/secret.ts", "src/driver/env-plan.ts"] as const;

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourcesUnder(path) : name.endsWith(".ts") ? [path] : [];
  });
}

describe("core primitives", () => {
  test("capability support cells and asSessionId", () => {
    expect(isUsable(supported)).toBe(true);
    expect(isUsable(emulated("prompt wrapper"))).toBe(true);
    expect(isUsable(unsupported("harness-limit"))).toBe(false);
    expect(isUsable(unmeasuredSupport("does the flag exist?"))).toBe(false);
    expect(supported).toEqual({ state: "supported" });
    expect(emulated("how")).toEqual({ state: "emulated", how: "how" });
    expect(unsupported("not-implemented")).toEqual({ state: "unsupported", reason: "not-implemented" });
    expect(unmeasuredSupport("q")).toEqual({ state: "unmeasured", question: "q" });
    expect(asSessionId("")).toBeNull();
    expect(asSessionId("abc-123") as string | null).toBe("abc-123");
  });

  test("argv/env byte budgets and measured Linux limits", () => {
    expect(argvBytes(["a", "bc"])).toBe(5);
    expect(argvBytes([])).toBe(0);
    expect(argvBytes(["é"])).toBe(3);
    expect(longestArgBytes(["é", "abc"])).toBe(3);
    expect(longestArgBytes(["a", "bcd", ""])).toBe(3);
    expect(longestArgBytes([])).toBe(0);
    expect(envBytes({ A: "bc" })).toBe(5);
    expect(envBytes({})).toBe(0);
    expect(LINUX_MAX_ARGV_BYTES).toBe(2_097_152);
    expect(LINUX_MAX_ARG_BYTES).toBe(131_071);
    expect(LINUX_ARGV_EVIDENCE).toEqual({ kind: "probe", ref: "probe of the Linux execve argument limits", harnessVersion: null, capturedAt: "2026-11-09" });
  });

  test("measuredSupport maps passed/failed/missing rows", () => {
    const evidence = { version: "1.0.0", program: "2.0.0", date: "2026-01-02", ref: "a-case" };
    const rows: readonly Measurement[] = [
      { cell: "resume", ...evidence, result: MeasurementResult.Passed },
      { cell: "stop", ...evidence, result: MeasurementResult.Failed },
    ];
    expect(measuredSupport(rows, "resume")).toEqual({ state: "supported", evidence });
    expect(measuredSupport(rows, "resume", "another way")).toEqual({ state: "emulated", how: "another way", evidence });
    for (const cell of ["stop", "nothing"]) {
      const support = measuredSupport(rows, cell, "another way");
      expect(support.state === "unmeasured" && support.question.endsWith("?")).toBe(true);
    }
  });

  test("reveal( is only called in allowed files and declared in secret.ts", () => {
    const callers = sourcesUnder(join(pkg, "src"))
      .filter((file) => /\breveal\(/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(pkg.length + 1));
    for (const file of callers) expect(ALLOWED_REVEAL as readonly string[]).toContain(file);
    expect(callers).toContain("src/core/secret.ts");
  });

  test("secretIsEmpty and parseVersion", () => {
    expect(secretIsEmpty(secret(""))).toBe(true);
    expect(secretIsEmpty(secret("x"))).toBe(false);
    expect(secretIsEmpty(secret(" "))).toBe(false);
    const val = secret("sk-SENTINEL-7f3a9c");
    secretIsEmpty(val);
    expect(JSON.stringify(val)).not.toContain("sk-SENTINEL-7f3a9c");
    expect(inspect(val, { depth: 9 })).not.toContain("sk-SENTINEL-7f3a9c");

    expect(parseVersion("2.1.319 (Claude Code)")).toBe("2.1.319");
    expect(parseVersion("codex-cli 0.167.0")).toBe("0.167.0");
    expect(parseVersion("opencode v2.2.6")).toBe("2.2.6");
    expect(parseVersion("tool 1.2.3-beta.1 build")).toBe("1.2.3-beta.1");
    expect(parseVersion("no digits here")).toBeNull();
  });
});
