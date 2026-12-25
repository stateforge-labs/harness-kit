// The real SDK with a real Claude Code program, and a model API that refuses every call and asks not to be tried again.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentOptions } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";
import { PROGRAM } from "./program.ts";

const NO_PROXY_TARGET = "http://127.0.0.1:9";
const MESSAGES_PATH = "/v1/messages";

/** Refuses every model call with the status and error type given, and counts the calls. */
async function refusingApi(status: number, type: string) {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== MESSAGES_PATH) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      calls += 1;
      res.writeHead(status, { "content-type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify({ type: "error", error: { type, message: "refused by the stand-in" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { baseUrl: `http://127.0.0.1:${port}`, calls: () => calls, close };
}

async function run(status: number, type: string) {
  const root = await mkdtemp(join(tmpdir(), "refused-ends-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const api = await refusingApi(status, type);
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("sk-ant-not-a-real-key"), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1" }, quiet: true },
    binary: { path: PROGRAM, runtime: null },
  };
  await using runtime = createRuntime();
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const result = await agent.value.start({ instructions: "You count.", prompt: "Count once.", maxTurns: 4 }).settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { calls: api.calls(), failure: result.ok ? null : result.failure };
}

const CASES: readonly (readonly [number, string, Record<string, unknown>])[] = [
  [402, "billing_error", { kind: "no-credit" }],
  [429, "rate_limit_error", { kind: "limit-reached", opensAt: null }],
  [529, "overloaded_error", { kind: "overloaded" }],
];

/** A model that answers with a call of a tool that does not exist and a very large usage, so the estimated cost is high. */
async function costlyRun() {
  const api = await recordingMessagesApi([messagesToolUseStream("no_such_tool", {}, { input: 500_000, output: 1000 }), messagesTextStream("done")]);
  const root = await mkdtemp(join(tmpdir(), "costly-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const options: AgentOptions = {
    credential: { mode: "api-key", key: secret("sk-ant-not-a-real-key"), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin", HTTP_PROXY: NO_PROXY_TARGET, HTTPS_PROXY: NO_PROXY_TARGET, NO_PROXY: "127.0.0.1" }, quiet: true },
    binary: { path: PROGRAM, runtime: null },
  };
  await using runtime = createRuntime();
  const agent = runtime.agent("claude", options);
  if (!agent.ok) throw new Error(agent.failure.message);
  const result = await agent.value.start({ instructions: "You count.", prompt: "Count once.", maxTurns: 4, limits: { maxBudgetUsd: 0.001 } }).settled;
  await api.close();
  await rm(root, { recursive: true, force: true });
  return { calls: api.requests.length, failure: result.ok ? null : result.failure };
}

describe("a spending budget in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("ends the run as budget-reached once it is spent, with no further model call", async () => {
    const out = await costlyRun();
    expect(out.failure).toMatchObject({ kind: "budget-reached" });
    expect(out.calls).toBe(1);
  });
});

describe("a refused model call in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  for (const [status, type, failure] of CASES) {
    test.skipIf(PROGRAM === null)(`status ${status} ${type} ends as ${String(failure["kind"])} after one model call`, async () => {
      const out = await run(status, type);
      expect(out.failure).toMatchObject(failure);
      expect(out.calls).toBe(1);
    });
  }
});
