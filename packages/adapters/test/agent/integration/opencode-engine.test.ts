// The OpenCode engine from end to end: our parent, our child, the real library and a stand-in model on this machine.
import { afterAll, describe, expect, test } from "bun:test";
import { AgentTree } from "../../../src/agent/constants.ts";
import { KEY, kindsWithoutPieces } from "../../opencode/sdk/run-input.ts";
import { HAS_OPENCODE } from "./opencode-program.ts";
import { removeRuns, started } from "./opencode-run.ts";

afterAll(removeRuns);

describe.skipIf(!HAS_OPENCODE)("the OpenCode engine with the real library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("one prompt is one model call with our instructions, and its answer, usage and an empty tree come back", async () => {
    const { api, run, events } = await started();
    const done = await run.done;
    if (!done.ok) throw new Error(JSON.stringify(done.failure));
    expect(done.value.output).toMatchObject({ text: "done", turns: 1, model: "stand-in-model" });
    expect(done.value.output.usage).toEqual([{ turn: 1, model: "stand-in-model", input: expect.any(Number) as never, cacheWrite: expect.any(Number) as never, cacheRead: expect.any(Number) as never, output: expect.any(Number) as never }]);
    expect(kindsWithoutPieces(await events)).toEqual(["started", "session", "turn", "text", "usage"]);
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0]?.key).toBe(KEY);
    expect(api.requests[0]?.body["system"]).toMatchObject([{ text: "be brief" }]);
    expect(run.tree?.()).toBe(AgentTree.Gone);
    await api.close();
  });

  test("a cancel while the model call waits ends the run as cancelled with nothing left running", async () => {
    let called: () => void = () => {};
    const call = new Promise<void>((resolve) => (called = resolve));
    const { api, run } = await started({ asked: () => (called(), new Promise<void>(() => {})) });
    await call;
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(run.tree?.()).toBe(AgentTree.Gone);
    expect(api.requests).toHaveLength(1);
    await api.close();
  });
});
