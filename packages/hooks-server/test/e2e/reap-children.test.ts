import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { reapNow, trackForTest } from "../reap-children.ts";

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

  // Per file: the child that file A leaves is killed when A's tests end, so file B (the next one in the same run) finds it gone.
  for (const [reaps, passes] of [[true, true], [false, false]] as const) {
    test(`two files in one run: A ${reaps ? "calls" : "does not call"} reapAfterAll(), so B ${passes ? "finds A's child gone" : "still finds it (the run only reaps at its end)"}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "reap-two-"));
      const proc = Bun.spawn(["bun", "test", "--timeout", "30000", "./packages/hooks-server/test/e2e/reap-two-1-probe.test.ts", "./packages/hooks-server/test/e2e/reap-two-2-probe.test.ts"], {
        cwd: ROOT,
        env: { ...process.env, TMPDIR: dir, REAP_TWO_DIR: dir, REAP_TWO_A_REAPS: reaps ? "1" : "0", BUN_OPTIONS: "--conditions=stateforge-source" },
        stdout: "ignore",
        stderr: "ignore",
      });
      expect((await proc.exited) === 0).toBe(passes);
      // and at the end of the run nothing is left either way
      await Bun.sleep(300);
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    }, 90_000);
  }

  test("every e2e test file that starts a process or a server calls reapAfterAll()", () => {
    const spawning = /Bun\.spawn\(|startServer|makeSandbox|startFront|spawnWithSocket|startSocketServer|startCapturingServer|startFakeAuthentik|startFakeHookAgent/;
    const missing = readdirSync(import.meta.dir)
      .filter((f) => f.endsWith(".test.ts") && !f.startsWith("reap-"))
      .filter((f) => spawning.test(readFileSync(join(import.meta.dir, f), "utf8")) && !readFileSync(join(import.meta.dir, f), "utf8").includes("reapAfterAll();"));
    expect(missing).toEqual([]);
  });

  // Review 10, m8
  test("a caller cannot turn detached off: the child leads its own process group, so the group kill reaches it", () => {
    const child = Bun.spawn(["sleep", "30"], { detached: false, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    try {
      // field 5 of /proc/<pid>/stat is the process group id
      const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
      const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      expect(pgrp).toBe(child.pid);
    } finally {
      child.kill("SIGKILL");
    }
  });

  test("a failed group kill (ESRCH) is not turned into a kill of the single pid, which may belong to someone else", async () => {
    // a grandchild that outlives its shell leads no group (it stays in the dead shell's), so `kill(-pid)` finds no group for it
    const shell = Bun.spawn(["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const pid = Number((await new Response(shell.stdout).text()).trim());
    await shell.exited;
    try {
      expect(Number.isInteger(pid) && pid > 1).toBe(true);
      expect(() => process.kill(-pid, 0)).toThrow();
      trackForTest({ pid, exitCode: null });
      reapNow();
      await Bun.sleep(200);
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  });
});
