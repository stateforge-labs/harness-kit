import { describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { defaultTreeDeps, processTree } from "../../../src/claude/engines/sdk-process.ts";
import { nodeClock } from "../../../src/driver/node-defaults.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";

const PARENT_SCRIPT = `
const { spawn } = require("node:child_process");
const grandchild = spawn("sleep", ["120"], { stdio: "ignore" });
process.stdout.write("pid:" + grandchild.pid + "\\n");
process.stderr.write("parent-stderr\\n");
setInterval(() => {}, 1000);
`;

function emitter(child: ChildProcess): NodeJS.EventEmitter {
  return child as unknown as NodeJS.EventEmitter;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function grandchildPid(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    let text = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const match = /pid:(\d+)/.exec(text);
      if (match !== null) {
        resolve(Number(match[1]));
      }
    });
  });
}

const PARENT_STDERR = "parent-stderr";
const STDERR_WAIT_MS = 10_000;
const STDERR_POLL_MS = 20;
const FAST = { ...defaultTreeDeps(nodeClock), killAfterMs: 200, giveUpMs: 4000 };
const LONG_GIVE_UP_MS = 20_000;
const REAP_CEILING_MS = 12_000;

describe("sdk process tree", () => {
  test("after the leader is stopped the reap waits for the descendants and kills what is left", async () => {
    const tree = processTree(FAST);
    const abort = new AbortController();
    const child = tree.spawn({ command: process.execPath, args: ["-e", PARENT_SCRIPT], env: { PATH: process.env["PATH"] }, signal: abort.signal });
    emitter(child).on("error", () => undefined);
    const pid = await grandchildPid(child);
    expect(alive(pid)).toBe(true);
    const stderrDeadline = Date.now() + STDERR_WAIT_MS;
    while (!tree.stderrTail().includes(PARENT_STDERR) && Date.now() < stderrDeadline) await new Promise((resolve) => setTimeout(resolve, STDERR_POLL_MS));
    abort.abort();
    expect(await tree.reap()).toBe("gone");
    expect(alive(pid)).toBe(false);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(tree.stderrTail()).toContain(PARENT_STDERR);
  }, 20_000);

  test("a reap with nothing spawned returns at once", async () => {
    await processTree(FAST).reap();
  });

  test("a tree that already exited is reaped without waiting for the give-up time", async () => {
    const tree = processTree({ ...FAST, giveUpMs: LONG_GIVE_UP_MS });
    const child = tree.spawn({ command: process.execPath, args: ["-e", "process.exit(0)"], env: { PATH: process.env["PATH"] }, signal: new AbortController().signal });
    await new Promise((resolve) => emitter(child).once("exit", resolve));
    const started = Date.now();
    await tree.reap();
    expect(Date.now() - started).toBeLessThan(REAP_CEILING_MS);
  });

  test("on a platform without process groups the reap does nothing", async () => {
    const tree = processTree({ ...FAST, platform: "win32" });
    const child = tree.spawn({ command: process.execPath, args: ["-e", "process.exit(0)"], env: { PATH: process.env["PATH"] }, signal: new AbortController().signal });
    await new Promise((resolve) => emitter(child).once("exit", resolve));
    expect(await tree.reap()).toBe("unconfirmed");
  });

  test("a reap that runs out of time on the injected clock says unconfirmed, and a kill then clears the tree", async () => {
    const clock = fakeClock();
    const tree = processTree({ platform: process.platform, clock, killAfterMs: 100_000, giveUpMs: 1000 });
    const child = tree.spawn({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: { PATH: process.env["PATH"] }, signal: new AbortController().signal });
    emitter(child).on("error", () => undefined);
    const pid = child.pid as number;
    const reaping = tree.reap();
    for (let step = 0; step < 15; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      clock.advance(100);
    }
    expect(await reaping).toBe("unconfirmed");
    expect(alive(pid)).toBe(true);
    await tree.kill();
    const second = tree.reap();
    for (let step = 0; step < 40 && alive(pid); step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      clock.advance(50);
    }
    expect(await second).toBe("gone");
    expect(alive(pid)).toBe(false);
  }, 20_000);

  test("the stderr tail is bounded", async () => {
    const tree = processTree(FAST);
    const child = tree.spawn({ command: process.execPath, args: ["-e", "process.stderr.write('x'.repeat(20000))"], env: { PATH: process.env["PATH"] }, signal: new AbortController().signal });
    await new Promise((resolve) => emitter(child).once("exit", resolve));
    await tree.reap();
    expect(tree.stderrTail().length).toBeLessThanOrEqual(8192);
    expect(tree.stderrTail().length).toBeGreaterThan(0);
  });
});
