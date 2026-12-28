import { describe, expect, test } from "bun:test";
import { Pipeline, toolAllowlist } from "@stateforge-labs/harness-hooks";
import type { AgentRunInput } from "../../../src/agent/engine.ts";
import type { AgentEngineImpl } from "../../../src/agent/engine.ts";
import type { AgentOptions } from "../../../src/agent/types.ts";
import { claudeHookCallbacks } from "../../../src/claude/hooks/index.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { CLAUDE_DRIVER } from "../../../src/claude/driver.ts";
import { TOOLS_OFF } from "../../../src/core/policy.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { agentContract, AgentContractCheck, claudeMessages, fakeAgentEngine, fakeClaudeQuery, fakeFs, fakeHarness, type AgentContractSubject, type AgentRuntime, type FakeClaudeMessages, type FakeHarness, type FakeHarnessBehaviour, type FakeClaudeQueryBehaviour, type FakeClaudeQueryCall } from "../../../src/testing/index.ts";
import { fixture } from "../hooks/support.ts";
import { brokenCallEvents, callEvents, DENIED_TOOL, denyEvents, echoEvents, normalEvents, pieceEvents } from "../../testing/agent/support/subjects.ts";
import { fail } from "../../../src/core/result.ts";
import type { EnvSource } from "../../../src/env.ts";

const OPTIONS: AgentOptions = {
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" },
  tools: TOOLS_OFF,
  env: { kind: "closed", set: { PATH: "/usr/bin", CONTRACT_PLAIN: "plain-value" } },
};

const ALL = Object.values(AgentContractCheck);

function recording(engine: AgentEngineImpl<"claude">): AgentEngineImpl<"claude"> & { readonly starts: AgentRunInput[] } {
  const starts: AgentRunInput[] = [];
  return {
    starts,
    harness: engine.harness,
    describe: (input) => engine.describe(input),
    start: (input) => {
      starts.push(input);
      return engine.start(input);
    },
  };
}

function runtimeOf(engine: AgentEngineImpl<"claude">, source?: EnvSource, withDeny = false): AgentRuntime {
  const runtime = createRuntime({ source: source ?? {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }), agentEngines: { claude: engine } });
  if (!withDeny) {
    return runtime;
  }
  const pipeline = new Pipeline().use(toolAllowlist({ allow: ["Read"], deny: { reason: "tool not allowed", hint: "use Read" } }));
  return {
    agent(id, options) {
      const built = runtime.agent(id as "claude", options);
      if (!built.ok) {
        return built;
      }
      const agent = built.value;
      return { ok: true, value: { ...agent, start: (start) => agent.start({ ...start, hooks: { pipeline } }) } };
    },
  };
}

function withId(row: Record<string, unknown>, id: string, uuid: string): Record<string, unknown> {
  return { ...row, uuid, message: { ...(row["message"] as Record<string, unknown>), id } };
}

function baseMessages(): readonly unknown[] {
  return [
    claudeMessages.init(),
    withId(claudeMessages.assistantText("ok", { input: 2, output: 4 }), "msg-1", "00000000-0000-4000-8000-0000000000a1"),
    withId(claudeMessages.assistantText("done", { input: 3, output: 5 }), "msg-2", "00000000-0000-4000-8000-0000000000a2"),
    claudeMessages.resultSuccess("done"),
  ];
}

function denyMessages(): readonly unknown[] {
  return [claudeMessages.init(), claudeMessages.hookCall("PreToolUse", { ...fixture("p5-PreToolUse-3.json"), tool_name: DENIED_TOOL }, "toolu-1"), ...baseMessages().slice(1)];
}

function echoMessages(values: readonly string[]): readonly unknown[] {
  return [
    claudeMessages.init(),
    withId(claudeMessages.assistantText(`the key is ${values.join(" and ")}`, { input: 2, output: 4 }), "msg-1", "00000000-0000-4000-8000-0000000000b1"),
    withId(claudeMessages.assistantToolUse("Read", { file_path: `/w/${values.join("-")}` }, { input: 3, output: 5 }), "msg-2", "00000000-0000-4000-8000-0000000000b2"),
    claudeMessages.resultSuccess("done"),
  ];
}

function pieceMessages(pieces: readonly string[]): readonly unknown[] {
  return [claudeMessages.init(), claudeMessages.textBlockStart(), ...pieces.map((piece) => claudeMessages.textDelta(piece)), claudeMessages.assistantText(pieces.join("")), claudeMessages.resultSuccess("done")];
}

function readCall(toolId: string, messageId: string, uuid: string): Record<string, unknown> {
  const row = claudeMessages.assistantToolUse("Read");
  const content = [{ type: "tool_use", id: toolId, name: "Read", input: { file_path: `/w/${toolId}` } }];
  return { ...row, uuid, message: { ...(row["message"] as Record<string, unknown>), id: messageId, content } };
}

