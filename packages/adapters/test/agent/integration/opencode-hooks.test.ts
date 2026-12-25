// The hooks of a run from end to end: our parent asks the pipeline, the real library carries what came of it to the stand-in model.
import { afterAll, describe, expect, test } from "bun:test";
import { Kind, Pipeline, type Middleware, type NeutralKind, type NeutralReply } from "@stateforge-labs/harness-hooks";
import type { McpEndpoint } from "../../../src/core/policy.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { mcpServer, type McpServerUnderTest } from "../../opencode/sdk/mcp-server.ts";
import { HAS_OPENCODE } from "./opencode-program.ts";
import { removeRuns, started } from "./opencode-run.ts";

const TOOL = "mcp__counter__count";
const servers: McpServerUnderTest[] = [];

const on =
  (kind: NeutralKind, reply: () => NeutralReply): Middleware =>
  (ctx, next) =>
    ctx.event.kind === kind ? reply() : next();

const pipelineOf = (...layers: readonly Middleware[]): Pipeline => layers.reduce((pipeline, layer) => pipeline.use(layer), new Pipeline());

const COUNT_AND_STOP = [messagesToolUseStream(TOOL, {}), messagesTextStream("done")];

async function ran(pipeline: Pipeline, scripts = COUNT_AND_STOP, setup: Parameters<typeof mcpServer>[0] = {}) {
  const server = await mcpServer(setup);
  servers.push(server);
  const endpoint: McpEndpoint = { name: "counter", url: server.url, bearer: null, allow: [] };
  const run = await started({ scripts, mcp: [endpoint], start: { hooks: { pipeline } } });
  const result = await run.run.done;
  return { server, ...run, result, events: await run.events };
}

const said = (run: Awaited<ReturnType<typeof ran>>, request: number): string => JSON.stringify((run.api.requests[request]?.body["messages"] as unknown[]).at(-1));

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await removeRuns();
});

describe.skipIf(!HAS_OPENCODE)("hooks with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("a denied call reaches no server and the model reads the reason", async () => {
    const run = await ran(pipelineOf(on(Kind.PreTool, () => ({ deny: { reason: "not today" } }))));
    expect(run.result.ok).toBe(true);
    expect(run.server.calls).toEqual([]);
    expect(said(run, 1)).toContain("not today");
    expect(said(run, 1)).toContain('"is_error":true');
    expect(run.events.filter((event) => event.kind === "refused")).toMatchObject([{ source: "hook", tool: "count", server: "counter" }]);
  });

  test("a call that the server says failed is heard as a failure with its text, a denied one is not", async () => {
    const heard: unknown[] = [];
    const record: Middleware = (ctx, next) => (ctx.event.tool && heard.push([ctx.event.kind, ctx.raw["error"] ?? null]), next());
    const failing = { result: () => ({ isError: true, content: [{ type: "text", text: "the index is gone" }] }) };
    const run = await ran(pipelineOf(record, on(Kind.PostToolFailure, () => ({ context: "CTX-FAILED" }))), COUNT_AND_STOP, failing);
    expect(heard).toEqual([
      [Kind.PreTool, null],
      [Kind.PostToolFailure, "the index is gone"],
    ]);
    expect(said(run, 1)).toContain("CTX-FAILED");
    expect(said(run, 1)).toContain('"is_error":true');

    heard.length = 0;
    await ran(pipelineOf(record, on(Kind.PreTool, () => ({ deny: { reason: "not today" } }))), COUNT_AND_STOP, failing);
    expect(heard).toEqual([[Kind.PreTool, null]]);
  });

  test("the context of the prompt and of a tool reaches the model", async () => {
    const run = await ran(pipelineOf(on(Kind.SessionStart, () => ({ context: "CTX-START" })), on(Kind.PostTool, () => ({ context: "CTX-POST" }))));
    expect(said(run, 0)).toContain("CTX-START");
    expect(said(run, 1)).toContain("CTX-POST");
    expect(run.server.calls).toHaveLength(1);
  });

  test("a stop check that says continue makes one more model call that carries the reason", async () => {
    let asked = 0;
    const stop = on(Kind.Stop, (): NeutralReply => ((asked += 1) === 1 ? { continue: { reason: "count again" } } : {}));
    const run = await ran(pipelineOf(stop), [messagesTextStream("done"), messagesTextStream("done again")]);
    expect(run.result).toMatchObject({ ok: true, value: { output: { turns: 2, text: "done again" } } });
    expect(run.api.requests).toHaveLength(2);
    expect(said(run, 1)).toContain("count again");
  });

  test("a broken stop check ends the run as hook-broken, with no further model call", async () => {
    const throwing: Middleware = (ctx, next) => {
      if (ctx.event.kind === Kind.Stop) throw new Error("broken layer");
      return next();
    };
    const run = await ran(new Pipeline().use(throwing), [messagesTextStream("done")]);
    expect(run.result).toMatchObject({ ok: false, failure: { kind: "hook-broken", point: "stop" } });
    expect(run.api.requests).toHaveLength(1);
  });
});
