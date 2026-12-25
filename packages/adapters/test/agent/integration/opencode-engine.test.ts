// The OpenCode engine from end to end: our parent, our child, the real library and a stand-in model on this machine.
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTree } from "../../../src/agent/constants.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import { messagesTextStream } from "../../../src/testing/index.ts";
import { collected, KEY, runInput } from "../../opencode/sdk/run-input.ts";
import { HAS_OPENCODE, NODE_PROGRAM, OPENCODE_DIR } from "./opencode-program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const roots: string[] = [];

const realClock = {
  now: () => Date.now(),
  after(ms: number, fn: () => void) {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};

async function started(asked: () => Promise<void> = () => Promise.resolve()) {
  const root = await mkdtemp(join(tmpdir(), "opencode-engine-"));
  roots.push(root);
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await recordingMessagesApi([messagesTextStream("done")], asked);
  const input = runInput({ options: { dirs, binary: { path: NODE_PROGRAM, runtime: "node" }, credential: { mode: "api-key", key: runInput().options.credential.key, baseUrl: api.baseUrl } } });
  const engine = openCodeSdkEngine({ installDir: OPENCODE_DIR ?? "" });
  const run = engine.start({ ...input, env: { HOME: dirs.home, TMPDIR: dirs.tmpDir, ANTHROPIC_API_KEY: KEY }, clock: realClock });
  return { api, run, events: collected(run.events) };
}

afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

describe.skipIf(!HAS_OPENCODE)("the OpenCode engine with the real library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("one prompt is one model call with our instructions, and its answer, usage and an empty tree come back", async () => {
    const { api, run, events } = await started();
    const done = await run.done;
    if (!done.ok) throw new Error(JSON.stringify(done.failure));
    expect(done.value.output).toMatchObject({ text: "done", turns: 1, model: "stand-in-model" });
    expect(done.value.output.usage).toEqual([{ turn: 1, model: "stand-in-model", input: expect.any(Number) as never, cacheWrite: expect.any(Number) as never, cacheRead: expect.any(Number) as never, output: expect.any(Number) as never }]);
    expect((await events).map((event) => event.kind)).toEqual(["started", "turn", "text", "usage"]);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.key).toBe(KEY);
    expect(api.requests[0]?.body["system"]).toMatchObject([{ text: "be brief" }]);
    expect(run.tree?.()).toBe(AgentTree.Gone);
    await api.close();
  });

  test("a cancel while the model call waits ends the run as cancelled with nothing left running", async () => {
    let called: () => void = () => {};
    const call = new Promise<void>((resolve) => (called = resolve));
    const { api, run } = await started(() => (called(), new Promise<void>(() => {})));
    await call;
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(run.tree?.()).toBe(AgentTree.Gone);
    expect(api.requests).toHaveLength(1);
    await api.close();
  });
});
