// The exported contract suite on what a broken hook does, over the real library, a counting MCP server and a stand-in model.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentOptions } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { openCodeSdkEngine } from "../../../src/opencode/agent.ts";
import { OPENCODE_DRIVER } from "../../../src/opencode/driver.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { agentContract, AgentContractCheck, messagesTextStream, messagesToolUseStream, type AgentRuntime } from "../../../src/testing/index.ts";
import { KEY } from "../../opencode/sdk/run-input.ts";
import { COUNT_TOOL, countingMcpServer } from "./counting-mcp-server.ts";
import { HAS_OPENCODE, NODE_PROGRAM, OPENCODE_DIR } from "./opencode-program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const roots: string[] = [];
const closing: (() => Promise<unknown>)[] = [];
const DONE = messagesTextStream("done");
const COUNT_ONCE = [messagesToolUseStream(`mcp__counter__${COUNT_TOOL}`, {}), DONE];

afterAll(async () => {
  await Promise.all(closing.map((close) => close()));
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function scene(options: AgentOptions, scripts: readonly (readonly unknown[])[]) {
  const server = await countingMcpServer();
  const api = await recordingMessagesApi(scripts);
  closing.push(server.close, api.close);
  const tools = { builtins: "off" as const, mcp: [{ name: "counter", url: server.url, bearer: null, allow: [] }], settings: "none" as const };
  const runtime = (): AgentRuntime => {
    const made = createRuntime({ agentEngines: { opencode: openCodeSdkEngine({ installDir: OPENCODE_DIR ?? "" }) } });
    return {
      agent(id, given) {
        const built = made.agent(id, { ...given, tools, credential: { ...options.credential, baseUrl: api.baseUrl } });
        if (!built.ok) return built;
        const agent = built.value;
        return { ok: true, value: { ...agent, start: (start) => agent.start({ model: "claude-sonnet-4-6", ...start }) } };
      },
    };
  };
  return { runtime, reached: () => server.calls() };
}

describe.skipIf(!HAS_OPENCODE)("the contract suite with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("a broken hook before a tool refuses the call, and a broken stop check fails the run", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-contract-"));
    roots.push(root);
    const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
    for (const dir of Object.values(dirs)) await mkdir(dir);
    const options: AgentOptions = {
      credential: { mode: "api-key", key: secret(KEY), baseUrl: "http://127.0.0.1:1" },
      dirs,
      tools: { builtins: "off", mcp: [], settings: "none" },
      env: { kind: "closed", set: { PATH: "/usr/bin:/bin" } },
      binary: { path: NODE_PROGRAM ?? "", runtime: "node" },
    };
    const base = await scene(options, COUNT_ONCE);
    const call = await scene(options, COUNT_ONCE);
    const stop = await scene(options, [DONE]);
    const checks = await agentContract({ runtime: base.runtime, options, id: "opencode", driver: OPENCODE_DRIVER, broken: { beforeTool: call, stop }, deadlineMs: 60_000 });
    expect(checks.find((check) => check.name === AgentContractCheck.BrokenHook)).toMatchObject({ ok: true });
    expect(call.reached()).toBe(0);
  }, 180_000);
});