const FAILED_RESULT = { type: "tool_result", tool_use_id: "toolu-bad", content: "no such file", is_error: true };

function callMessages(): readonly unknown[] {
  return [
    claudeMessages.init({ tools: ["Read"] }),
    readCall("toolu-good", "msg-1", "00000000-0000-4000-8000-0000000000c1"),
    claudeMessages.toolResult("toolu-good", "read"),
    readCall("toolu-bad", "msg-2", "00000000-0000-4000-8000-0000000000c2"),
    { ...claudeMessages.toolResult("toolu-bad", ""), message: { role: "user", content: [FAILED_RESULT] } },
    claudeMessages.resultSuccess("done"),
  ];
}

function resumeMessages(call: FakeClaudeQueryCall): readonly unknown[] {
  return call.index === 0 ? [claudeMessages.throwError("No conversation found with session ID: contract-resume-session")] : baseMessages();
}

function seam(messages: FakeClaudeMessages, behaviour: FakeClaudeQueryBehaviour = {}): ReturnType<typeof recording> {
  return recording(claudeSdkEngine({ query: fakeClaudeQuery(messages, behaviour), hooks: claudeHookCallbacks }));
}

function stopMessages(): readonly unknown[] {
  const messages = baseMessages();
  return [...messages.slice(0, -1), claudeMessages.hookCall("Stop", fixture("p1-Stop-1.json")), messages.at(-1)];
}

/** Whether a hook reply of the fake query lets the asked-about call go on. */
function wentOn(reply: Record<string, unknown>): boolean {
  const output = reply["hookSpecificOutput"] as Record<string, unknown> | undefined;
  return output?.["permissionDecision"] !== "deny";
}

function claudeSubject(): AgentContractSubject {
  let asked = fakeClaudeQuery(denyMessages());
  let base = seam(baseMessages());
  let cancel = seam(baseMessages(), { holdOpen: true });
  let deny = seam(denyMessages());
  let resume = seam(resumeMessages);
  let echo = seam(echoMessages([]));
  return {
    runtime: (source) => {
      base = seam(baseMessages());
      return runtimeOf(base, source);
    },
    options: OPTIONS,
    id: "claude",
    inputs: () => base.starts,
    engine: base,
    driver: CLAUDE_DRIVER,
    broken: {
      beforeTool: {
        runtime: () => {
          asked = fakeClaudeQuery(denyMessages());
          return runtimeOf(recording(claudeSdkEngine({ query: asked, hooks: claudeHookCallbacks })));
        },
        reached: () => asked.hookReplies.filter(wentOn).length,
      },
      stop: { runtime: () => runtimeOf(seam(stopMessages())) },
    },
    cancel: {
      runtime: () => {
        cancel = seam(baseMessages(), { holdOpen: true });
        return runtimeOf(cancel);
      },
      inputs: () => cancel.starts,
    },
    deny: {
      runtime: () => {
        deny = seam(denyMessages());
        return runtimeOf(deny, undefined, true);
      },
      inputs: () => deny.starts,
      tool: DENIED_TOOL,
    },
    resumeMiss: {
      runtime: () => {
        resume = seam(resumeMessages);
        return runtimeOf(resume);
      },
      inputs: () => resume.starts,
    },
    echo: {
      runtime: (values) => {
        echo = seam(echoMessages(values));
        return runtimeOf(echo);
      },
      inputs: () => echo.starts,
    },
    pieces: { runtime: (pieces) => runtimeOf(seam(pieceMessages(pieces))) },
    calls: { runtime: () => runtimeOf(seam(callMessages())) },
  };
}

function parrotRuntime(harness: FakeHarness, source?: EnvSource): AgentRuntime {
  return createRuntime<"parrot">({ drivers: { parrot: harness.driver }, source: source ?? {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }) });
}

function parrot(behaviour: FakeHarnessBehaviour = {}): { readonly runtime: (source?: EnvSource) => AgentRuntime; readonly inputs: () => readonly AgentRunInput[] } {
  let latest = fakeHarness(behaviour);
  return {
    runtime: (source) => {
      latest = fakeHarness(behaviour);
      return parrotRuntime(latest, source);
    },
    inputs: () => latest.starts,
  };
}

/** The parrot has no hooks, so it gives the suite no deny scenario. */
function parrotSubject(): AgentContractSubject {
  let echo = fakeHarness();
  return {
    ...parrot(),
    options: OPTIONS,
    id: "parrot",
    engine: fakeHarness().driver.run.agent as AgentEngineImpl<string>,
    driver: fakeHarness().driver,
    cancel: parrot({ holdOpen: true }),
    resumeMiss: parrot(),
    echo: {
      runtime: (values) => {
        echo = fakeHarness({ echo: values });
        return parrotRuntime(echo);
      },
      inputs: () => echo.starts,
    },
  };
}

