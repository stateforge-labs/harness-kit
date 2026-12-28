import { describe, expect, test } from "bun:test";
import { Pipeline, toolAllowlist } from "@stateforge-labs/harness-hooks";
import type { AgentEngineImpl, AgentRunInput } from "../../../src/agent/engine.ts";
import type { AgentOptions, AgentStart } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import type { EnvSource } from "../../../src/env.ts";
import { OPENCODE_DRIVER } from "../../../src/opencode/driver.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import type { ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { agentContract, AgentContractCheck, fakeFs, type AgentContractSubject, type AgentRuntime } from "../../../src/testing/index.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";
import { modelChild, type Turn } from "./model-child.ts";
import { countingTools, FAILS, failingTools, TOOL, type CountingTools } from "./run-input.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: { builtins: "off", mcp: [], settings: "none" },
  env: { kind: "closed", set: { PATH: "/usr/bin", CONTRACT_PLAIN: "plain-value" } },
  binary: { path: "/opt/node", runtime: "node" },
};

const CALL: Turn = [{ name: TOOL }];

interface Scene {
  readonly runtime: (source?: EnvSource) => AgentRuntime;
  readonly inputs: () => readonly AgentRunInput[];
  readonly reached: () => number;
}

/** One kind of run: a runtime of its own for each run, over a fresh child, with what the engine got written down. */
function scene(child: () => FakeChild, added: Partial<AgentStart> = {}, toolsOf: () => CountingTools = countingTools): Scene {
  let starts: AgentRunInput[] = [];
  let tools: CountingTools = toolsOf();
  return {
    runtime(source) {
      starts = [];
      tools = toolsOf();
      const engine = openCodeSdkEngine({ launch: child().launch, tools: tools.open });
      const recording: AgentEngineImpl<"opencode"> = {
        ...engine,
        start: (input) => {
          starts.push(input);
          return engine.start(input);
        },
      };
      return starting(createRuntime({ source: source ?? {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }), agentEngines: { opencode: recording } }), added);
    },
    inputs: () => starts,
    reached: () => tools.calls.length,
  };
}

/** The suite names no model, and this engine refuses a run without one, so each start names it here. */
function starting(runtime: AgentRuntime, added: Partial<AgentStart>): AgentRuntime {
  return {
    agent(id, options) {
      const built = runtime.agent(id, options);
      if (!built.ok) return built;
      const agent = built.value;
      return { ok: true, value: { ...agent, start: (start) => agent.start({ model: "stand-in-model", ...start, ...added }) } };
    },
  };
}

const DENYING = new Pipeline().use(toolAllowlist({ allow: ["Read"], deny: { reason: "tool not allowed", hint: "use Read" } }));

/** A child that is ready and then says nothing until it is interrupted. */
const holding = (): FakeChild =>
  fakeChild((message: ParentMessage, child) => {
    if (message.type === "init") child.say({ type: "ready", tools: [], session: "ses_1" });
    if (message.type === "interrupt") child.say({ type: "failed", reason: "interrupted", message: "interrupted", error: null });
    if (message.type === "close") child.exit(0);
  });


/** Calls a tool with the secrets in the path it reads, and then says them. */
const reading = (values: readonly string[]): readonly Turn[] => [[{ name: TOOL, input: { filePath: `/w/${values.join("-")}`, command: values.join(" ") } }], `the key is ${values.join(" and ")}`];

function subject(): AgentContractSubject {
  const base = scene(() => modelChild([CALL, "done"]));
  const broken = scene(() => modelChild([CALL, "done"]));
  const stopBroken = scene(() => modelChild(["done"]));
  const cancel = scene(holding);
  const miss = scene(() => modelChild(["done"]));
  const deny = scene(() => modelChild([CALL, "done"]), { hooks: { pipeline: DENYING } });
  let echoed: readonly string[] = [];
  const echo = scene(() => modelChild(reading(echoed)));
  return {
    runtime: base.runtime,
    inputs: base.inputs,
    options: OPTIONS,
    id: "opencode",
    engine: openCodeSdkEngine({ launch: holding().launch }),
    driver: OPENCODE_DRIVER,
    broken: { beforeTool: { runtime: broken.runtime, reached: broken.reached }, stop: { runtime: stopBroken.runtime } },
    cancel,
    resumeMiss: { runtime: miss.runtime, inputs: miss.inputs },
    deny: { runtime: deny.runtime, inputs: deny.inputs, tool: "count" },
    echo: {
      runtime: (values) => {
        echoed = values;
        return echo.runtime();
      },
      inputs: echo.inputs,
    },
    pieces: { runtime: (pieces) => scene(() => modelChild([{ pieces }])).runtime() },
    calls: { runtime: scene(() => modelChild([CALL, [{ name: TOOL, input: FAILS }], "done"]), {}, failingTools).runtime },
  };
}

describe("the exported contract suite against the OpenCode engine over a child in memory", () => {
  test("every check passes", async () => {
    const checks = await agentContract(subject());
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(checks.map((check) => check.name)).toEqual(Object.values(AgentContractCheck));
  });
});

const lies: Readonly<Record<string, (child: FakeChild, message: ParentMessage) => void>> = {
  "says ready with a tool that is not ours": (child, message) => {
    if (message.type === "init") child.say({ type: "ready", tools: [TOOL, "shell"], session: "s" });
  },
  "calls a name that is not ours": (child, message) => {
    if (message.type === "init") child.say({ type: "ready", tools: [TOOL], session: "s" });
    if (message.type === "prompt") child.say({ type: "tool_call", ask: 1, name: "shell", callId: "c", input: {} });
  },
  "writes rubbish": (child, message) => {
    if (message.type === "init") child.raw("not a message\n");
  },
  "dies in the middle": (child, message) => {
    if (message.type === "init") child.say({ type: "ready", tools: [TOOL], session: "s" });
    if (message.type === "prompt") child.exit(1);
  },
};

describe("a child that lies", () => {
  for (const [name, lie] of Object.entries(lies)) {
    test(`${name}, and no server is called`, async () => {
      const tools = countingTools();
      const child = fakeChild((message, fake) => lie(fake, message));
      const runtime = createRuntime({ source: {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }), agentEngines: { opencode: openCodeSdkEngine({ launch: child.launch, tools: tools.open }) } });
      const agent = runtime.agent("opencode", OPTIONS);
      if (!agent.ok) throw new Error(agent.failure.message);
      const result = await agent.value.start({ instructions: "i", prompt: "p", model: "stand-in-model", maxTurns: 3 }).settled;
      expect(result.ok).toBe(false);
      expect(tools.calls).toEqual([]);
      expect(child.kills).toBeGreaterThan(0);
    });
  }
});
