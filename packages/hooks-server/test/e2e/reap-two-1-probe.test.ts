import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { reapAfterAll } from "../reap-children.ts";

// File A of the two-file case of reap-children.test.ts: leaves a child running at the end of its tests (does nothing without the env).
if (process.env.REAP_TWO_DIR !== undefined && process.env.REAP_TWO_A_REAPS !== "0") reapAfterAll();

test("A leaves a child behind", () => {
  const dir = process.env.REAP_TWO_DIR;
  if (dir === undefined) return;
  const child = Bun.spawn(["sh", "-c", "sleep 300 & wait"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  writeFileSync(join(dir, "pid"), String(child.pid));
  expect(child.exitCode).toBeNull();
});
