import { describe, expect, test } from "bun:test";
import { adapters, handle, Harness, Kind, Pipeline, type HarnessAdapter, type HookContext } from "../src/index.ts";

const adapter = adapters.get(Harness.OpenCode) as HarnessAdapter;

const CALL = {
  hook_event_name: "tool.execute.after",
  sessionID: "s1",
  session_id: "s1",
  agent: "build",
  messageID: "m1",
  id: "c1",
  tool: "docs_search",
  input: { q: "x" },
};

/** A failed call as OpenCode 2.5.1 hands it to a plugin, once it is written as JSON. */
const FAILED = { ...CALL, status: "error", error: { _tag: "Tool.Error", message: "the index is gone", error: {} } };
const GOOD = { ...CALL, status: "completed", result: { content: [{ type: "text", text: "found" }] } };

async function heard(raw: Record<string, unknown>) {
  const seen: HookContext[] = [];
  const pipeline = new Pipeline().use((ctx, next) => (seen.push(ctx), next()));
  const handled = await handle(adapter, raw, pipeline);
  return { handled, context: seen[0] as HookContext };
}

describe("opencode: how a tool call ended", () => {
  test("a failed call is heard as a failure, with its text where Claude has it", async () => {
    const { handled, context } = await heard(FAILED);
    expect(context.event.kind).toBe(Kind.PostToolFailure);
    expect(context.event.tool).toMatchObject({ name: "docs_search", callId: "c1", input: { q: "x" } });
    expect(context.raw.error).toBe("the index is gone");
    expect([handled.decoded.missing, handled.decoded.wrong_type]).toEqual([[], []]);
    expect(handled.decoded.meta).toEqual({ status: "error" });
  });

  test("a good call is heard as before, and the layers see the payload as it came", async () => {
    const { handled, context } = await heard(GOOD);
    expect(context.event.kind).toBe(Kind.PostTool);
    expect(context.raw).toBe(GOOD);
    expect([handled.decoded.missing, handled.decoded.wrong_type]).toEqual([[], []]);
  });

  test.each([["cancelled"], [""], [7], [undefined]])("a status this version does not know (%p) is never heard as good", async (status) => {
    const { handled, context } = await heard({ ...GOOD, status });
    expect(context.event.kind).toBe(Kind.PostToolFailure);
    expect(typeof context.raw.error).toBe("string");
    expect([...handled.decoded.missing, ...handled.decoded.wrong_type].join()).toContain("status");
  });

  test("a failed call with no readable text still carries a text", async () => {
    const { handled, context } = await heard({ ...CALL, status: "error", error: 3 });
    expect(context.raw.error).toBe("the tool call did not complete");
    expect(handled.decoded.wrong_type.join()).toContain("error");
  });

  test("a completed call without its result is reported", async () => {
    const { handled } = await heard({ ...CALL, status: "completed" });
    expect(handled.decoded.missing).toEqual(["result"]);
  });
});
