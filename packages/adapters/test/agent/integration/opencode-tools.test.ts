// MCP tools from end to end: our parent calls a server on this machine for the tool the model asks for in the real library.
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { McpEndpoint } from "../../../src/core/policy.ts";
import { secret } from "../../../src/core/secret.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { mcpServer, type McpServerUnderTest, type McpSetup } from "../../opencode/sdk/mcp-server.ts";
import { HAS_OPENCODE } from "./opencode-program.ts";
import { removeRuns, started, type Setup } from "./opencode-run.ts";

const BEARER = `test-bearer-${randomUUID()}`;
const TOOL = "mcp__counter__count";
const ONE_PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const servers: McpServerUnderTest[] = [];

async function withServer(setup: McpSetup, more: Setup = {}) {
  const server = await mcpServer(setup);
  servers.push(server);
  const endpoint: McpEndpoint = { name: "counter", url: server.url, bearer: secret(BEARER), allow: [] };
  const scripts = [messagesToolUseStream(TOOL, { n: 1 }), messagesTextStream("done")];
  const ran = await started({ scripts, mcp: [endpoint], env: { AGENT_MCP_BEARER_0: BEARER }, secrets: [BEARER], ...more });
  return { server, ...ran };
}

type Block = { readonly type: string; readonly is_error?: boolean; readonly content?: unknown };
type Ran = Awaited<ReturnType<typeof withServer>>;

const toolResult = (ran: Ran): Block | undefined => (ran.api.requests[1]?.body["messages"] as { content: Block[] }[]).at(-1)?.content.find((block) => block.type === "tool_result");

async function finished(setup: McpSetup, more: Setup = {}) {
  const ran = await withServer(setup, more);
  const done = await ran.run.done;
  if (!done.ok) throw new Error(JSON.stringify(done.failure));
  return ran;
}

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await removeRuns();
});

describe.skipIf(!HAS_OPENCODE)("MCP tools with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("the model's call reaches the server with the bearer and its answer reaches the model", async () => {
    const ran = await finished({});
    expect(ran.server.calls).toEqual([{ name: "count", arguments: { n: 1 } }]);
    expect(ran.server.authorizations.at(-1)).toBe(`Bearer ${BEARER}`);
    expect(JSON.stringify(toolResult(ran))).toContain("counted");
    expect((ran.api.requests[0]?.body["tools"] as { name: string }[]).map((tool) => tool.name)).toEqual([TOOL]);
    expect((await ran.events).filter((event) => event.kind === "tool")).toMatchObject([{ name: "count", server: "counter" }]);
  });

  test("an image and a document reach the model as what they are", async () => {
    const content = [
      { type: "image", mimeType: "image/png", data: ONE_PIXEL },
      { type: "resource", resource: { uri: "doc://1", mimeType: "application/pdf", blob: "JVBERi0xLjQ=" } },
    ];
    const ran = await finished({ result: () => ({ content }) });
    expect((toolResult(ran)?.content as Block[]).map((block) => block.type).sort()).toEqual(["document", "image"]);
  });

  test("a zip is named and not shown, the call stays good, and the next model call works", async () => {
    const content = [{ type: "resource", resource: { uri: "z://1", mimeType: "application/zip", blob: "UEsDBA==" } }];
    const ran = await finished({ result: () => ({ content }) });
    expect(toolResult(ran)?.is_error).not.toBe(true);
    expect(JSON.stringify(toolResult(ran))).toContain("went well");
    expect(JSON.stringify(toolResult(ran))).toContain("application/zip");
    expect(ran.api.requests).toHaveLength(2);
  });

  test("a long result is neither cut by the library nor written to a file", async () => {
    const long = "line\n".repeat(60_000);
    const ran = await finished({ result: () => ({ content: [{ type: "text", text: long }] }) });
    expect(JSON.stringify(toolResult(ran)).length).toBeGreaterThan(long.length);
    expect(await ran.filesInHome()).toEqual([]);
  });

  test("a cancel while the server has the call cancels it there", async () => {
    let called: () => void = () => {};
    const call = new Promise<void>((resolve) => (called = resolve));
    const ran = await withServer({ holdCalls: true, result: () => (called(), undefined) });
    await call;
    ran.run.cancel();
    expect(await ran.run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    await ran.server.hears("notifications/cancelled");
  });
});
