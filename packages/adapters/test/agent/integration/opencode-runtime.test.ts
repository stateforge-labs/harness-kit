// The whole path a caller takes: the runtime, the OpenCode engine, the real library, a counting MCP server and a stand-in model.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secret } from "../../../src/core/secret.ts";
import { openCodeSdkEngine } from "../../../src/opencode/agent.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { collected, KEY, kindsWithoutPieces } from "../../opencode/sdk/run-input.ts";
import { COUNT_TOOL, countingMcpServer } from "./counting-mcp-server.ts";
import { HAS_OPENCODE, NODE_PROGRAM, OPENCODE_DIR } from "./opencode-program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function ran(maxTurns: number) {
  const root = await mkdtemp(join(tmpdir(), "opencode-runtime-"));
  roots.push(root);
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const server = await countingMcpServer();
  const api = await recordingMessagesApi([messagesToolUseStream(`mcp__counter__${COUNT_TOOL}`, {}), messagesTextStream("done")]);
  await using runtime = createRuntime({ agentEngines: { opencode: openCodeSdkEngine({ installDir: OPENCODE_DIR ?? "" }) } });
  const agent = runtime.agent("opencode", {
    credential: { mode: "api-key", key: secret(KEY), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [{ name: "counter", url: server.url, bearer: null, allow: [COUNT_TOOL] }], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin" } },
    binary: { path: NODE_PROGRAM ?? "", runtime: "node" },
  });
  if (!agent.ok) throw new Error(agent.failure.message);
  const run = agent.value.start({ instructions: "Count.", prompt: "count", model: "claude-sonnet-4-6", maxTurns });
  const heard = await collected(run.events);
  const events = kindsWithoutPieces(heard).filter((kind) => kind !== "tool-end");
  const ends = heard.flatMap((event) => (event.kind === "tool-end" ? [event.outcome] : []));
  const result = await run.settled;
  const seen = { result, events, ends, calls: server.calls(), keys: api.requests.map((request) => request.key) };
  await api.close();
  await server.close();
  return seen;
}

describe.skipIf(!HAS_OPENCODE)("the runtime with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("a key that names no provider runs a tool of an MCP server and answers", async () => {
    const seen = await ran(3);
    expect(seen.result).toMatchObject({ ok: true, value: { text: "done", turns: 2 } });
    expect(seen.events).toEqual(["started", "session", "turn", "tool", "usage", "turn", "text", "usage", "finished"]);
    expect(seen.ends).toEqual(["done"]);
    expect(seen.calls).toBe(1);
    expect(seen.keys).toEqual([KEY, KEY]);
  });

  test("with one turn allowed the tool runs, the second call is not sent and one turn is reported", async () => {
    const seen = await ran(1);
    expect(seen.result).toMatchObject({ ok: false, failure: { kind: "max-turns", turns: 1 } });
    expect(seen.events).toEqual(["started", "session", "turn", "tool", "usage", "finished"]);
    expect(seen.calls).toBe(1);
    expect(seen.keys).toEqual([KEY]);
  });
});
