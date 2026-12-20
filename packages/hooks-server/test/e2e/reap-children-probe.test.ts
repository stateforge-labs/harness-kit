// Run by reap-children.test.ts in a child `bun test`: starts a real hooks-server, then fails, waits or exits.
import { test, expect } from "bun:test";
import { startServer } from "./harness.ts";

test("probe (does nothing unless reap-children.test.ts runs it)", async () => {
  if (!process.env.REAP_PROBE_MARKER) return;
  const s = await startServer();
  expect(s.port).toBeGreaterThan(0);
  const mode = process.env.REAP_PROBE_MODE;
  if (mode === "fail") expect(1).toBe(2);
  if (mode === "hang") await Bun.sleep(120_000);
  await s.stop();
}, 150_000);
