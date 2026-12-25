// The real launcher and the real child program in a real process. The library is the fake one, installed like OpenCode is, and Bun
// runs the child, so these tests need no OpenCode and no Node.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTree } from "../../../src/agent/constants.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import { ENTRY, Script } from "./fake-library.ts";
import { KEY, runInput } from "./run-input.ts";

const root = mkdtempSync(join(tmpdir(), "opencode-process-"));
const sdk = join(root, "node_modules", "@opencode", "sdk");
mkdirSync(sdk, { recursive: true });
writeFileSync(join(sdk, "package.json"), JSON.stringify({ version: "2.5.1", exports: { ".": { import: "./index.ts" } } }));
writeFileSync(join(sdk, "index.ts"), `export { OpenCode } from ${JSON.stringify(ENTRY)};\n`);

const DIRS = { cwd: root, home: root, configDir: root, tmpDir: root };

function started(prompt: string, path: string = process.execPath, signal?: AbortSignal) {
  const input = runInput({ options: { dirs: DIRS, binary: { path, runtime: null } }, start: { prompt, instructions: "" }, ...(signal === undefined ? {} : { signal }) });
  const run = openCodeSdkEngine({ installDir: root, nodeVersion: async () => "v24.15.0" }).start({ ...input, env: { HOME: root, ANTHROPIC_API_KEY: KEY }, clock: realClock });
  return run;
}

const realClock = {
  now: () => Date.now(),
  after(ms: number, fn: () => void) {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

const gone = (pid: number): boolean => {
  const probe = () => process.kill(pid, 0);
  try {
    probe();
    return false;
  } catch {
    return true;
  }
};

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the child in a real process", () => {
  test("runs to its end and leaves no process", async () => {
    const run = started(Script.Finish);
    const done = await run.done;
    if (!done.ok) throw new Error(done.failure.message);
    expect(done.value.output.turns).toBe(1);
    const pid = Number(done.value.output.text.split(" ")[1]);
    expect(pid).not.toBe(process.pid);
    expect(run.tree?.()).toBe(AgentTree.Gone);
    expect(gone(pid)).toBe(true);
  });

  test("is interrupted by a cancel while it works", async () => {
    const run = started(Script.Wait);
    let pid = 0;
    for await (const event of run.events) {
      if (event.kind === "text") {
        pid = Number(event.text.split(" ")[1]);
        run.cancel();
      }
    }
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(pid).toBeGreaterThan(0);
    expect(gone(pid)).toBe(true);
    expect(run.tree?.()).toBe(AgentTree.Gone);
  });

  test("that dies gives its exit code and what it wrote", async () => {
    const run = started(Script.Die);
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "exit", code: 3, stderrTail: "dying now" } });
  });

  test("whose Node cannot say its version is not started", async () => {
    const input = runInput({ options: { dirs: DIRS, binary: { path: join(root, "no-node-here"), runtime: null } } });
    const run = openCodeSdkEngine({ installDir: root }).start({ ...input, clock: realClock });
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable" } });
  });

  test("whose program is not there still settles", async () => {
    const run = started(Script.Finish, join(root, "no-node-here"));
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "exit" } });
    expect(run.tree?.()).toBe(AgentTree.Gone);
  });
});
