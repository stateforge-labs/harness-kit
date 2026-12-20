// Test preload (bunfig.toml [test] preload): every child a test starts with Bun.spawn dies with the test process.
// Without it a failed, timed-out or interrupted test leaves its `bun src/server.ts` (and fake servers, agents) running.
// Bun.spawn is wrapped to remember the children; they are killed when a test file ends, on exit and on SIGINT, SIGTERM and SIGHUP.
// Only children that this process started are touched, never a process found by name. A SIGKILL of the test process cannot be caught.
import { afterAll } from "bun:test";

const children = new Set<{ pid: number; killed: boolean; exitCode: number | null; kill(signal?: number | NodeJS.Signals): void }>();
const original = Bun.spawn.bind(Bun);

function reap(): void {
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  children.clear();
}

(Bun as { spawn: unknown }).spawn = ((...args: Parameters<typeof Bun.spawn>) => {
  const child = original(...args);
  children.add(child);
  void child.exited.then(() => children.delete(child));
  return child;
}) as typeof Bun.spawn;

// bun test may leave without an "exit" event, so each file also reaps in afterAll
afterAll(reap);
process.on("exit", reap);
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    reap();
    process.exit(code);
  });
}
