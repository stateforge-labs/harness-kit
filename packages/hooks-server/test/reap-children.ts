// Test preload (bunfig.toml [test] preload): the children that tests start with Bun.spawn do not outlive the test run.
//
// What it does
// - Bun.spawn is wrapped. Every child is started with `detached: true`, forced (a caller cannot turn it off: the group kill needs the child to lead its own process group; stdio unchanged) and remembered.
// - `reapNow()` kills the process GROUP of every remembered child that is still alive (process.kill(-pid, SIGKILL)), so a wrapper such as
//   `sh -c` or systemd-socket-activate dies together with what it started.
// - A test file reaps at its own end by calling `reapAfterAll()` at its top level (it registers `afterAll(reapNow)` for that file). A preload cannot do
//   this for every file: `afterAll` in a preload runs once at the very end, and an `afterAll` in a shared kit runs only for the first file that
//   imports the kit. test/e2e/reap-children.test.ts checks that every e2e file that spawns something calls `reapAfterAll()`.
// - The run also reaps when it ends (an afterAll of the preload, which runs once at the end) and on `exit`, and on SIGINT, SIGTERM and SIGHUP (then exits 130, 143, 129). This covers a file that forgot reapAfterAll.
//
// What it does not cover
// - A SIGKILL of the test process cannot be caught.
// - Children started with `Bun.spawnSync`, `node:child_process` or `import { spawn } from "bun"` are not wrapped.
// - Detached agents that a spawned program starts itself (the `harness-hooks hook` binary starts `harness-hooks agent` detached): they are not
//   children of the test. The tests that start them stop them (the sandbox's cleanup sends op `stop`; the installer kit's stopAgent), and
//   each such sandbox lives in a temp directory of its own, so a leftover is found by its environment, never by name.
// Only children that this process started are touched, never a process found by name.
import { afterAll } from "bun:test";

interface Child {
  pid: number;
  exitCode: number | null;
}
const children = new Set<Child>();
const original = Bun.spawn.bind(Bun);

/** For the reaper's own test only: remembers a child that Bun.spawn did not start. */
export function trackForTest(child: Child): void {
  children.add(child);
}

/** Kills the process group of every child that was started and has not exited. */
export function reapNow(): void {
  for (const child of children) {
    if (child.exitCode !== null) continue;
    // Only the group is killed. A failed group kill (ESRCH: nothing is left in the group, and the pid may already belong to an unrelated process) is not
    // turned into a kill of that single pid; a detached child leads its own group, so EPERM cannot happen for one of ours either.
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // the group is gone
    }
  }
  children.clear();
}

/** Call at the top level of a test file that starts children: they are killed when that file's tests have ended. */
export function reapAfterAll(): void {
  afterAll(reapNow);
}

const spawnReaped = ((...args: unknown[]): unknown => {
  const first = args[0];
  const patched = Array.isArray(first) ? [first, { ...((args[1] as object | undefined) ?? {}), detached: true }] : [{ ...(first as object), detached: true }];
  const child = (original as (...a: unknown[]) => Child & { exited: Promise<number> })(...patched);
  children.add(child);
  void child.exited.then(() => children.delete(child));
  return child;
}) as unknown as typeof Bun.spawn;
(Bun as { spawn: unknown }).spawn = spawnReaped;

// `bun test` can finish without an "exit" event, so the preload also reaps in its own afterAll, which runs once when the whole run has ended
afterAll(reapNow);
process.on("exit", reapNow);
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    reapNow();
    process.exit(code);
  });
}
