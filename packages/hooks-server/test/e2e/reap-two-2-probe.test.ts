import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// File B of the two-file case: the child that file A left is gone when B runs (does nothing without the env).
test("B finds A's child gone", async () => {
  const dir = process.env.REAP_TWO_DIR;
  if (dir === undefined) return;
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  await Bun.sleep(300);
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  expect({ pid, alive }).toEqual({ pid, alive: false });
});
