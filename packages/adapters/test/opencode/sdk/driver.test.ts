import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { declarationOf } from "../../../src/declaration/index.ts";
import { builtinDrivers } from "../../../src/drivers.ts";
import { openCodeSdkEngine } from "../../../src/opencode/agent.ts";
import { OPENCODE_DRIVER } from "../../../src/opencode/driver.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";
import { fakeFs } from "../../../src/testing/fake-fs.ts";
import { fakeChild } from "./fake-child.ts";
import { KEY } from "./run-input.ts";
import type { ChildMessage } from "../../../src/opencode/engines/sdk/protocol.ts";

const roots: string[] = [];
const words: readonly ChildMessage[] = [
  { type: "event", event: "session.text.ended", data: { assistantMessageID: "m1", text: "done" } },
  { type: "event", event: "session.step.ended", data: { assistantMessageID: "m1", tokens: { input: 5, output: 1 } } },
  { type: "ended" },
];

const saying = () =>
  fakeChild((message, child) => {
    if (message.type === "init") child.say({ type: "ready", tools: [], session: "ses_1" });
    if (message.type === "prompt") words.forEach(child.say);
    if (message.type === "close") child.exit(0);
  });

async function options(): Promise<AgentOptions> {
  const root = await mkdtemp(join(tmpdir(), "opencode-driver-"));
  roots.push(root);
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  const credential = { mode: "api-key" as const, key: secret(KEY), baseUrl: "http://127.0.0.1:9" };
  return { credential, dirs, tools: { builtins: "off", mcp: [], settings: "none" }, env: { kind: "closed", set: { PATH: "/usr/bin:/bin" } }, binary: { path: "/opt/node", runtime: "node" } };
}

async function ran(child: ReturnType<typeof saying>, start: Partial<AgentStart> = {}) {
  await using runtime = createRuntime({ agentEngines: { opencode: openCodeSdkEngine({ launch: child.launch }) } });
  const agent = runtime.agent("opencode", await options());
  if (!agent.ok) throw new Error(agent.failure.message);
  const run = agent.value.start({ instructions: "be brief", prompt: "count", model: "stand-in-model", maxTurns: 3, ...start });
  const events: string[] = [];
  for await (const event of run.events) events.push(event.kind);
  return { result: await run.settled, events, agent: agent.value };
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("OpenCode through the runtime, with a child in memory", () => {
  test("a credential that names no provider runs as the key account of the harness", async () => {
    const child = saying();
    const { result, events } = await ran(child);
    expect(result).toMatchObject({ ok: true, value: { text: "done", turns: 1 } });
    expect(events).toEqual(["started", "session", "turn", "text", "usage", "finished"]);
    expect(child.heard[0]).toMatchObject({ type: "init", key: KEY, baseUrl: "http://127.0.0.1:9/v1" });
    expect(JSON.stringify(child.requests[0]?.env)).not.toContain(KEY);
  });

  test("special options and a budget are refused before a child is started", async () => {
    for (const [start, kind] of [[{ harnessOptions: {} }, "invalid-config"], [{ limits: { maxBudgetUsd: 1 } }, "unsupported"]] as const) {
      const child = saying();
      const { result } = await ran(child, start);
      expect(result).toMatchObject({ ok: false, failure: { kind } });
      expect(child.requests).toEqual([]);
    }
  });

  test("the built-in runtime wires openCodeSdkEngine() without agentEngines injection", async () => {
    const dirs = { cwd: "/w/cwd", home: "/w/home", configDir: "/w/config", tmpDir: "/w/tmp" };
    await using runtime = createRuntime({ source: {}, clock: fakeClock(), fs: fakeFs({ dirs: Object.values(dirs) }) });
    const agent = runtime.agent("opencode", {
      credential: { mode: "api-key", key: secret(KEY), baseUrl: "http://127.0.0.1:9" },
      dirs,
      tools: { builtins: "off", mcp: [], settings: "none" },
      env: { kind: "closed", set: { PATH: "/usr/bin:/bin" } },
      binary: { path: "/opt/node", runtime: "node" },
    });
    expect(agent.ok).toBe(true);
    if (!agent.ok) return;
    const run = agent.value.start({ instructions: "be brief", prompt: "count", model: "stand-in-model", maxTurns: 3 });
    const events: string[] = [];
    for await (const event of run.events) events.push(event.kind);
    const result = await run.settled;
    expect(result).toMatchObject({ ok: false, failure: { kind: "unavailable", message: expect.stringContaining("@opencode/sdk") } });
    expect(events).toEqual(["started", "finished"]);
  });
});

describe("what the driver declares", () => {
  test("is the key account of one maker, its protocol, its tool names and what a broken hook does", () => {
    expect(OPENCODE_DRIVER.run.agent?.harness).toBe("opencode");
    expect(OPENCODE_DRIVER.agentFacts).toMatchObject({
      program: "2.5.1",
      accounts: [{ provider: "anthropic", kind: "key" }],
      protocols: ["anthropic-messages"],
      brokenHooks: { before_tool: "refuses", stop: "run-fails" },
      toolNaming: { finishingTool: "StructuredOutput", serverPrefix: "mcp__", serverSeparator: "__" },
    });
    expect(OPENCODE_DRIVER.agentFacts?.planTerms).toBeUndefined();
    expect(OPENCODE_DRIVER.harnessOptions).toBeUndefined();
    expect(builtinDrivers().opencode).toBe(OPENCODE_DRIVER);
  });

  test("claims what was measured and nothing else", () => {
    expect(declarationOf("opencode")).toMatchObject({
      harness: { word: "opencode", program: "2.5.1" },
      options: { effort: ["low", "medium", "high", "xhigh", "max"], max_turns: true, output_schema: true, resume: true, max_budget: false },
      abilities: { hooks: { before_tool: "refuses", stop: "run-fails" }, resume: true, usage: true, structured_output: true },
    });
  });

  test("the credential of a one-shot run still names its provider", () => {
    const planned = OPENCODE_DRIVER.credentials.plan({ credential: { mode: "api-key", key: secret(KEY) } as never, env: { HOME: "/h" } });
    expect(planned).toMatchObject({ ok: false, failure: { field: "provider" } });
  });
});
