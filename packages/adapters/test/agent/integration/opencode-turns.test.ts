// Turns, the finishing tool and the names of the ends with the real library and a stand-in model.
import { afterAll, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpEndpoint } from "../../../src/core/policy.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { mcpServer, type McpServerUnderTest } from "../../opencode/sdk/mcp-server.ts";
import { HAS_OPENCODE } from "./opencode-program.ts";
import { removeRuns, started, type Setup } from "./opencode-run.ts";

const TOOL = "mcp__counter__count";
// `contains` anywhere in a schema switches the check of the library off, so only the check of the parent holds.
const SCHEMA = { type: "object", properties: { rows: { type: "array", contains: { const: "total" } } }, required: ["rows"] };
const servers: (() => Promise<void>)[] = [];

async function withCounter(setup: Setup) {
  const server: McpServerUnderTest = await mcpServer({});
  servers.push(server.close);
  const endpoint: McpEndpoint = { name: "counter", url: server.url, bearer: null, allow: [] };
  const run = await started({ mcp: [endpoint], ...setup });
  return { server, ...run, result: await run.run.done, events: await run.events };
}

/** Refuses every model call with the status, type and headers given, and counts the calls. */
async function refusing(status: number, type: string, headers: Readonly<Record<string, string>> = {}) {
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls += 1;
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify({ type: "error", error: { type, message: "refused by the stand-in" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  servers.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  const run = await started({ baseUrl: `http://127.0.0.1:${port}` });
  const result = await run.run.done;
  return { calls, failure: result.ok ? null : result.failure };
}

afterAll(async () => {
  await Promise.all(servers.map((close) => close()));
  await removeRuns();
});

describe.skipIf(!HAS_OPENCODE)("turns and ends with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("with maxTurns 1 the tool of the first message runs and the second message is never asked for", async () => {
    const run = await withCounter({ scripts: [messagesToolUseStream(TOOL, {}), messagesTextStream("never")], start: { maxTurns: 1 } });
    expect(run.result).toMatchObject({ ok: false, failure: { kind: "max-turns", turns: 1 } });
    expect(run.api.requests).toHaveLength(1);
    expect(run.server.calls).toHaveLength(1);
    expect(run.events.filter((event) => event.kind === "tool-end")).toMatchObject([{ outcome: "done" }]);
    expect(run.events.map((event) => event.kind).filter((kind) => kind !== "tool-end")).toEqual(["started", "session", "turn", "tool", "usage"]);
  });

  test("a right finishing call ends the run with its output and no further model call", async () => {
    const scripts = [messagesToolUseStream("StructuredOutput", { rows: ["a"] }), messagesToolUseStream("StructuredOutput", { rows: ["total"] }), messagesTextStream("never")];
    const run = await withCounter({ scripts, start: { outputSchema: SCHEMA } });
    expect(run.result).toMatchObject({ ok: true, value: { output: { output: { rows: ["total"] }, turns: 2 } } });
    expect(run.api.requests).toHaveLength(2);
    expect(JSON.stringify(run.api.requests[1]?.body["messages"])).toContain("does not fit the schema");
    expect(run.events.filter((event) => event.kind === "output")).toEqual([{ kind: "output", value: { rows: ["total"] } }]);
    expect(run.events.filter((event) => event.kind === "usage")).toHaveLength(2);
  });

  test("a refused key is auth-rejected after one call", async () => {
    expect(await refusing(401, "authentication_error")).toMatchObject({ calls: 1, failure: { kind: "auth-rejected" } });
  });

  test("a wait of an hour is not waited: one call, limit-reached, with the time it opens", async () => {
    const ended = await refusing(429, "rate_limit_error", { "retry-after": "3600" });
    expect(ended).toMatchObject({ calls: 1, failure: { kind: "limit-reached" } });
    expect(Date.parse((ended.failure as { opensAt: string }).opensAt)).toBeGreaterThan(Date.now());
  });
});