const SUBJECTS: readonly (readonly [string, () => AgentContractSubject])[] = [
  ["the Claude engine over the injected query", claudeSubject],
  ["the parrot, a harness written outside the library", parrotSubject],
];

describe("the exported contract suite against the real facet", () => {
  test("the fake engine passes every check", async () => {
    let latest = fakeAgentEngine("claude", []);
    const through = (scripts: () => Parameters<typeof fakeAgentEngine>[1]) => (source?: EnvSource) => {
      latest = fakeAgentEngine("claude", scripts());
      return runtimeOf(latest, source);
    };
    const resumeScripts = () => [
      { events: [], result: fail({ kind: "session-not-found" as const, message: "no such session", sessionId: "contract-resume-session" }) },
      { events: normalEvents() },
    ];
    let denyEngine = fakeAgentEngine("claude", []);
    let cancelEngine = fakeAgentEngine("claude", []);
    let resumeEngine = fakeAgentEngine("claude", []);
    let echoEngine = fakeAgentEngine("claude", []);
    const subject: AgentContractSubject = {
      runtime: through(() => [{ events: normalEvents() }]),
      options: OPTIONS,
      id: "claude",
      inputs: () => latest.starts,
      engine: fakeAgentEngine("claude", []),
      driver: CLAUDE_DRIVER,
      broken: {
        beforeTool: { runtime: through(() => [{ events: brokenCallEvents() }]), reached: () => 0 },
        stop: { runtime: through(() => [{ events: [], result: fail({ kind: "hook-broken" as const, message: "broken", point: "stop" as const }) }]) },
      },
      cancel: {
        runtime: () => {
          cancelEngine = fakeAgentEngine("claude", [{ events: normalEvents(), delayMs: 40, settleDelayMs: 60 }]);
          return runtimeOf(cancelEngine);
        },
        inputs: () => cancelEngine.starts,
      },
      deny: {
        runtime: () => {
          denyEngine = fakeAgentEngine("claude", [{ events: denyEvents() }]);
          return runtimeOf(denyEngine);
        },
        inputs: () => denyEngine.starts,
        tool: DENIED_TOOL,
      },
      resumeMiss: {
        runtime: () => {
          resumeEngine = fakeAgentEngine("claude", resumeScripts());
          return runtimeOf(resumeEngine);
        },
        inputs: () => resumeEngine.starts,
      },
      echo: {
        runtime: (values) => {
          echoEngine = fakeAgentEngine("claude", [{ events: echoEvents(values) }]);
          return runtimeOf(echoEngine);
        },
        inputs: () => echoEngine.starts,
      },
      pieces: { runtime: (pieces) => runtimeOf(fakeAgentEngine("claude", [{ events: pieceEvents(pieces) }])) },
      calls: { runtime: through(() => [{ events: callEvents() }]) },
    };
    const checks = await agentContract(subject);
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    expect(checks.map((check) => check.name)).toEqual(ALL);
  });

  for (const [name, subject] of SUBJECTS) {
    test(`${name} passes every check`, async () => {
      const checks = await agentContract(subject());
      expect(checks.filter((check) => !check.ok)).toEqual([]);
      expect(checks.map((check) => check.name)).toEqual(ALL);
    });
  }
});

describe("the facet and the Claude engine agree on the bearer slot", () => {
  const options: AgentOptions = {
    ...OPTIONS,
    tools: { ...TOOLS_OFF, mcp: [{ name: "alpha", url: "http://127.0.0.1:1/alpha", bearer: secret("bearer-TOKEN-9b7e"), allow: [] }] },
  };

  test("the bearer reaches the engine input under the slot the engine reads and the header names the slot", async () => {
    const query = fakeClaudeQuery(baseMessages());
    const engine = recording(claudeSdkEngine({ query, hooks: claudeHookCallbacks }));
    const runtime = createRuntime({ source: {}, fs: fakeFs({ dirs: Object.values(OPTIONS.dirs) }), agentEngines: { claude: engine } });
    const built = runtime.agent("claude", options);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const run = built.value.start({ instructions: "i", prompt: "p", maxTurns: 1 });
    const events = [];
    for await (const event of run.events) {
      events.push(event);
    }
    expect(engine.starts[0]?.env["AGENT_MCP_BEARER_0"]).toBe("bearer-TOKEN-9b7e");
    const called = query.calls[0];
    expect(called?.mcpServers["alpha"]?.headers).toEqual({ authorization: "Bearer ${AGENT_MCP_BEARER_0}" });
    expect(called?.env["AGENT_MCP_BEARER_0"]).toBe("bearer-TOKEN-9b7e");
    expect(JSON.stringify(events)).not.toContain("bearer-TOKEN-9b7e");
    expect(events.at(-1)?.kind).toBe("finished");
    expect(JSON.stringify(called?.mcpServers)).not.toContain("bearer-TOKEN-9b7e");
  });
});
