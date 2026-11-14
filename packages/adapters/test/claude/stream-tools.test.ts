import { describe, expect, test } from "bun:test";
import type { RunEvent } from "../../src/core/run.ts";
import { secret } from "../../src/core/secret.ts";
import { routedRig, SENTINEL } from "../runtime/support.ts";

const API_KEY = { mode: "api-key", key: secret(SENTINEL) } as never;
const REQUEST = { instructions: "x", input: "y" };
const CALL = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"mcp__probe__record_colour","input":{"colour":"red"}}]}}';
const RESULT = '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"recorded","is_error":false}]}}';
const DONE = '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"ses_1","num_turns":1,"total_cost_usd":0,"usage":{},"permission_denials":[]}';
const DENIED = '{"type":"result","subtype":"success","is_error":false,"result":"blocked","session_id":"ses_1","num_turns":1,"total_cost_usd":0,"usage":{},"permission_denials":[{"tool_name":"mcp__probe__record_colour","tool_use_id":"toolu_1","tool_input":{}}]}';
const FAILED_INIT = '{"type":"system","subtype":"init","mcp_servers":[{"name":"probe","status":"failed","source":"dynamic"}]}';
const STRUCTURED = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"StructuredOutput","input":{"ok":true}}]}}';

async function eventsOf(stdout: string): Promise<RunEvent[]> {
  const { runtime } = routedRig({ stdout });
  const events: RunEvent[] = [];
  for await (const event of runtime.headless("claude", { credential: API_KEY } as never).stream(REQUEST)) {
    events.push(event);
  }
  return events;
}

describe("claude stream tools", () => {
  test("a tool call and its result", async () => {
    const stdout = [CALL, RESULT, DONE].join("\n");
    const events = await eventsOf(stdout);
    const tools = events.filter((event) => event.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ kind: "tool", id: "toolu_1", name: "mcp__probe__record_colour" });
    const { runtime } = routedRig({ stdout });
    const result = await runtime.headless("claude", { credential: API_KEY } as never).run(REQUEST);
    expect(result.ok && result.value.tools?.map((tool) => tool.name)).toEqual(["mcp__probe__record_colour"]);
  });

  test("a denial", async () => {
    const stdout = [CALL, DENIED].join("\n");
    const events = await eventsOf(stdout);
    const refused = events.filter((event) => event.kind === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ kind: "refused", id: "toolu_1", tool: "mcp__probe__record_colour", source: "permission", reason: "permission-denied" });
    const { runtime } = routedRig({ stdout: [CALL, DENIED].join("\n") });
    const result = await runtime.headless("claude", { credential: API_KEY } as never).run(REQUEST);
    expect(result.ok && result.value.tools?.[0]).toMatchObject({ id: "toolu_1", refused: true });
  });

  test("a failed server", async () => {
    const { runtime } = routedRig({ stdout: [FAILED_INIT, DONE].join("\n") });
    const result = await runtime.headless("claude", { credential: API_KEY } as never).run(REQUEST);
    expect(!result.ok && result.failure).toMatchObject({ kind: "tool-server-failed", server: "probe" });
  });

  test("structured output is not a tool", async () => {
    const events = await eventsOf([STRUCTURED, DONE].join("\n"));
    expect(events.filter((event) => event.kind === "tool")).toHaveLength(0);
  });
});
