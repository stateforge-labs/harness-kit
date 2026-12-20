import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ADR 0008 follow-up: a failed, interrupted or terminated test run leaves no hooks-server behind.
// The processes of one run are found by a unique marker in their environment, never by name.
const ROOT = join(import.meta.dir, "..", "..", "..", "..");
const PROBE = "packages/hooks-server/test/e2e/reap-children-probe.test.ts";
const PKG = join(ROOT, "packages", "hooks-server");
const PKG_PROBE = "test/e2e/reap-children-probe.test.ts";
const Where = { Root: "root", Package: "package" } as const;

function carrying(marker: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/environ`, "latin1").split("\0").includes(`REAP_PROBE_MARKER=${marker}`)) found.push(Number(entry));
    } catch {
      // gone, or not ours
    }
  }
  return found;
}

function isServer(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "latin1").includes("src/server.ts");
  } catch {
    return false;
  }
}

async function run(mode: "fail" | "hang", end: null | "SIGINT" | "SIGTERM", where: (typeof Where)[keyof typeof Where] = Where.Root): Promise<{ servers: number; left: number[]; code: number | null }> {
  const marker = `${process.pid}-${mode}-${end}-${Date.now()}`;
  const dir = mkdtempSync(join(tmpdir(), "reap-"));
  const proc = Bun.spawn(["bun", "test", "--timeout", "150000", where === Where.Root ? `./${PROBE}` : `./${PKG_PROBE}`], {
    cwd: where === Where.Root ? ROOT : PKG,
    env: { ...process.env, TMPDIR: dir, REAP_PROBE_MODE: mode, REAP_PROBE_MARKER: marker, BUN_OPTIONS: "--conditions=stateforge-source" },
    stdout: "ignore",
    stderr: "ignore",
  });
  let servers: number[] = [];
  if (end) {
    const deadline = Date.now() + 30_000;
    while (servers.length === 0 && Date.now() < deadline) {
      await Bun.sleep(100);
      servers = carrying(marker).filter(isServer);
    }
    proc.kill(end);
  } else {
    // the test fails by itself; the server appears briefly, so look while it runs
    const watcher = (async () => {
      while (proc.exitCode === null) {
        servers = [...new Set([...servers, ...carrying(marker).filter(isServer)])];
        await Bun.sleep(50);
      }
    })();
    await proc.exited;
    await watcher;
  }
  const code = await proc.exited;
  await Bun.sleep(500);
  return { servers: servers.length, left: carrying(marker).filter(isServer), code };
}

describe("a test run leaves no hooks-server process behind", () => {
  test("a failed assertion", async () => {
    const r = await run("fail", null);
    expect(r.servers).toBeGreaterThan(0);
    expect(r.code).not.toBe(0);
    expect(r.left).toEqual([]);
  }, 90_000);

  test("SIGINT in the middle of the run", async () => {
    const r = await run("hang", "SIGINT");
    expect(r.servers).toBeGreaterThan(0);
    expect(r.left).toEqual([]);
  }, 90_000);

  test("SIGTERM in the middle of the run", async () => {
    const r = await run("hang", "SIGTERM");
    expect(r.servers).toBeGreaterThan(0);
    expect(r.left).toEqual([]);
  }, 90_000);

  test.each(["fail", "SIGINT", "SIGTERM"] as const)("the same, when `bun test` runs from packages/hooks-server: %s", async (how) => {
    const r = how === "fail" ? await run("fail", null, Where.Package) : await run("hang", how, Where.Package);
    expect(r.servers).toBeGreaterThan(0);
    expect(r.left).toEqual([]);
  }, 90_000);
});
